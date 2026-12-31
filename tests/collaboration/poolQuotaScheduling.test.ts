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
});
