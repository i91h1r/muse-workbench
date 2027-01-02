import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppDatabase } from '../../src/main/storage/database';
import { AppRepositories } from '../../src/main/storage/repositories';
import { SecretVault } from '../../src/main/storage/vault';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import type { PoolHost } from '../../src/main/collaboration/pool';
import type { MuseQuotaSnapshot } from '../../src/shared/museQuota';

function makeQuota(
  accountId: string,
  percentUsed: number,
  opts: { unlimited?: boolean; signedOut?: boolean; topupBalance?: number | null; resetsAt?: number } = {},
): MuseQuotaSnapshot {
  const futureSec = opts.resetsAt ?? Math.floor((Date.now() + 3 * 86_400_000) / 1000);
  if (opts.signedOut) {
    return {
      accountId,
      fetchedAt: Date.now(),
      stale: false,
      success: false,
      subscription: null,
      error: 'not signed in',
      errorCode: 'signed_out',
      errorStatus: 401,
    };
  }
  return {
    accountId,
    fetchedAt: Date.now(),
    stale: false,
    success: true,
    subscription: {
      tier: { tierId: 'free', name: opts.unlimited ? 'Muse Ultra' : 'Muse Free', tierCode: 'FREE', isPaid: Boolean(opts.unlimited), rank: 0 },
      usage: {
        state: opts.unlimited ? 'UNLIMITED' : 'METERED',
        percentUsed,
        resetsAt: futureSec,
        quotaStatus: percentUsed >= 100 ? 'EXHAUSTED' : 'SUFFICIENT',
      },
      statusSubtitle: null,
      usageRowLabel: null,
      usageRowValueLabel: null,
      usageRowFooter: null,
      billingSubtitle: null,
      topupBalance: opts.topupBalance ?? null,
      topupTotal: null,
      topupRowLabel: null,
      topupRowValueLabel: null,
      topupEligible: null,
      entryPointCtaLabel: null,
    },
  };
}

describe('Quota-aware ProductionPool scheduling & global account pool persistence', () => {
  let root: string;
  let db: ReturnType<typeof openAppDatabase>;
  const cfg = { name: '测试项目', groupsDir: '', tasksDir: 'tasks', resultsDir: 'results', downloadsDir: 'downloads' };
  const preview = { text: '准备', media: [], options: [], expires: [], streaming: false };
  const success = { ...preview, text: '完成', media: [{ kind: 'video' as const, label: 'a.mp4' }] };
  const clip = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'muse-quota-pool-'));
    db = openAppDatabase(':memory:');
  });

  afterEach(async () => {
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('picks accounts with highest remaining weekly quota first, skips exhausted/signed_out, and exposes global status + cooldown clear', async () => {
    const quotas: Record<string, MuseQuotaSnapshot> = {
      '1': makeQuota('1', 100), // exhausted -> skip
      '2': makeQuota('2', 85), // 15% left (low)
      '3': makeQuota('3', 12), // 88% left (highest!)
      '4': makeQuota('4', 0, { signedOut: true }), // signed out -> skip
      '5': makeQuota('5', 45), // 55% left (second!)
    };
    const picked: string[] = [];
    const activityEvents: Array<{ id: string; reason: string }> = [];
    let failThirdWithQuota = false;

    const host: PoolHost = {
      name: (id) => `Muse-${id}`,
      quotaOf: (id) => quotas[id],
      onAccountActivity: (id, reason) => activityEvents.push({ id, reason }),
      open: async (id, shot) => {
        picked.push(id);
        return {
          inspect: async () => ({ state: 'ready', preview }),
          submit: async () => ({ state: 'sent' }),
          read: async () =>
            id === '3' && failThirdWithQuota
              ? { sample: { ...preview, text: '额度不足，本次生成未启动。' }, failure: 'quota' }
              : { sample: success },
          collect: async () => Buffer.concat([clip, Buffer.from(shot.id + shot.version)]),
          close: () => {},
        };
      },
    };

    const desk = new ProjectDesk(
      db,
      async (e) => ({
        ticket: e.task.workflow?.ticket,
        sha256: e.task.workflow?.sha256,
        reason: 'ok',
        standalone: true,
        references: e.task.references,
        action: e.event === 'rebuild' ? 'rebuild' : 'accept',
        prompt: '重建提示词',
      }),
      host,
    );

    await desk.connect(root, cfg);
    desk.setAgents(root, { Antigravity: 'test' });
    await desk.setPool(root, { members: ['1', '2', '3', '4', '5'], parallel: 1 });
    await writeFile(join(root, 'ref.png'), 'ref');
    await writeFile(
      join(root, 'tasks', 'S01.json'),
      JSON.stringify({
        id: 'S01',
        version: 1,
        agent: 'Antigravity',
        dispatch: 'send',
        context: 'portable',
        pool: 'accounts',
        title: '镜头一',
        prompt: '测试优先选高余量号',
        references: ['ref.png'],
        output: 'S01.mp4',
      }),
    );

    // First task must pick account '3' (88% left) instead of '1' (exhausted), '2' (15%), or '4' (signed out)!
    for (let i = 0; i < 10; i++) {
      await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); });
    }
    expect(picked).toEqual(['3']);
    expect(activityEvents).toContainEqual({ id: '3', reason: 'delivered' });

    // Now account '3' hits video-specific quota limit -> must enter cooldown & fail over to '5' (55% left, second highest!)
    failThirdWithQuota = true;
    await writeFile(
      join(root, 'tasks', 'S02.json'),
      JSON.stringify({
        id: 'S02',
        version: 1,
        agent: 'Antigravity',
        dispatch: 'send',
        context: 'portable',
        pool: 'accounts',
        title: '镜头二',
        prompt: '测试视频限额换号到次高余量',
        references: ['ref.png'],
        output: 'S02.mp4',
      }),
    );
    for (let i = 0; i < 20; i++) {
      await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); });
    }
    expect(picked).toEqual(['3', '3', '5']);
    expect(activityEvents).toContainEqual({ id: '3', reason: 'quota' });

    // Global pool status shows '3' in quota cooldown; clearPoolCooldown restores it to ready!
    const statusBefore = desk.getGlobalPoolStatus(['1', '2', '3', '4', '5']);
    expect(statusBefore['3']?.state).toBe('quota');
    expect(statusBefore['3']?.retryAt).toBeGreaterThan(Date.now());
    expect(desk.clearPoolCooldown('3')).toBe(true);
    expect(desk.clearPoolCooldown('__proto__')).toBe(false);
    expect(desk.clearPoolCooldown('toString')).toBe(false);
    const statusAfter = desk.getGlobalPoolStatus(['3']);
    expect(statusAfter['3']?.state).toBe('ready');
    expect(statusAfter['3']?.retryAt).toBeUndefined();

    desk.dispose();
  });

  it('persists global account pool settings and OTP import keys in AppRepositories', () => {
    const vault = new SecretVault({
      isEncryptionAvailable: () => false,
      encryptString: (s) => Buffer.from(s, 'utf8'),
      decryptString: (b) => b.toString('utf8'),
    });
    const repos = new AppRepositories(db, vault);
    const a1 = repos.upsertAccount({ name: 'Muse-01', proxyMode: 'system' });
    const a2 = repos.upsertAccount({ name: 'Muse-02', proxyMode: 'system' });

    // Default: enabledAccountIds = null (all accounts enabled), defaultParallel = 2
    expect(repos.getGlobalAccountPool()).toEqual({ enabledAccountIds: null, defaultParallel: 2 });

    // Restrict explicitly to a1 and parallel = 3
    expect(repos.updateGlobalAccountPool({ enabledAccountIds: [a1.id, 'nonexistent'], defaultParallel: 3 })).toEqual({
      enabledAccountIds: [a1.id],
      defaultParallel: 3,
    });

    // Adding a2 appends it; deleting a1 removes it
    repos.addAccountToGlobalPool(a2.id);
    expect(repos.getGlobalAccountPool().enabledAccountIds).toEqual([a1.id, a2.id]);
    repos.removeAccountFromGlobalPool(a1.id);
    expect(repos.getGlobalAccountPool().enabledAccountIds).toEqual([a2.id]);

    // Atomic delta add/remove prevents stale-closure overwrites
    expect(repos.updateGlobalAccountPool({ enabledAccountIds: null })).toEqual({
      enabledAccountIds: null,
      defaultParallel: 3,
    });
    expect(repos.updateGlobalAccountPool({ removeAccountIds: [a1.id] })).toEqual({
      enabledAccountIds: [a2.id],
      defaultParallel: 3,
    });
    expect(repos.updateGlobalAccountPool({ addAccountIds: [a1.id] }).enabledAccountIds?.sort()).toEqual(
      [a1.id, a2.id].sort(),
    );

    // OTP import bindings map key -> accountId, transfer on slot overwrite, and prune on delete
    repos.bindImportedOtpKey('hash_abc', a1.id);
    expect(repos.getImportedOtpBindings()).toEqual({ hash_abc: a1.id });
    // Overwriting a1 with a new email replaces the old hash binding cleanly
    repos.bindImportedOtpKey('hash_new', a1.id);
    expect(repos.getImportedOtpBindings()).toEqual({ hash_new: a1.id });
    repos.bindImportedOtpKey('hash_def', a2.id);
    repos.unbindImportedOtpAccount(a1.id);
    expect(repos.getImportedOtpBindings()).toEqual({ hash_def: a2.id });
    expect(repos.listImportedOtpKeys()).toContain('hash_def');
  });

  it('records full-scene video quota limits with trigger timestamp, reconciles official resetsAt, and auto-expires', () => {
    const desk = new ProjectDesk(db, async () => ({ code: 0, text: '' }), {
      name: (id) => `Muse-0${id}`,
      open: async () => { throw new Error('unused'); },
      quotaOf: () => undefined,
    });
    const t0 = Date.UTC(2026, 11, 29, 5, 50, 0);

    // 1) Foreground browser hits rolling 7-day video limit without explicit time -> recheck + trigger timestamp
    expect(
      desk.recordQuotaLimit('1', {
        source: 'browser',
        errorText: 'Your video limit for the past 7 days has been reached.',
      }),
    ).toBe(true);
    const st1 = desk.getGlobalPoolStatus(['1'])['1']!;
    expect(st1.state).toBe('quota');
    expect(st1.retryAtKind).toBe('recheck');
    expect(st1.quotaSource).toBe('browser');
    expect(st1.quotaTriggeredAt).toBeGreaterThan(0);

    // 2) Official fetchSubscriptionAction returns exhausted + resetsAt -> upgrades recheck to exact official recovery time
    const officialResetSec = Math.floor((Date.now() + 2 * 86_400_000) / 1000);
    const snap = makeQuota('1', 100, { resetsAt: officialResetSec });
    expect(desk.reconcileQuotaSnapshot('1', snap)).toBe(true);
    const st2 = desk.getGlobalPoolStatus(['1'])['1']!;
    expect(st2.retryAtKind).toBe('exact');
    expect(st2.retryAt).toBe(officialResetSec * 1000);

    // 3) Clearing cooldown (e.g. account switch / manual clear) wipes all quota fields cleanly
    expect(desk.clearPoolCooldown('1')).toBe(true);
    const st3 = desk.getGlobalPoolStatus(['1'])['1']!;
    expect(st3.state).toBe('ready');
    expect(st3.quotaTriggeredAt).toBeUndefined();
    expect(st3.retryAt).toBeUndefined();
    expect(st3.retryAtKind).toBeUndefined();

    // 4) Explicit future countdown in message -> exact recovery time immediately
    expect(
      desk.recordQuotaLimit('2', {
        source: 'route',
        errorText: 'Video quota reached. Try again in 2 hours.',
      }),
    ).toBe(true);
    const st4 = desk.getGlobalPoolStatus(['2'])['2']!;
    expect(st4.retryAtKind).toBe('exact');
    expect(st4.quotaSource).toBe('route');
    expect((st4.retryAt ?? 0) - Date.now()).toBeGreaterThan(110 * 60_000);
    expect(t0).toBeGreaterThan(0);

    // 5) Deleting an account cleans its persisted cooldown history from SQLite
    desk.removeAccount('2');
    const stDeleted = desk.getGlobalPoolStatus(['2'])['2']!;
    expect(stDeleted.state).toBe('ready');
    expect(stDeleted.retryAt).toBeUndefined();

    desk.dispose();
  });

  it('auto-isolates plain-text video quota limits, preserves image usability, demotes post-cooldown probation behind healthy accounts, escalates backoff, and allows unchanged prompt on portable pool rebuild', async () => {
    const { vi } = await import('vitest');
    const { museLimitKind } = await import('../../src/shared/collaboration');
    const { confirmedQuotaFailure, nextDialogue } = await import('../../src/main/collaboration/dialogue');

    const muse05Reply =
      '已开始生成 **EP03_S03_cand_v1_720p_24fps_6s.mp4**。完成后直接在对话里返回，不上传临时存储、无公开链接。**EP03_S03_cand_v1 同样没能生成——还是同一个过去 7 天视频额度窗口已满**，只尝试一次、服务端直接拒绝，没有产出 take，也没有重试。没有可交付的 `EP03_S03_cand_v1_720p_24fps_6s.mp4`。现在排队待额度恢复的有 S02_v2、S03_v1 三条，恢复时间服务端没给出。';
    expect(museLimitKind(muse05Reply)).toBe('quota');
    expect(museLimitKind('過去 7 天的視頻生成額度已滿')).toBe('quota');
    expect(museLimitKind('7-day video quota window is full')).toBe('quota');
    expect(museLimitKind('動画生成枠がいっぱいです')).toBe('quota');
    expect(museLimitKind('동영상 생성 한도가 가득 찼습니다')).toBe('quota');
    expect(museLimitKind('Квота заполнена')).toBe('quota');
    expect(museLimitKind('当前额度还没满，可以继续生成')).toBeUndefined();
    expect(museLimitKind('Quota window is not full yet')).toBeUndefined();

    const parsedDlg = nextDialogue(undefined, { text: muse05Reply, options: [], expires: [], media: [], streaming: false }, 'muse');
    expect(parsedDlg?.state).toBe('request_limit');
    expect(parsedDlg?.limitKind).toBe('quota');
    expect(confirmedQuotaFailure(parsedDlg!)).toBe(true);

    let nowMs = Date.UTC(2027, 0, 2, 5, 15, 0);
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => nowMs);
    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==',
      'base64',
    );
    const futureSec = Math.floor((nowMs + 5 * 86_400_000) / 1000);
    const quotas: Record<string, MuseQuotaSnapshot> = {
      '5': makeQuota('5', 3, { resetsAt: futureSec }), // Muse-05: 97% left (highest weekly %)
      '4': makeQuota('4', 4, { resetsAt: futureSec }), // Muse-04: 96% left
      '1': makeQuota('1', 12, { resetsAt: futureSec }), // Muse-01: 88% left (healthy)
    };
    const pickedVideos: string[] = [];
    const pickedImages: string[] = [];
    const videoQuotaBlocked = new Set<string>(['5', '4']);
    const host: PoolHost = {
      name: (id) => `Muse-0${id}`,
      quotaOf: (id) => quotas[id],
      open: async (id, shot) => {
        const isImg = shot.output.endsWith('.png');
        if (isImg) pickedImages.push(id);
        else pickedVideos.push(id);
        return {
          inspect: async () => ({ state: 'ready', preview }),
          submit: async () => ({ state: 'sent' }),
          read: async () => {
            if (isImg) {
              return { sample: { ...preview, text: '图片完成', media: [{ kind: 'image' as const, label: 'img.png' }] } };
            }
            if (videoQuotaBlocked.has(id)) {
              // Simulate Muse-05 plain-text noMediaReply fallback path too
              return id === '5'
                ? {
                    settled: true,
                    noMediaReply: true,
                    sample: { ...preview, text: muse05Reply },
                  }
                : { sample: null, failure: 'quota', errorText: '过去 7 天视频额度窗口已满' };
            }
            return { sample: success };
          },
          collect: async () =>
            isImg ? pngBytes : Buffer.concat([clip, Buffer.from(`${shot.id}-${shot.version}-${nowMs}`)]),
          close: () => {},
        };
      },
    };

    try {
      const desk = new ProjectDesk(
        db,
        async (e) => ({
          ticket: e.task.workflow?.ticket,
          sha256: e.task.workflow?.sha256,
          reason: '满额切号，保持原定分镜提示词不变',
          standalone: true,
          references: e.task.references,
          action: e.event === 'rebuild' ? 'rebuild' : 'accept',
          // Exact same prompt as v1 -> MUST succeed for portable pool rebuild!
          prompt: e.task.prompt,
        }),
        host,
      );
      await desk.connect(root, cfg);
      desk.setAgents(root, { Antigravity: 'test' });
      await desk.setPool(root, { members: ['5', '4', '1'], parallel: 1 });
      await writeFile(join(root, 'ref.png'), 'ref');

      const submitShot = (id: string, output: string) =>
        writeFile(
          join(root, 'tasks', `${id}.json`),
          JSON.stringify({
            id,
            version: 1,
            agent: 'Antigravity',
            dispatch: 'send',
            context: 'portable',
            pool: 'accounts',
            title: id,
            prompt: `独立分镜 ${id} 完整提示词`,
            references: ['ref.png'],
            output,
          }),
        );
      const runScans = async (n: number) => {
        for (let i = 0; i < n; i++) {
          await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); });
        }
      };

      // 1) S01.mp4 tries Muse-05 (97%) -> plain-text quota -> rebuilds with SAME prompt -> tries Muse-04 (96%) -> quota -> finishes on Muse-01 (88%)!
      await submitShot('S01', 'S01.mp4');
      await runScans(30);
      expect(pickedVideos).toEqual(['5', '4', '1']);
      const stAfterS01 = desk.getGlobalPoolStatus(['5', '4', '1']);
      expect(stAfterS01['5']?.state).toBe('quota');
      expect(stAfterS01['5']?.quotaScope).toBe('video');
      expect(stAfterS01['5']?.quotaHits).toBe(1);
      expect(stAfterS01['4']?.state).toBe('quota');
      expect(stAfterS01['4']?.quotaScope).toBe('video');
      expect(stAfterS01['1']?.state).toBe('ready');

      // 2) Image task during video cooldown STILL runs on Muse-05 (highest weekly %) without wiping its video cooldown!
      await submitShot('IMG01', 'IMG01.png');
      await runScans(12);
      expect(pickedImages).toEqual(['5']);
      const stAfterImg = desk.getGlobalPoolStatus(['5']);
      expect(stAfterImg['5']?.state).toBe('quota');
      expect(stAfterImg['5']?.quotaScope).toBe('video');
      expect(stAfterImg['5']?.quotaHits).toBe(1);

      // 3) Advance 35 min (past initial 30m cooldown): Muse-05 & Muse-04 are now in probation, so S02.mp4 MUST STILL pick healthy Muse-01!
      nowMs += 35 * 60_000;
      const stProbation = desk.getGlobalPoolStatus(['5', '4', '1']);
      expect(stProbation['5']?.state).toBe('ready');
      expect(stProbation['5']?.quotaProbationAt).toBeGreaterThan(0);
      await submitShot('S02', 'S02.mp4');
      await runScans(12);
      expect(pickedVideos).toEqual(['5', '4', '1', '1']);

      // 4) Now Muse-01 also exhausts video quota -> fallback probes Muse-05 -> inspect() must NOT wipe quotaHits -> escalates to hit #2 (60m cooldown)!
      videoQuotaBlocked.add('1');
      await submitShot('S03', 'S03.mp4');
      await runScans(24);
      const stEscalated = desk.getGlobalPoolStatus(['5']);
      expect(stEscalated['5']?.state).toBe('quota');
      expect(stEscalated['5']?.quotaHits).toBe(2);
      expect((stEscalated['5']?.retryAt ?? 0) - nowMs).toBeGreaterThanOrEqual(55 * 60_000);

      // 5) Advance 65 min and un-exhaust Muse-05 -> delivering a real video automatically clears probation & restores Muse-05 to #1!
      nowMs += 65 * 60_000;
      videoQuotaBlocked.delete('5');
      await submitShot('S04', 'S04.mp4');
      await runScans(15);
      const stRecovered = desk.getGlobalPoolStatus(['5']);
      expect(stRecovered['5']?.state).toBe('ready');
      expect(stRecovered['5']?.quotaProbationAt).toBeUndefined();
      expect(stRecovered['5']?.quotaHits).toBeUndefined();

      desk.dispose();
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('auto-isolates region-restricted video accounts, allows image tasks, clears on node change without wiping quota, supports hot setPool, and releases awaiting_decision slots', async () => {
    const { isMuseRegionRestrictedText } = await import('../../src/shared/collaboration');
    const { formatRegionBlockBadge } = await import('../../src/shared/museQuota');
    const { confirmedRegionRestrictionFailure, nextDialogue } = await import('../../src/main/collaboration/dialogue');

    const muse16Reply =
      '这段没生成出来，如实报卡点：视频生成工具返回了明确的地区限制，当前账号所在国家/地区无法使用视频生成功能，不是临时故障，重试也不会恢复。如果你愿意，我可以先按同一构图生成一张静态关键帧图。';
    expect(isMuseRegionRestrictedText(muse16Reply)).toBe(true);
    expect(isMuseRegionRestrictedText('Video generation is not available in your country/region.')).toBe(true);
    expect(isMuseRegionRestrictedText('お住まいの地域では動画生成を利用できません。')).toBe(true);
    expect(isMuseRegionRestrictedText('현재 국가/지역에서는 동영상 생성을 사용할 수 없습니다.')).toBe(true);
    expect(isMuseRegionRestrictedText('In Ihrer Region nicht verfügbar.')).toBe(true);
    expect(isMuseRegionRestrictedText('Non disponible dans votre région.')).toBe(true);
    expect(isMuseRegionRestrictedText('Недоступно в вашем регионе.')).toBe(true);
    expect(isMuseRegionRestrictedText('该账号没有地区限制，可以正常生成视频。')).toBe(false);
    expect(isMuseRegionRestrictedText('No region restriction applies here.')).toBe(false);

    const dlgRegion = nextDialogue(
      undefined,
      {
        text: muse16Reply,
        options: ['先按同一构图生成一张静态关键帧图', '把视频生成不可用反馈给 Muse 团队'],
        expires: [],
        media: [],
        streaming: false,
      },
      'muse',
    );
    expect(confirmedRegionRestrictionFailure(dlgRegion!)).toBe(true);

    const pngBytes = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==',
      'base64',
    );
    const quotas: Record<string, MuseQuotaSnapshot> = {
      '16': makeQuota('16', 5), // 95% left
      '1': makeQuota('1', 20), // 80% left
      '3': makeQuota('3', 25), // 75% left
    };
    const pickedVideos: string[] = [];
    const pickedImages: string[] = [];
    let holdAcc1 = false;
    let triggerDecisionOn3 = false;
    let submitOfflineOnceOn16 = false;
    let regionBlock16 = true;

    const host: PoolHost = {
      name: (id) => `Muse-${id}`,
      quotaOf: (id) => quotas[id],
      open: async (id, shot) => {
        const isImg = shot.output.endsWith('.png');
        if (isImg) pickedImages.push(id);
        else pickedVideos.push(id);
        return {
          inspect: async () => ({ state: 'ready', preview }),
          submit: async () => {
            if (id === '16' && submitOfflineOnceOn16) {
              submitOfflineOnceOn16 = false;
              return { state: 'offline' };
            }
            return { state: 'sent' };
          },
          read: async () => {
            if (isImg) {
              return { sample: { ...preview, text: '图片完成', media: [{ kind: 'image' as const, label: 'img.png' }] } };
            }
            if (id === '16' && regionBlock16) {
              // Simulate Muse-16 returning region restriction WITH interactive fallback options
              return {
                settled: true,
                sample: {
                  ...preview,
                  text: muse16Reply,
                  options: ['先按同一构图生成一张静态关键帧图', '把视频生成不可用反馈给 Muse 团队'],
                },
              };
            }
            if (id === '3' && triggerDecisionOn3) {
              return {
                settled: true,
                sample: {
                  ...preview,
                  text: '请选择镜头节奏方案',
                  options: ['慢摇 5 秒', '快切 3 秒'],
                },
              };
            }
            if (id === '1' && holdAcc1) {
              return { sample: { userTurn: true }, progress: 45 };
            }
            return { sample: success };
          },
          collect: async () =>
            isImg ? pngBytes : Buffer.concat([clip, Buffer.from(`${shot.id}-${shot.version}-${id}`)]),
          close: () => {},
        };
      },
    };

    const desk = new ProjectDesk(
      db,
      async (e) => ({
        ticket: e.task.workflow?.ticket,
        sha256: e.task.workflow?.sha256,
        reason: '换号继续',
        standalone: true,
        references: e.task.references,
        action: e.event === 'rebuild' ? 'rebuild' : 'accept',
        prompt: e.task.prompt,
      }),
      host,
    );
    await desk.connect(root, cfg);
    desk.setAgents(root, { Antigravity: 'test' });
    await desk.setPool(root, { members: ['16', '1', '3'], parallel: 1 });
    await writeFile(join(root, 'ref.png'), 'ref');

    const submitShot = (id: string, output: string) =>
      writeFile(
        join(root, 'tasks', `${id}.json`),
        JSON.stringify({
          id,
          version: 1,
          agent: 'Antigravity',
          dispatch: 'send',
          context: 'portable',
          pool: 'accounts',
          title: id,
          prompt: `镜头 ${id} 完整提示词`,
          references: ['ref.png'],
          output,
        }),
      );
    const runScans = async (n: number) => {
      for (let i = 0; i < n; i++) {
        await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); });
      }
    };

    // 1) S28.mp4 tries Muse-16 (95%) -> region restriction WITH options -> auto-isolates Muse-16 & auto-rebuilds onto Muse-1!
    await submitShot('S28', 'S28.mp4');
    await runScans(22);
    expect(pickedVideos).toEqual(['16', '1']);
    const st16 = desk.getGlobalPoolStatus(['16'])['16']!;
    expect(st16.state).toBe('blocked');
    expect(st16.blockedKind).toBe('region');
    expect(st16.blockedScope).toBe('video');
    expect(formatRegionBlockBadge(st16)).toBe('地区限制 · 暂停视频接单');

    // 2) Image task still uses Muse-16 without clearing its video region block
    await submitShot('IMG_R', 'IMG_R.png');
    await runScans(12);
    expect(pickedImages).toEqual(['16']);
    expect(desk.getGlobalPoolStatus(['16'])['16']?.blockedKind).toBe('region');

    // 3) Simulating proxy node change clears region block on Muse-16 without wiping quota on another account
    desk.recordQuotaLimit('3', { source: 'pool', errorText: '过去 7 天视频额度窗口已满', taskKind: 'video' });
    expect(desk.clearPoolCooldown('16', ['blocked', 'offline'])).toBe(true);
    expect(desk.clearPoolCooldown('3', ['blocked', 'offline'])).toBe(false);
    expect(desk.getGlobalPoolStatus(['16'])['16']?.state).toBe('ready');
    expect(desk.getGlobalPoolStatus(['3'])['3']?.state).toBe('quota');
    desk.clearPoolCooldown('3');

    // 4) Pre-send offline failure on Muse-16 puts it in brief offline cooldown and seamlessly requeues onto Muse-1 (no uncertain!)
    submitOfflineOnceOn16 = true;
    await submitShot('S25', 'S25.mp4');
    await runScans(16);
    expect(pickedVideos).toEqual(['16', '1', '16', '1']);
    expect(desk.getGlobalPoolStatus(['16'])['16']?.state).toBe('offline');
    desk.clearPoolCooldown('16');

    // 5) Hot setPool while Muse-1 is actively working + awaiting_decision immediately frees parallel slot
    regionBlock16 = false;
    quotas['1'] = makeQuota('1', 2); // Make Muse-1 highest remaining so S29 deterministically holds on Muse-1
    holdAcc1 = true;
    await desk.setPool(root, { members: ['1', '3', '16'], parallel: 1 });
    await submitShot('S29', 'S29.mp4');
    await runScans(6);
    expect(desk.isAccountBusyInPool('1')).toBe(true);

    // Hot-remove Muse-16 & bump parallel 1 -> 2 while Muse-1 is actively running!
    await desk.setPool(root, { members: ['1', '3'], parallel: 2 });
    triggerDecisionOn3 = true;
    await submitShot('S30', 'S30.mp4');
    await runScans(10);
    // S30 hit awaiting_decision on Muse-3 and MUST immediately release Muse-3's lease while Muse-1 stays busy!
    expect(desk.isAccountBusyInPool('1')).toBe(true);
    expect(desk.isAccountBusyInPool('3')).toBe(false);
    const s30View = (await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); })).projects[0].tasks.find((t) => t.id === 'S30');
    expect(s30View?.muse?.state).toBe('awaiting_decision');

    // S31 can immediately use freed Muse-3 while S29 finishes once unheld
    triggerDecisionOn3 = false;
    holdAcc1 = false;
    await submitShot('S31', 'S31.mp4');
    await runScans(16);
    const finalTasks = (await desk.scan(async () => { throw new Error('no tabs'); }, async () => { throw new Error('no tabs'); })).projects[0].tasks;
    expect(finalTasks.find((t) => t.id === 'S29')?.workflow?.phase).toBe('archived');
    expect(finalTasks.find((t) => t.id === 'S31')?.workflow?.phase).toBe('archived');

    desk.dispose();
  });
});
