import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from 'electron';
import {
  clearMuseQuotaActionCache,
  decodeNextFlightPayload,
  extractActionIdCandidatesFromSource,
  extractSavedAccountIdentity,
  extractSubscriptionFromHtml,
  extractViewerEmailFromHtml,
  fetchMuseAccountQuota,
  getCachedMuseQuotaAction,
  MuseQuotaError,
  parseSubscriptionActionBody,
  shouldUpgradeMuseEmail,
  type QuotaFetchFn,
} from '../../src/main/protocol/museQuota';
import { probeMuseSavedAccountIdentity } from '../../src/main/protocol/noiseClient';
import { MuseQuotaManager } from '../../src/main/protocol/museQuotaManager';
import { museLimitKind } from '../../src/shared/collaboration';
import { openAppDatabase } from '../../src/main/storage/database';
import {
  computeDynamicQuotaRecovery,
  describeMuseQuotaError,
  formatQuotaLimitBadge,
  formatQuotaResetCountdown,
  isAccountInGlobalPool,
  localizeMuseStatusSubtitle,
  localizeMuseTierName,
  localizeMuseTopupLabel,
  parseQuotaRetryAtFromText,
  parseRetryAfterHeader,
  quotaScheduleScore,
  sanitizeMuseQuotaErrorText,
  summarizeMuseQuota,
  type MuseQuotaSnapshot,
} from '../../src/shared/museQuota';
import type { AccountRecord } from '../../src/shared/types';
import { generateAccountFingerprint } from '../../src/main/browser/fingerprintProfile';

function makeResponse(body: string, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(body, {
    status: init.status ?? 200,
    headers: init.headers,
  });
}

function makeAccount(id: string): AccountRecord {
  return {
    id,
    name: `Muse-${id}`,
    groupName: '默认分组',
    notes: '',
    colorTag: '#6E5FF2',
    proxyMode: 'node',
    boundNodeName: 'Japan-01',
    manualProxyId: null,
    downloadDir: null,
    lastExitIp: '1.2.3.4',
    lastExitCountry: 'JP',
    lastExitTimezone: 'Asia/Tokyo',
    lastLatencyMs: 80,
    lastCheckedAt: null,
    healthStatus: 'ok',
    healthMessage: null,
    runtimeState: 'hibernated',
    fingerprint: generateAccountFingerprint(),
    sortOrder: 0,
    createdAt: new Date().toISOString(),
    lastActiveAt: null,
  };
}

describe('museQuota parser & Next.js Server Action fetcher', () => {
  beforeEach(() => {
    clearMuseQuotaActionCache();
  });

  it('parses React Flight multi-row subscription payload with $refs, $n bigints, and $D dates', () => {
    const flight = [
      '0:{"a":"$@1"}',
      '1:{"success":true,"subscription":"$2"}',
      '2:{"tier":{"tierId":"free","name":"Muse Free","tierCode":"FREE","isPaid":false,"rank":0},"usage":{"state":"METERED","percentUsed":18,"resetsAt":"$D2026-12-31T12:00:00.000Z","quotaStatus":"SUFFICIENT"},"statusSubtitle":"Weekly limit resets on Dec 31","topupBalance":"$n4000000000","topupTotal":"$n4000000000","topupRowValueLabel":"0% used (4B tokens left)"}',
    ].join('\n');

    const parsed = parseSubscriptionActionBody(flight);
    expect(parsed.success).toBe(true);
    expect(parsed.subscription?.tier.name).toBe('Muse Free');
    expect(parsed.subscription?.usage.state).toBe('METERED');
    expect(parsed.subscription?.usage.percentUsed).toBe(18);
    expect(parsed.subscription?.usage.resetsAt).toBe(Math.floor(Date.parse('2026-12-31T12:00:00.000Z') / 1000));
    expect(parsed.subscription?.topupBalance).toBe(4_000_000_000);
    expect(parsed.subscription?.topupRowValueLabel).toBe('0% used (4B tokens left)');
  });

  it('rejects auth failures cleanly as signed_out (including English & Japanese STEFI session-expired errors)', () => {
    const samples = [
      '0:{"success":false,"error":"Authentication required"}',
      '1:{"success":false,"subscription":null,"error":"STEFI hatch_subscription auth failed: Your session has expired. Please try again."}',
      '1:{"success":false,"subscription":null,"error":"STEFI hatch_subscription auth failed: セッションが期限切れになりました。もう一度お試しください。"}',
    ];
    for (const payload of samples) {
      let caught: unknown;
      try {
        parseSubscriptionActionBody(payload);
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(MuseQuotaError);
      expect((caught as MuseQuotaError).code).toBe('signed_out');
    }
  });

  it('extracts viewer email from authenticated HTML/Flight payloads while ignoring system/support addresses', () => {
    const htmlWithSystemOnly = `<script>{"email":"support@muse.ai","contact":"noreply@meta.com","sample":"test@example.com"}</script>`;
    expect(extractViewerEmailFromHtml(htmlWithSystemOnly)).toBeUndefined();

    const htmlWithFlightEmail = `<script>self.__next_f.push([1,"2:{\\"viewer\\":{\\"primaryEmail\\":\\"Alice.Creator@fexpost.com\\"}}\\n"])</script>`;
    expect(extractViewerEmailFromHtml(htmlWithFlightEmail)).toBe('alice.creator@fexpost.com');
  });

  it('extracts identity from muse.ai saved_accounts (contact/display_label/name), enforces upgrade-only precedence, and isolates cookies', async () => {
    expect(
      extractSavedAccountIdentity([
        { account_cuid: 'c1', contact: 'Mary.User@mailto.plus', display_label: 'Mary', one_tap_available: true },
      ]),
    ).toBe('mary.user@mailto.plus');
    expect(
      extractSavedAccountIdentity([
        { account_cuid: 'c1', contact: 'm***@fexpost.com', display_name: 'Mary Studio', one_tap_available: true },
      ]),
    ).toBe('m***@fexpost.com');
    expect(
      extractSavedAccountIdentity([
        { account_cuid: 'c1', name: 'Studio Alpha', display_label: 'Studio Alpha', one_tap_available: true },
      ]),
    ).toBe('Studio Alpha');

    // Never downgrade full email to masked email or display name; always upgrade low precision -> high precision
    expect(shouldUpgradeMuseEmail(null, 'Studio Alpha')).toBe(true);
    expect(shouldUpgradeMuseEmail('Studio Alpha', 'm***@fexpost.com')).toBe(true);
    expect(shouldUpgradeMuseEmail('m***@fexpost.com', 'mary@fexpost.com')).toBe(true);
    expect(shouldUpgradeMuseEmail('mary@fexpost.com', 'm***@fexpost.com')).toBe(false);
    expect(shouldUpgradeMuseEmail('mary@fexpost.com', 'Studio Alpha')).toBe(false);

    // probeMuseSavedAccountIdentity must NEVER send hatch_sess and must chain /restart -> /saved-accounts
    const seenRequests: Array<{ url: string; cookie: string; csrf?: string }> = [];
    const identity = await probeMuseSavedAccountIdentity({
      cookies: {
        hatch_sess: 'SENSITIVE_ACTIVE_SESSION_DO_NOT_SEND',
        __Host_ignored: 'x',
        '__Host-hatch_one_tap': 'ot_123',
        hatch_native_auth_device: 'dev_456',
      },
      httpRequest: async (req) => {
        seenRequests.push({
          url: req.url,
          cookie: req.headers.Cookie || '',
          csrf: req.headers['X-Hatch-CSRF-Token'],
        });
        if (req.url.endsWith('/restart')) {
          return {
            status: 201,
            headers: {
              'set-cookie': ['hatch_native_auth_csrf=tok1.sig; Path=/; HttpOnly'],
            },
            body: Buffer.from(JSON.stringify({ csrf_token: 'tok1', saved_accounts_available: true, saved_accounts: [] })),
          };
        }
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              saved_accounts: [
                {
                  account_cuid: 'cuid_1',
                  saved_account_id: 'sa_1',
                  contact: 'demo.user@fexpost.com',
                  display_label: 'demo.user@fexpost.com',
                  one_tap_available: true,
                },
              ],
            }),
          ),
        };
      },
    });
    expect(identity).toBe('demo.user@fexpost.com');
    expect(seenRequests).toHaveLength(2);
    for (const r of seenRequests) {
      expect(r.cookie).not.toContain('hatch_sess');
      expect(r.cookie).toContain('__Host-hatch_one_tap=ot_123');
      expect(r.cookie).toContain('hatch_native_auth_device=dev_456');
    }
    expect(seenRequests[1]?.csrf).toBe('tok1');
    expect(seenRequests[1]?.cookie).toContain('hatch_native_auth_csrf=tok1.sig');
  });

  it('extracts Next-Action IDs and inline subscription from HTML & flight chunks', () => {
    const js = `const ref = createServerReference("a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3", callServer, undefined, findSourceMapURL, "fetchSubscriptionAction");`;
    expect(extractActionIdCandidatesFromSource(js)).toEqual([
      'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3',
    ]);

    const html = `<script>self.__next_f.push([1,"1:{\\"subscription\\":{\\"tier\\":{\\"name\\":\\"Muse Pro\\",\\"isPaid\\":true},\\"usage\\":{\\"state\\":\\"UNLIMITED\\",\\"percentUsed\\":0}}}\\n"])</script>`;
    expect(decodeNextFlightPayload(html)).toContain('"Muse Pro"');
    const sub = extractSubscriptionFromHtml(html);
    expect(sub?.tier.name).toBe('Muse Pro');
    expect(sub?.usage.state).toBe('UNLIMITED');
  });

  it('discovers rotated Next-Action ID from JS chunks, caches globally, and reuses for next account in 1 POST', async () => {
    const newActionId = 'deadbeef0123456789abcdef0123456789abcdef01';
    const flightOk =
      '1:{"success":true,"subscription":{"tier":{"tierId":"free","name":"Muse Free","isPaid":false},"usage":{"state":"METERED","percentUsed":24,"resetsAt":1800000000,"quotaStatus":"SUFFICIENT"}}}';

    const calls: Array<{ url: string; method: string; action?: string; dpl?: string }> = [];
    const fetchMock: QuotaFetchFn = async (url, init) => {
      const headers = new Headers(init?.headers);
      const method = init?.method ?? 'GET';
      calls.push({
        url,
        method,
        action: headers.get('Next-Action') ?? undefined,
        dpl: headers.get('x-deployment-id') ?? undefined,
      });

      if (method === 'POST') {
        if (headers.get('Next-Action') === newActionId) {
          return makeResponse(flightOk, { headers: { 'content-type': 'text/x-component' } });
        }
        return makeResponse('Not found', { status: 404, headers: { 'x-nextjs-action-not-found': '1' } });
      }
      if (url.endsWith('/settings')) {
        return makeResponse(
          `<html><body data-dpl-id="dpl_20261229"><script src="/_next/static/chunks/settings_usage.js"></script></body></html>`,
          { headers: { 'content-type': 'text/html' } },
        );
      }
      if (url.includes('/_next/static/chunks/settings_usage.js')) {
        return makeResponse(
          `export const f = createServerReference("${newActionId}", fn, void 0, void 0, "fetchSubscriptionAction");`,
          { headers: { 'content-type': 'application/javascript' } },
        );
      }
      return makeResponse('<html></html>', { headers: { 'content-type': 'text/html' } });
    };

    const snap1 = await fetchMuseAccountQuota('acc-1', fetchMock);
    expect(snap1.success).toBe(true);
    expect(snap1.subscription?.usage.percentUsed).toBe(24);
    expect(getCachedMuseQuotaAction()).toEqual({ actionId: newActionId, deploymentId: 'dpl_20261229' });

    // Second account should immediately succeed with a single POST using the global cached actionId + dpl!
    calls.length = 0;
    const snap2 = await fetchMuseAccountQuota('acc-2', fetchMock);
    expect(snap2.success).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      method: 'POST',
      action: newActionId,
      dpl: 'dpl_20261229',
    });
  });

  it('classifies logged-out landing page as signed_out and redacts tokens from errors', async () => {
    const fetchMock: QuotaFetchFn = async () =>
      makeResponse('<main aria-label="Muse landing page"></main>', {
        status: 200,
        headers: { 'content-type': 'text/html', 'x-matched-path': '/oidc/logged-out' },
      });

    await expect(fetchMuseAccountQuota('acc-out', fetchMock)).rejects.toMatchObject({
      code: 'signed_out',
    });

    expect(
      sanitizeMuseQuotaErrorText('Cookie hatch_sess=secret_abc_123 Bearer tok_999 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.sig1234'),
    ).not.toMatch(/secret_abc_123|tok_999|sig1234/);
  });

  it('summarizes quota levels, countdowns, and scheduling priority scores accurately', () => {
    const now = Date.UTC(2026, 11, 29, 0, 0, 0);
    const futureSec = Math.floor((now + 50 * 3600 * 1000) / 1000);
    const pastSec = Math.floor((now - 3600 * 1000) / 1000);

    const healthy: MuseQuotaSnapshot = {
      accountId: 'a',
      fetchedAt: now,
      stale: false,
      success: true,
      subscription: {
        tier: { tierId: 'free', name: 'Muse Free', tierCode: 'FREE', isPaid: false, rank: 0 },
        usage: { state: 'METERED', percentUsed: 15, resetsAt: futureSec, quotaStatus: 'SUFFICIENT' },
        statusSubtitle: null,
        usageRowLabel: null,
        usageRowValueLabel: null,
        usageRowFooter: null,
        billingSubtitle: null,
        topupBalance: null,
        topupTotal: null,
        topupRowLabel: null,
        topupRowValueLabel: null,
        topupEligible: null,
        entryPointCtaLabel: null,
      },
    };
    const sum = summarizeMuseQuota(healthy, now);
    expect(sum.level).toBe('ok');
    expect(sum.remainingPercent).toBe(85);
    expect(formatQuotaResetCountdown(sum.resetAtMs, now)).toBe('2 天 2 小时后重置');
    expect(quotaScheduleScore(healthy, now)).toEqual({
      tier: 0,
      sortRemaining: 85,
      definitivelyUnavailable: false,
    });

    // Exhausted with future reset -> definitivelyUnavailable
    const exhausted: MuseQuotaSnapshot = {
      ...healthy,
      subscription: {
        ...healthy.subscription!,
        usage: { state: 'METERED', percentUsed: 100, resetsAt: futureSec, quotaStatus: 'EXHAUSTED' },
      },
    };
    expect(quotaScheduleScore(exhausted, now).definitivelyUnavailable).toBe(true);

    // Exhausted BUT topup tokens remain -> NOT definitivelyUnavailable!
    const withTopup: MuseQuotaSnapshot = {
      ...exhausted,
      subscription: { ...exhausted.subscription!, topupBalance: 100_000 },
    };
    expect(quotaScheduleScore(withTopup, now).definitivelyUnavailable).toBe(false);

    // Exhausted BUT reset time already passed -> unknown (tier 1) & stale, NOT tier 0 and NOT definitivelyUnavailable!
    const afterReset: MuseQuotaSnapshot = {
      ...exhausted,
      subscription: {
        ...exhausted.subscription!,
        usage: { state: 'METERED', percentUsed: 100, resetsAt: pastSec, quotaStatus: 'EXHAUSTED' },
      },
    };
    expect(quotaScheduleScore(afterReset, now)).toEqual({
      tier: 1,
      sortRemaining: 50,
      definitivelyUnavailable: false,
    });

    // Error text containing unrelated "429" must NOT trigger rateLimited; real errorStatus: 429 must not permanently ban
    const unrelated429: MuseQuotaSnapshot = {
      accountId: 'a',
      fetchedAt: now,
      stale: false,
      success: false,
      subscription: null,
      error: 'chunks=429 action not found',
      errorCode: 'action_not_found',
    };
    expect(summarizeMuseQuota(unrelated429, now).rateLimited).toBe(false);
    const real429: MuseQuotaSnapshot = {
      accountId: 'a',
      fetchedAt: now,
      stale: false,
      success: false,
      subscription: null,
      error: 'rate limited',
      errorCode: 'http',
      errorStatus: 429,
    };
    expect(summarizeMuseQuota(real429, now).rateLimited).toBe(true);
    expect(quotaScheduleScore(real429, now).definitivelyUnavailable).toBe(false);
    expect(describeMuseQuotaError({ errorCode: 'proxy_blocked', error: '代理引擎未运行' })).toContain('代理引擎未运行');
    expect(isAccountInGlobalPool({ enabledAccountIds: null, defaultParallel: 2 }, 'any')).toBe(true);
    expect(isAccountInGlobalPool({ enabledAccountIds: ['a'], defaultParallel: 2 }, 'b')).toBe(false);
  });

  it('short-circuits on HTTP 429 and detects x-action-redirect logged-out responses without blasting chunk discovery', async () => {
    let calls = 0;
    const rateLimitedFetch: QuotaFetchFn = async () => {
      calls += 1;
      return makeResponse('Too Many Requests', { status: 429 });
    };
    await expect(fetchMuseAccountQuota('acc-429', rateLimitedFetch)).rejects.toMatchObject({
      code: 'http',
      status: 429,
    });
    expect(calls).toBe(1);

    const redirectFetch: QuotaFetchFn = async () =>
      makeResponse('', { status: 303, headers: { 'x-action-redirect': '/oidc/logged-out' } });
    await expect(fetchMuseAccountQuota('acc-redir', redirectFetch)).rejects.toMatchObject({
      code: 'signed_out',
    });
  });

  it('prevents zombie snapshot commit after account deletion during in-flight refresh and supports One-Tap silent renew', async () => {
    const db = openAppDatabase(':memory:');
    let deleted = false;
    const acc1 = makeAccount('1');
    const acc2 = makeAccount('2');

    let releaseFetch!: () => void;
    const gate = new Promise<void>((r) => { releaseFetch = r; });

    const fakeSession = {
      cookies: {
        get: vi.fn(async () => [
          { name: 'hatch_sess', value: 'old', expirationDate: Math.floor(Date.now() / 1000) + 3600 },
          { name: '__Host-hatch_one_tap', value: 'onetap_ok', expirationDate: Math.floor(Date.now() / 1000) + 86400 },
        ]),
      },
      webRequest: undefined,
    } as unknown as Session;

    let acc2Renewed = false;
    const mgr = new MuseQuotaManager({
      db,
      getAccount: (id) => (id === '1' && !deleted ? acc1 : id === '2' ? acc2 : null),
      listAccounts: () => (deleted ? [acc2] : [acc1, acc2]),
      ensureAccountSession: async (acc) => ({
        ok: true,
        session: fakeSession,
        partition: `persist:account-${acc.id}`,
        proxyPort: 18080,
        resolvedGeo: { timezoneId: 'Asia/Tokyo', locale: 'ja-JP', languages: ['ja-JP'], acceptLanguage: 'ja-JP' },
      }),
      fetchOverride: (accountId) => async (url, init) => {
        if (accountId === '1') {
          await gate;
          return makeResponse(
            '1:{"success":true,"subscription":{"tier":{"name":"Muse Free"},"usage":{"state":"METERED","percentUsed":10}}}',
          );
        }
        if (url.endsWith('/api/auth/native/restart')) {
          return makeResponse(
            JSON.stringify({ csrf_token: 'csrf1', saved_accounts: [{ saved_account_id: 'sa_1', one_tap_available: true }] }),
          );
        }
        if (url.endsWith('/api/auth/native/one-tap-login')) {
          acc2Renewed = true;
          return makeResponse(JSON.stringify({ ok: true }));
        }
        if (!acc2Renewed && init?.method === 'POST') {
          return makeResponse(
            '1:{"success":false,"error":"STEFI hatch_subscription auth failed: Your session has expired. Please try again."}',
            { status: 200, headers: { 'content-type': 'text/x-component' } },
          );
        }
        return makeResponse(
          '1:{"success":true,"subscription":{"tier":{"name":"Muse Free"},"usage":{"state":"METERED","percentUsed":33}}}',
        );
      },
    });

    // Start refresh for acc1, then delete acc1 before response arrives -> must NOT commit zombie snapshot!
    const p1 = mgr.refreshAccount('1');
    await Promise.resolve();
    deleted = true;
    mgr.removeAccount('1');
    releaseFetch();
    await p1;
    expect(mgr.getSnapshot('1')).toBeUndefined();

    // acc2 hits 401 on initial quota POST -> auto-renews via One-Tap -> succeeds with 33% used!
    const s2 = await mgr.refreshAccount('2');
    expect(s2.success).toBe(true);
    expect(s2.subscription?.usage.percentUsed).toBe(33);
    db.close();
  });
});

describe('MuseQuotaManager fail-closed & cache behavior', () => {
  beforeEach(() => {
    clearMuseQuotaActionCache();
  });

  it('refuses network fetch when proxy session fails closed, and fast-fails signed_out when no Muse cookies exist', async () => {
    const db = openAppDatabase(':memory:');
    const acc1 = makeAccount('1');
    const acc2 = makeAccount('2');
    const fetchSpy = vi.fn<QuotaFetchFn>();

    const fakeSession = {
      cookies: { get: vi.fn(async () => []) },
      webRequest: undefined,
    } as unknown as Session;

    const mgr = new MuseQuotaManager({
      db,
      getAccount: (id) => (id === '1' ? acc1 : id === '2' ? acc2 : null),
      listAccounts: () => [acc1, acc2],
      ensureAccountSession: async (acc) =>
        acc.id === '1'
          ? { ok: false, reason: 'engine_down', message: '代理引擎未运行，已阻断访问' }
          : {
              ok: true,
              session: fakeSession,
              partition: 'persist:account-2',
              proxyPort: 18080,
              resolvedGeo: { timezoneId: 'Asia/Tokyo', locale: 'ja-JP', languages: ['ja-JP'], acceptLanguage: 'ja-JP' },
            },
      fetchOverride: () => fetchSpy,
    });

    const snap1 = await mgr.refreshAccount('1');
    expect(snap1.errorCode).toBe('proxy_blocked');
    expect(fetchSpy).not.toHaveBeenCalled();

    const snap2 = await mgr.refreshAccount('2');
    expect(snap2.errorCode).toBe('signed_out');
    expect(fetchSpy).not.toHaveBeenCalled();

    // Persisted cache hydrates as stale on restart
    const mgr2 = new MuseQuotaManager({
      db,
      getAccount: (id) => (id === '1' ? acc1 : id === '2' ? acc2 : null),
      listAccounts: () => [acc1, acc2],
      ensureAccountSession: async () => ({ ok: false, reason: 'engine_down', message: 'down' }),
    });
    expect(mgr2.getSnapshot('2')?.stale).toBe(true);
    db.close();
  });

  it('localizes Muse tier names, topup balances, and status subtitles into Simplified Chinese', () => {
    expect(localizeMuseTierName({ tierId: 'free', name: 'Muse Free', tierCode: 'FREE' })).toBe('免费版');
    expect(localizeMuseTierName({ tierId: 'pro', name: 'Muse Pro', tierCode: 'PRO' })).toBe('Pro 专业版');
    expect(localizeMuseTierName({ tierId: 'ja', name: '無料プラン', tierCode: '' })).toBe('免费版');

    expect(
      localizeMuseTopupLabel({
        topupBalance: 4_000_000_000,
        topupTotal: 4_000_000_000,
        topupRowValueLabel: '0% used (4B tokens left)',
      }),
    ).toBe('已用 0% · 剩余 40 亿 额度');
    expect(
      localizeMuseTopupLabel({
        topupBalance: null,
        topupTotal: null,
        topupRowValueLabel: '25% used (1.5M credits left)',
      }),
    ).toBe('已用 25%（剩余 150 万 积分）');

    const now = Date.UTC(2026, 11, 29, 0, 0, 0);
    expect(localizeMuseStatusSubtitle('Weekly limit resets in 5d', now)).toBe('5 天后重置');
    expect(localizeMuseStatusSubtitle('Free plan', now)).toBe('免费版周期额度');
    expect(localizeMuseStatusSubtitle('Unlimited', now)).toBe('不限量套餐');
  });

  it('parses exact recovery timestamps without false positives on rolling 7-day text and computes dynamic backoff', () => {
    const now = Date.UTC(2026, 11, 29, 6, 0, 0);

    // Must NOT misread rolling window description as "+7 days"
    expect(parseQuotaRetryAtFromText('Your video limit for the past 7 days has been reached.', now)).toBeUndefined();
    expect(parseQuotaRetryAtFromText('过去 7 天视频额度已达上限', now)).toBeUndefined();

    // Real Japanese & Chinese video weekly limit phrases must classify as 'quota'
    expect(
      museLimitKind('1週間の動画生成上限に達しました。さらに動画を作成するには、今すぐアップグレードしてください。'),
    ).toBe('quota');
    expect(museLimitKind('動画生成は予算超過で中断、再試行準備完了')).toBe('quota');
    expect(museLimitKind('视频的周额度还没恢复，工具直接拒绝了')).toBe('quota');
    expect(museLimitKind('视频额度这边没有确切恢复时间——工具只说「最近7天上限已达」，不给具体时刻')).toBe('quota');
    expect(
      parseQuotaRetryAtFromText(
        '视频额度这边没有确切恢复时间——工具只说「最近7天上限已达」。按这个说法推算：滚动满 7 天后，也就是 1 月 2 日下午起。',
        now,
      ),
    ).toBeUndefined();

    // Exact relative countdowns & Retry-After
    expect(parseQuotaRetryAtFromText('Limit reached. Try again in 2 hours 30 minutes.', now)).toBe(
      now + 150 * 60_000,
    );
    expect(parseQuotaRetryAtFromText('额度受限，请 3 小时后再试', now)).toBe(now + 3 * 3_600_000);
    // Explicit Chinese month-day recovery date (ignores past generation dates like 12月26日生成的)
    const cjkDateTs = parseQuotaRetryAtFromText(
      '你那批视频是 12月26日生成的，预计 12月30日 17:25 恢复使用',
      now,
    );
    expect(cjkDateTs).toBe(new Date(2026, 11, 30, 17, 25, 0, 0).getTime());

    // Exact Muse-04 follow-up chat reply: ignores past 12/26 and disclaimed 12/30 weekly reset, extracts 01/02 14:00!
    const muse04Followup = [
      '1週間の動画生成上限に達しました。さらに動画を作成するには、今すぐアップグレードしてください。',
      '视频额度这边没有确切恢复时间——工具只说「最近7天上限已达」，不给具体时刻，我查不到更细的。',
      '按这个说法推算：你那批视频是 12 月 26 日生成的，滚动满 7 天后，也就是 1 月 2 日下午起，名额会陆续腾出来。',
      '12 月 30 日晚重置的是账户周额度，和视频额度不一定同步，那天可以先试一条，但不保证能过。',
      '稳妥的时间点是 1 月 2 日下午。',
    ].join('\n');
    expect(parseQuotaRetryAtFromText(muse04Followup, now)).toBe(
      new Date(2027, 0, 2, 14, 0, 0, 0).getTime(),
    );

    // Random unrelated future date without recovery cue must NOT be misparsed
    expect(parseQuotaRetryAtFromText('我们 1 月 2 日下午开会讨论分镜', now)).toBeUndefined();
    expect(parseRetryAfterHeader('1800', now)).toBe(now + 1_800_000);

    // Adaptive backoff when no explicit timestamp (30m -> 60m -> 120m -> 240m)
    const r1 = computeDynamicQuotaRecovery({ nowMs: now, errorText: 'video_daily_budget_exhausted', previousHits: 0 });
    expect(r1).toEqual({ retryAt: now + 30 * 60_000, retryAtKind: 'recheck', hits: 1 });
    const r2 = computeDynamicQuotaRecovery({ nowMs: now, errorText: 'video_daily_budget_exhausted', previousHits: 1 });
    expect(r2).toEqual({ retryAt: now + 60 * 60_000, retryAtKind: 'recheck', hits: 2 });

    // Caps recheck at official resetsAt if sooner, or uses official resetsAt when weekly quota is exhausted
    const soonResetSec = Math.floor((now + 15 * 60_000) / 1000);
    const partialSnap: MuseQuotaSnapshot = {
      accountId: 'a',
      fetchedAt: now,
      stale: false,
      success: true,
      subscription: {
        tier: { tierId: 'free', name: 'Muse Free', tierCode: 'FREE', isPaid: false, rank: 0 },
        usage: { state: 'METERED', percentUsed: 40, resetsAt: soonResetSec, quotaStatus: 'SUFFICIENT' },
        statusSubtitle: null, usageRowLabel: null, usageRowValueLabel: null, usageRowFooter: null,
        billingSubtitle: null, topupBalance: null, topupTotal: null, topupRowLabel: null,
        topupRowValueLabel: null, topupEligible: null, entryPointCtaLabel: null,
      },
    };
    expect(computeDynamicQuotaRecovery({ nowMs: now, quotaSnapshot: partialSnap })).toEqual({
      retryAt: soonResetSec * 1000,
      retryAtKind: 'exact',
      hits: 1,
    });

    const badgeRecheck = formatQuotaLimitBadge(
      { state: 'quota', quotaTriggeredAt: now, retryAt: now + 30 * 60_000, retryAtKind: 'recheck' },
      now,
    );
    expect(badgeRecheck).toContain('触发');
    expect(badgeRecheck).toContain('官方未返恢复时间');
    expect(badgeRecheck).toContain('复检');

    // Web checkpoint rejection from fetchSubscriptionAction classifies as 'challenge'
    let cpErr: unknown;
    try {
      parseSubscriptionActionBody(
        '0:{"a":"$@1"}\n1:{"success":false,"subscription":null,"sessionRecovery":{"scope":"hatch","reason":"checkpoint"},"error":"Account requires a web checkpoint"}',
      );
    } catch (e) {
      cpErr = e;
    }
    expect(cpErr).toMatchObject({ code: 'challenge' });

    const badgeExact = formatQuotaLimitBadge(
      { state: 'quota', quotaTriggeredAt: now, retryAt: now + 2 * 3_600_000, retryAtKind: 'exact' },
      now,
    );
    expect(badgeExact).toContain('触发');
    expect(badgeExact).toContain('预计');
    expect(badgeExact).toContain('恢复');
  });
});
