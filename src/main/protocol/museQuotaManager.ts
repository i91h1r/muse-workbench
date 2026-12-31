import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { Session } from 'electron';
import {
  sanitizeMuseQuotaErrorText,
  type MuseQuotaErrorCode,
  type MuseQuotaSnapshot,
  type QuotaBatchRefreshState,
} from '../../shared/museQuota';
import type { AccountRecord } from '../../shared/types';
import { buildCoherentMacChromeUa } from '../browser/fingerprintProfile';
import type { EnsureSessionResult } from '../browser/sessionManager';
import {
  extractMuseViewerEmail,
  extractSavedAccountIdentity,
  fetchMuseAccountQuota,
  getCachedMuseQuotaAction,
  MuseQuotaError,
  normalizeValidViewerEmail,
  type QuotaFetchFn,
} from './museQuota';
import { createProxiedHttpTransport, probeMuseSavedAccountIdentity } from './noiseClient';

const SETTINGS_KEY = 'muse-quota-cache-v1';
const MUSE_CHUNK_URL_RE = /^https:\/\/(?:[a-z0-9-]+\.)?muse\.ai\/_next\/static\/[^?#]+\.js(?:\?.*)?$/i;
const MAX_OBSERVED_CHUNKS = 48;

export interface MuseQuotaManagerDeps {
  db: DatabaseSync;
  getAccount: (accountId: string) => AccountRecord | null;
  listAccounts: () => AccountRecord[];
  ensureAccountSession: (account: AccountRecord) => Promise<EnsureSessionResult>;
  onUpdated?: (accountId: string, snapshot: MuseQuotaSnapshot) => void;
  onBatchProgress?: (payload: { completed: number; total: number; accountId: string }) => void;
  /** 包裹内部 One-Tap 免密续签写 Cookie 过程，防止 authWatcher 误判成人工换号 */
  runInternalRenewal?: <T>(accountId: string, fn: () => Promise<T>) => Promise<T>;
  /** 获取 Electron 默认 UA 基线（避免本模块产生运行时 electron 依赖，便于单测） */
  getUserAgentFallback?: () => string;
  /** Optional custom fetch override for testing. */
  fetchOverride?: (accountId: string, ses: Session) => QuotaFetchFn;
}

const observedChunkUrls: string[] = [];
const attachedSessions = new WeakSet<Session>();

export function observeMuseSessionChunks(ses: Session): void {
  if (attachedSessions.has(ses)) return;
  attachedSessions.add(ses);
  const webRequest = ses.webRequest;
  if (!webRequest || typeof webRequest.onCompleted !== 'function') return;
  try {
    webRequest.onCompleted(
      { urls: ['*://muse.ai/_next/static/*.js', '*://*.muse.ai/_next/static/*.js'] },
      (details) => {
        if (details.statusCode < 200 || details.statusCode >= 400) return;
        if (!MUSE_CHUNK_URL_RE.test(details.url)) return;
        const idx = observedChunkUrls.indexOf(details.url);
        if (idx >= 0) observedChunkUrls.splice(idx, 1);
        observedChunkUrls.unshift(details.url);
        if (observedChunkUrls.length > MAX_OBSERVED_CHUNKS) {
          observedChunkUrls.length = MAX_OBSERVED_CHUNKS;
        }
      },
    );
  } catch {
    // ignore if webRequest listener cannot be attached
  }
}

export class MuseQuotaManager {
  private readonly snapshots = new Map<string, MuseQuotaSnapshot>();
  private readonly inFlight = new Map<string, { promise: Promise<MuseQuotaSnapshot>; controller: AbortController }>();
  private readonly accountEpochs = new Map<string, number>();
  private batchInFlight: Promise<{ completed: number; snapshots: Record<string, MuseQuotaSnapshot> }> | null = null;
  private batchState: QuotaBatchRefreshState = { running: false, completed: 0, total: 0 };

  constructor(private readonly deps: MuseQuotaManagerDeps) {
    this.hydrateFromDb();
  }

  getBatchState(): QuotaBatchRefreshState {
    return { ...this.batchState };
  }

  private nextEpoch(accountId: string): number {
    const next = (this.accountEpochs.get(accountId) ?? 0) + 1;
    this.accountEpochs.set(accountId, next);
    return next;
  }

  private currentEpoch(accountId: string): number {
    return this.accountEpochs.get(accountId) ?? 0;
  }

  private hydrateFromDb(): void {
    try {
      const row = this.deps.db
        .prepare('SELECT value FROM settings WHERE key = ?')
        .get(SETTINGS_KEY) as { value: string } | undefined;
      if (!row?.value) return;
      const parsed = JSON.parse(row.value) as Record<string, MuseQuotaSnapshot>;
      if (!parsed || typeof parsed !== 'object') return;
      const existingIds = new Set(this.deps.listAccounts().map((a) => a.id));
      let pruned = false;
      for (const [accountId, snap] of Object.entries(parsed)) {
        if (
          !snap ||
          typeof snap !== 'object' ||
          accountId === '__proto__' ||
          accountId === 'constructor' ||
          accountId === 'prototype'
        ) {
          pruned = true;
          continue;
        }
        if (existingIds.size > 0 && !existingIds.has(accountId)) {
          pruned = true;
          continue;
        }
        // 重启后历史缓存统一标为 stale，待用户或后台刷新
        this.snapshots.set(accountId, {
          ...snap,
          accountId,
          stale: true,
        });
      }
      if (pruned) this.persistToDb();
    } catch {
      // ignore corrupted cache
    }
  }

  private persistToDb(): void {
    try {
      const record: Record<string, MuseQuotaSnapshot> = {};
      for (const [id, snap] of this.snapshots.entries()) {
        record[id] = snap;
      }
      this.deps.db
        .prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)')
        .run(SETTINGS_KEY, JSON.stringify(record));
    } catch {
      // ignore write failure
    }
  }

  getSnapshot(accountId: string): MuseQuotaSnapshot | undefined {
    return this.snapshots.get(accountId);
  }

  getAllSnapshots(): Record<string, MuseQuotaSnapshot> {
    const out: Record<string, MuseQuotaSnapshot> = {};
    for (const [id, snap] of this.snapshots.entries()) {
      out[id] = snap;
    }
    return out;
  }

  removeAccount(accountId: string): void {
    this.nextEpoch(accountId);
    const active = this.inFlight.get(accountId);
    if (active) {
      active.controller.abort();
      this.inFlight.delete(accountId);
    }
    if (this.snapshots.delete(accountId)) {
      this.persistToDb();
    }
  }

  clearAccount(accountId: string): void {
    this.removeAccount(accountId);
  }

  private commit(
    accountId: string,
    snapshot: MuseQuotaSnapshot,
    guard?: { epoch: number; signal: AbortSignal },
  ): MuseQuotaSnapshot {
    if (guard) {
      if (guard.signal.aborted || guard.epoch !== this.currentEpoch(accountId) || !this.deps.getAccount(accountId)) {
        return snapshot;
      }
    }
    this.snapshots.set(accountId, snapshot);
    this.persistToDb();
    this.deps.onUpdated?.(accountId, snapshot);
    return snapshot;
  }

  private buildFailureSnapshot(
    accountId: string,
    code: MuseQuotaErrorCode,
    message: string,
    status?: number,
  ): MuseQuotaSnapshot {
    const prev = this.snapshots.get(accountId);
    // 已彻底退出登录时必须清除旧额度，避免误导调度器
    const keepSubscription = code !== 'signed_out' ? (prev?.subscription ?? null) : null;
    return {
      accountId,
      fetchedAt: Date.now(),
      stale: Boolean(keepSubscription),
      success: false,
      subscription: keepSubscription,
      error: sanitizeMuseQuotaErrorText(message),
      errorCode: code,
      ...(status ? { errorStatus: status } : {}),
    };
  }

  private async tryOneTapSilentRenew(
    fetchFn: QuotaFetchFn,
    signal: AbortSignal,
  ): Promise<{ status: 'renewed' | 'unavailable' | 'transient_error'; viewerEmail?: string }> {
    const waterfallId = randomUUID();
    const postNative = async (endpoint: string, payload: object, csrfToken?: string) => {
      const headers: Record<string, string> = {
        Accept: '*/*',
        'Content-Type': 'application/json',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/login',
        'Sec-Fetch-Site': 'same-origin',
        'X-Hatch-Waterfall-Id': waterfallId,
      };
      if (csrfToken) headers['X-Hatch-CSRF-Token'] = csrfToken;
      return fetchFn(`https://muse.ai/api/auth/native/${endpoint}`, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal,
      });
    };

    try {
      const rRestart = await postNative('restart', {});
      if (rRestart.status === 401 || rRestart.status === 403) return { status: 'unavailable' };
      if (rRestart.status !== 200 && rRestart.status !== 201) return { status: 'transient_error' };
      const jRestart = JSON.parse(await rRestart.text()) as Record<string, unknown>;
      const csrf = typeof jRestart.csrf_token === 'string' ? jRestart.csrf_token : '';
      if (!csrf) return { status: 'transient_error' };

      let savedAccounts = Array.isArray(jRestart.saved_accounts)
        ? (jRestart.saved_accounts as Array<Record<string, unknown>>)
        : [];
      if (savedAccounts.length === 0) {
        const rSaved = await postNative('saved-accounts', {}, csrf);
        if (rSaved.status === 200) {
          const jSaved = JSON.parse(await rSaved.text()) as Record<string, unknown>;
          if (Array.isArray(jSaved.saved_accounts)) {
            savedAccounts = jSaved.saved_accounts as Array<Record<string, unknown>>;
          }
        }
      }
      const candidate = savedAccounts.find(
        (item) =>
          item &&
          typeof item.saved_account_id === 'string' &&
          item.saved_account_id.length > 0 &&
          item.one_tap_available !== false,
      );
      if (!candidate) return { status: 'unavailable' };

      const candidateEmail = extractSavedAccountIdentity([candidate, ...savedAccounts]);

      const rLogin = await postNative(
        'one-tap-login',
        { saved_account_id: candidate.saved_account_id, security_key_related_origins: false },
        csrf,
      );
      if (![200, 201, 302, 303].includes(rLogin.status)) {
        return {
          status: rLogin.status === 401 || rLogin.status === 403 ? 'unavailable' : 'transient_error',
        };
      }
      if (rLogin.status === 200 || rLogin.status === 201) {
        try {
          const jLogin = JSON.parse((await rLogin.text()) || '{}') as Record<string, unknown>;
          if (
            jLogin.one_tap === 'unavailable' ||
            jLogin.registration_state === 'two_factor_required' ||
            jLogin.reactivation_required === true
          ) {
            return { status: 'unavailable' };
          }
        } catch {
          // non-JSON 200 is fine
        }
      }
      return { status: 'renewed', ...(candidateEmail ? { viewerEmail: candidateEmail } : {}) };
    } catch {
      return { status: 'transient_error' };
    }
  }

  async refreshAccount(accountId: string): Promise<MuseQuotaSnapshot> {
    const existing = this.inFlight.get(accountId);
    if (existing) return existing.promise;

    const controller = new AbortController();
    const epoch = this.currentEpoch(accountId);
    const promise = this.doRefreshAccount(accountId, { epoch, signal: controller.signal }).finally(() => {
      if (this.inFlight.get(accountId)?.promise === promise) {
        this.inFlight.delete(accountId);
      }
    });
    this.inFlight.set(accountId, { promise, controller });
    return promise;
  }

  private async doRefreshAccount(
    accountId: string,
    guard: { epoch: number; signal: AbortSignal },
  ): Promise<MuseQuotaSnapshot> {
    const account = this.deps.getAccount(accountId);
    if (!account) {
      return this.buildFailureSnapshot(accountId, 'aborted', '账号不存在');
    }

    // Fail-Closed：所有额度请求必须经过账号独立隔离会话与代理节点，绝不直连泄漏真实 IP
    const ensured = await this.deps.ensureAccountSession(account);
    if (guard.signal.aborted || guard.epoch !== this.currentEpoch(accountId)) {
      return this.buildFailureSnapshot(accountId, 'aborted', '额度查询已取消');
    }
    if (!ensured.ok) {
      return this.commit(
        accountId,
        this.buildFailureSnapshot(accountId, 'proxy_blocked', ensured.message),
        guard,
      );
    }

    const ses = ensured.session;
    observeMuseSessionChunks(ses);

    // 快速检查隔离分区 Cookie：完全没有 Muse 登录态 Cookie 时无需消耗代理流量
    const cookies = await ses.cookies.get({ url: 'https://muse.ai/' }).catch(() => []);
    const nowSec = Math.floor(Date.now() / 1000);
    const hasUnexpired = (name: string) =>
      cookies.some(
        (c) => c.name === name && Boolean(c.value) && (!c.expirationDate || c.expirationDate > nowSec),
      );
    const hasOneTap = hasUnexpired('__Host-hatch_one_tap');
    const hasMuseAuthCookie =
      cookies.some(
        (c) =>
          Boolean(c.value) &&
          (c.name === 'hatch_sess' ||
            c.name === 'hatch_gw' ||
            c.name === '__Host-hatch_one_tap' ||
            c.name === 'hatch_native_auth_device'),
      );
    if (!hasMuseAuthCookie) {
      return this.commit(
        accountId,
        this.buildFailureSnapshot(accountId, 'signed_out', '未检测到 Muse 登录会话', 401),
        guard,
      );
    }

    const fetchFn: QuotaFetchFn = this.deps.fetchOverride
      ? this.deps.fetchOverride(accountId, ses)
      : (url, init) => ses.fetch(url, { credentials: 'include', ...init });

    const probeSavedIdentityIsolated = async (): Promise<string | undefined> => {
      if (this.deps.fetchOverride) return undefined;
      if (normalizeValidViewerEmail(account.museEmail)) return undefined;
      const orderedCookies = [...cookies].sort((a, b) => {
        const aWide = a.domain?.startsWith('.') ? 0 : 1;
        const bWide = b.domain?.startsWith('.') ? 0 : 1;
        return aWide - bWide;
      });
      const cookieMap: Record<string, string> = {};
      for (const c of orderedCookies) {
        if (!c.name || !c.value) continue;
        if (
          c.name === '__Host-hatch_one_tap' ||
          c.name === 'hatch_native_auth_device' ||
          c.name === 'datr'
        ) {
          cookieMap[c.name] = c.value;
        }
      }
      if (!cookieMap['__Host-hatch_one_tap'] && !cookieMap.hatch_native_auth_device) {
        return undefined;
      }
      let proxyPort: number | null = ensured.proxyPort;
      let proxyHost = '127.0.0.1';
      const requireProxy = account.proxyMode !== 'system';
      if (!requireProxy && proxyPort === null && typeof ses.resolveProxy === 'function') {
        const resolved = await ses.resolveProxy('https://muse.ai/').catch(() => 'DIRECT');
        const proxyMatch = String(resolved).match(/\bPROXY\s+\[?([^:\s\]]+)\]?:(\d{1,5})\b/i);
        if (proxyMatch) {
          proxyHost = proxyMatch[1]!;
          proxyPort = Number(proxyMatch[2]);
        }
      }
      if (requireProxy && proxyPort === null) return undefined;
      const { userAgent } = buildCoherentMacChromeUa(
        this.deps.getUserAgentFallback?.() || '',
        account.fingerprint.macOsVersion,
      );
      const transport = createProxiedHttpTransport(
        proxyPort,
        requireProxy,
        guard.signal,
        undefined,
        proxyHost,
      );
      return probeMuseSavedAccountIdentity({
        cookies: cookieMap,
        httpRequest: transport,
        userAgent,
        acceptLanguage: ensured.resolvedGeo.acceptLanguage,
      });
    };

    const enrichViewerEmailIfMissing = async (
      snapshot: MuseQuotaSnapshot,
      hintEmail?: string,
    ): Promise<MuseQuotaSnapshot> => {
      if (snapshot.viewerEmail) return snapshot;
      if (hintEmail) return { ...snapshot, viewerEmail: hintEmail };
      if (normalizeValidViewerEmail(account.museEmail)) return snapshot;
      const fromSaved = await probeSavedIdentityIsolated().catch(() => undefined);
      if (fromSaved) return { ...snapshot, viewerEmail: fromSaved };
      if (!snapshot.success) return snapshot;
      const detected = await extractMuseViewerEmail(fetchFn, guard.signal).catch(() => undefined);
      return detected ? { ...snapshot, viewerEmail: detected } : snapshot;
    };

    try {
      const snapshot = await fetchMuseAccountQuota(accountId, fetchFn, {
        extraChunkUrls: observedChunkUrls,
        signal: guard.signal,
      });
      return this.commit(accountId, await enrichViewerEmailIfMissing(snapshot), guard);
    } catch (err) {
      if (guard.signal.aborted) {
        return this.buildFailureSnapshot(accountId, 'aborted', '额度查询已取消');
      }
      let discoveredHint: string | undefined;
      // 若 hatch_sess 过期但持有未过期 One-Tap Cookie，先静默免密续签并重试一次，避免误踢出调度池
      if (err instanceof MuseQuotaError && err.code === 'signed_out' && hasOneTap) {
        const renew = this.deps.runInternalRenewal
          ? await this.deps.runInternalRenewal(accountId, () =>
              this.tryOneTapSilentRenew(fetchFn, guard.signal),
            )
          : await this.tryOneTapSilentRenew(fetchFn, guard.signal);
        discoveredHint = renew.viewerEmail;
        if (guard.signal.aborted) {
          return this.buildFailureSnapshot(accountId, 'aborted', '额度查询已取消');
        }
        if (renew.status === 'renewed') {
          try {
            const retried = await fetchMuseAccountQuota(accountId, fetchFn, {
              extraChunkUrls: observedChunkUrls,
              signal: guard.signal,
            });
            return this.commit(
              accountId,
              await enrichViewerEmailIfMissing(retried, renew.viewerEmail),
              guard,
            );
          } catch (retryErr) {
            if (retryErr instanceof MuseQuotaError) {
              const failSnap = await enrichViewerEmailIfMissing(
                this.buildFailureSnapshot(accountId, retryErr.code, retryErr.message, retryErr.status),
                discoveredHint,
              );
              return this.commit(accountId, failSnap, guard);
            }
          }
        } else if (renew.status === 'transient_error') {
          const failSnap = await enrichViewerEmailIfMissing(
            this.buildFailureSnapshot(accountId, 'needs_renewal', '会话待免密续签', 401),
            discoveredHint,
          );
          return this.commit(accountId, failSnap, guard);
        }
      }

      if (err instanceof MuseQuotaError) {
        const failSnap = await enrichViewerEmailIfMissing(
          this.buildFailureSnapshot(accountId, err.code, err.message, err.status),
          discoveredHint,
        );
        return this.commit(accountId, failSnap, guard);
      }
      const msg = err instanceof Error ? err.message : String(err);
      const failSnap = await enrichViewerEmailIfMissing(
        this.buildFailureSnapshot(accountId, 'http', msg),
        discoveredHint,
      );
      return this.commit(accountId, failSnap, guard);
    }
  }

  async refreshAll(
    accountIds?: string[],
    concurrency = 4,
  ): Promise<{ completed: number; snapshots: Record<string, MuseQuotaSnapshot> }> {
    if (this.batchInFlight) {
      return this.batchInFlight;
    }

    const rawTargets =
      accountIds && accountIds.length > 0
        ? [...new Set(accountIds)].filter((id) => Boolean(this.deps.getAccount(id)))
        : this.deps.listAccounts().map((a) => a.id);

    const total = rawTargets.length;
    if (total === 0) {
      return { completed: 0, snapshots: {} };
    }

    const runBatch = async (): Promise<{ completed: number; snapshots: Record<string, MuseQuotaSnapshot> }> => {
      let completed = 0;
      const queue = [...rawTargets];
      const resultSnapshots: Record<string, MuseQuotaSnapshot> = {};
      this.batchState = { running: true, completed: 0, total };

      const recordStep = (id: string, snap?: MuseQuotaSnapshot) => {
        if (snap && this.deps.getAccount(id)) {
          resultSnapshots[id] = snap;
        }
        completed += 1;
        this.batchState = { running: true, completed, total };
        this.deps.onBatchProgress?.({ completed, total, accountId: id });
      };

      // 若全局 Action ID 尚未缓存，先顺序预热最多 3 个账号直到发现 Action ID 或命中已登录账号，其余账号即可单次 POST 秒查
      if (!getCachedMuseQuotaAction() && queue.length > 1) {
        let warmupTries = 0;
        while (queue.length > 0 && warmupTries < 3 && !getCachedMuseQuotaAction()) {
          const firstId = queue.shift()!;
          const snap = await this.refreshAccount(firstId).catch(() => undefined);
          recordStep(firstId, snap);
          if (snap && snap.errorCode !== 'signed_out' && snap.errorCode !== 'proxy_blocked') {
            warmupTries += 1;
          }
        }
      }

      const workerCount = Math.max(1, Math.min(concurrency, queue.length));
      const worker = async (): Promise<void> => {
        while (queue.length > 0) {
          const nextId = queue.shift();
          if (!nextId) break;
          const snap = await this.refreshAccount(nextId).catch(() => undefined);
          recordStep(nextId, snap);
        }
      };

      await Promise.all(Array.from({ length: workerCount }, () => worker()));
      this.batchState = { running: false, completed, total };
      return { completed, snapshots: resultSnapshots };
    };

    const promise = runBatch().finally(() => {
      if (this.batchInFlight === promise) {
        this.batchInFlight = null;
      }
      this.batchState = { running: false, completed: this.batchState.completed, total: this.batchState.total };
    });
    this.batchInFlight = promise;
    return promise;
  }
}
