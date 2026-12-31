import { createHash } from 'node:crypto';

export interface AuthCookieLike {
  name: string;
  value: string;
  domain?: string;
  expirationDate?: number;
}

export type CookieChangedListener = (
  event: unknown,
  cookie: AuthCookieLike,
  cause: string,
  removed: boolean,
) => void;

export interface CookieStoreLike {
  get(filter: { url: string }): Promise<AuthCookieLike[]>;
  on(event: 'changed', listener: CookieChangedListener): unknown;
  removeListener?(event: 'changed', listener: CookieChangedListener): unknown;
  off?(event: 'changed', listener: CookieChangedListener): unknown;
}

export interface SessionWithCookiesLike {
  cookies: CookieStoreLike;
}

export interface MuseAuthChangeEvent {
  accountId: string;
  /** 从未登录/显式退出后新登录，或 One-Tap 身份凭据变化（可确定为换号或全新登录） */
  isAccountSwitchOrFreshLogin: boolean;
}

export interface MuseAuthWatcherOptions {
  debounceMs?: number;
  settleAfterSuppressMs?: number;
  onAuthChanged: (event: MuseAuthChangeEvent) => void | Promise<void>;
}

interface WatchedAccountEntry {
  cookies: CookieStoreLike;
  listener: CookieChangedListener;
  seeded: boolean;
  baselineSessHash: string | null;
  baselineOneTapHash: string | null;
  sawExplicitSignOut: boolean;
  pendingFreshOrSwitch: boolean;
  pendingOneTapChanged: boolean;
  debounceTimer?: ReturnType<typeof setTimeout>;
  suppressDepth: number;
  suppressUntil: number;
  disposed: boolean;
}

const DEFAULT_DEBOUNCE_MS = 1_800;
const DEFAULT_SETTLE_AFTER_SUPPRESS_MS = 1_000;
const ONE_TAP_COOKIE = '__Host-hatch_one_tap';

function hashCookieValue(value: string | null | undefined): string | null {
  if (!value) return null;
  return createHash('sha256').update(value).digest('hex').slice(0, 16);
}

function isMuseAuthDomain(domain?: string): boolean {
  if (!domain) return false;
  const normalized = domain.trim().toLowerCase().replace(/^\./, '');
  return normalized === 'muse.ai';
}

function pickLiveCookieValue(cookies: AuthCookieLike[], name: string, nowSec: number): string | null {
  // 优先精确域 muse.ai，其次 .muse.ai
  const matched = cookies
    .filter(
      (c) =>
        c.name === name &&
        Boolean(c.value) &&
        (!c.expirationDate || c.expirationDate > nowSec),
    )
    .sort((a, b) => {
      const aExact = a.domain?.startsWith('.') ? 1 : 0;
      const bExact = b.domain?.startsWith('.') ? 1 : 0;
      return aExact - bExact;
    });
  return matched[0]?.value ?? null;
}

export class MuseAuthWatcher {
  private readonly entries = new Map<string, WatchedAccountEntry>();
  private readonly debounceMs: number;
  private readonly settleAfterSuppressMs: number;

  constructor(private readonly options: MuseAuthWatcherOptions) {
    this.debounceMs = options.debounceMs ?? DEFAULT_DEBOUNCE_MS;
    this.settleAfterSuppressMs = options.settleAfterSuppressMs ?? DEFAULT_SETTLE_AFTER_SUPPRESS_MS;
  }

  attach(accountId: string, ses: SessionWithCookiesLike): void {
    const existing = this.entries.get(accountId);
    if (existing && !existing.disposed && existing.cookies === ses.cookies) {
      return;
    }
    if (existing) {
      this.detach(accountId);
    }

    const entry: WatchedAccountEntry = {
      cookies: ses.cookies,
      listener: () => {},
      seeded: false,
      baselineSessHash: null,
      baselineOneTapHash: null,
      sawExplicitSignOut: false,
      pendingFreshOrSwitch: false,
      pendingOneTapChanged: false,
      suppressDepth: 0,
      suppressUntil: 0,
      disposed: false,
    };

    const listener: CookieChangedListener = (_event, cookie, cause, removed) => {
      this.handleCookieChanged(accountId, entry, cookie, cause, removed);
    };
    entry.listener = listener;
    this.entries.set(accountId, entry);
    ses.cookies.on('changed', listener);

    void this.seedBaseline(entry);
  }

  private async seedBaseline(entry: WatchedAccountEntry): Promise<void> {
    try {
      const list = await entry.cookies.get({ url: 'https://muse.ai/' });
      if (entry.disposed || entry.seeded) return;
      const nowSec = Math.floor(Date.now() / 1000);
      entry.baselineSessHash = hashCookieValue(pickLiveCookieValue(list, 'hatch_sess', nowSec));
      entry.baselineOneTapHash = hashCookieValue(pickLiveCookieValue(list, ONE_TAP_COOKIE, nowSec));
      entry.seeded = true;
    } catch {
      if (!entry.disposed && !entry.seeded) {
        entry.seeded = true;
      }
    }
  }

  /**
   * 标记某账号已清空登录态（如清理缓存/重置环境后），确保下一次登录必被识别为全新登录或换号。
   */
  resetBaseline(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry || entry.disposed) return;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    entry.seeded = true;
    entry.baselineSessHash = null;
    entry.baselineOneTapHash = null;
    entry.sawExplicitSignOut = true;
    entry.pendingFreshOrSwitch = false;
    entry.pendingOneTapChanged = false;
    if (entry.suppressDepth === 0) {
      entry.suppressUntil = 0;
    }
  }

  /**
   * 同步当前会话 Cookie 为已稳定基线并取消待触发防抖（例如 OTP 导入完成后已主动查过额度）。
   */
  markSettled(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry || entry.disposed) return;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    entry.pendingFreshOrSwitch = false;
    entry.pendingOneTapChanged = false;
    entry.sawExplicitSignOut = false;
    entry.seeded = false;
    void this.seedBaseline(entry);
  }

  /**
   * 包裹内部程序化 Cookie 写入（如 One-Tap 免密续签、协议写回、清会话），避免误触发换号刷新循环。
   */
  async runSuppressed<T>(accountId: string, fn: () => Promise<T>): Promise<T> {
    const entry = this.entries.get(accountId);
    if (!entry || entry.disposed) {
      return fn();
    }
    entry.suppressDepth += 1;
    try {
      return await fn();
    } finally {
      entry.suppressDepth = Math.max(0, entry.suppressDepth - 1);
      entry.suppressUntil = Date.now() + this.settleAfterSuppressMs;
    }
  }

  private isSuppressed(entry: WatchedAccountEntry): boolean {
    return entry.suppressDepth > 0 || Date.now() < entry.suppressUntil;
  }

  private handleCookieChanged(
    accountId: string,
    entry: WatchedAccountEntry,
    cookie: AuthCookieLike,
    cause: string,
    removed: boolean,
  ): void {
    if (entry.disposed || !cookie || !isMuseAuthDomain(cookie.domain)) return;
    if (cookie.name !== 'hatch_sess' && cookie.name !== ONE_TAP_COOKIE) return;

    const suppressed = this.isSuppressed(entry);

    if (cookie.name === 'hatch_sess') {
      if (removed) {
        if (cause !== 'overwrite') {
          entry.seeded = true;
          entry.baselineSessHash = null;
          if (!suppressed) {
            entry.sawExplicitSignOut = true;
            if (entry.debounceTimer) {
              clearTimeout(entry.debounceTimer);
              entry.debounceTimer = undefined;
            }
          }
        }
        return;
      }

      const nextHash = hashCookieValue(cookie.value);
      if (!nextHash) return;

      if (suppressed) {
        entry.seeded = true;
        entry.baselineSessHash = nextHash;
        return;
      }

      // 若尚未完成异步基线读取，且这次事件紧跟在刚 attach 之后，避免误把初始态当成变更
      if (!entry.seeded) {
        entry.seeded = true;
        entry.baselineSessHash = nextHash;
        return;
      }

      if (nextHash === entry.baselineSessHash) return;

      const isFreshOrSwitch =
        entry.baselineSessHash === null ||
        entry.sawExplicitSignOut ||
        entry.pendingOneTapChanged;
      entry.baselineSessHash = nextHash;
      this.scheduleFlush(accountId, entry, isFreshOrSwitch);
      return;
    }

    // __Host-hatch_one_tap
    if (removed) {
      if (cause !== 'overwrite') {
        entry.seeded = true;
        entry.baselineOneTapHash = null;
        if (!suppressed) {
          entry.sawExplicitSignOut = true;
        }
      }
      return;
    }

    const nextOneTap = hashCookieValue(cookie.value);
    if (!nextOneTap) return;

    if (suppressed) {
      entry.seeded = true;
      entry.baselineOneTapHash = nextOneTap;
      return;
    }

    if (!entry.seeded) {
      entry.seeded = true;
      entry.baselineOneTapHash = nextOneTap;
      return;
    }

    if (nextOneTap === entry.baselineOneTapHash) return;

    const hadPreviousOneTap = entry.baselineOneTapHash !== null;
    entry.baselineOneTapHash = nextOneTap;
    if (hadPreviousOneTap || entry.sawExplicitSignOut) {
      entry.pendingOneTapChanged = true;
      if (entry.debounceTimer || entry.baselineSessHash !== null) {
        this.scheduleFlush(accountId, entry, true);
      }
    }
  }

  private scheduleFlush(
    accountId: string,
    entry: WatchedAccountEntry,
    isFreshOrSwitch: boolean,
  ): void {
    entry.pendingFreshOrSwitch = entry.pendingFreshOrSwitch || isFreshOrSwitch;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
    }
    entry.debounceTimer = setTimeout(() => {
      entry.debounceTimer = undefined;
      void this.flush(accountId, entry);
    }, this.debounceMs);
  }

  private async flush(accountId: string, entry: WatchedAccountEntry): Promise<void> {
    if (entry.disposed || this.isSuppressed(entry)) return;
    const isAccountSwitchOrFreshLogin =
      entry.pendingFreshOrSwitch || entry.pendingOneTapChanged;
    entry.pendingFreshOrSwitch = false;
    entry.pendingOneTapChanged = false;
    entry.sawExplicitSignOut = false;

    try {
      const list = await entry.cookies.get({ url: 'https://muse.ai/' });
      if (entry.disposed || this.isSuppressed(entry)) return;
      const nowSec = Math.floor(Date.now() / 1000);
      const liveSess = pickLiveCookieValue(list, 'hatch_sess', nowSec);
      const liveOneTap = pickLiveCookieValue(list, ONE_TAP_COOKIE, nowSec);
      entry.baselineSessHash = hashCookieValue(liveSess);
      entry.baselineOneTapHash = hashCookieValue(liveOneTap);
      if (!liveSess) return;
      await this.options.onAuthChanged({
        accountId,
        isAccountSwitchOrFreshLogin,
      });
    } catch {
      // ignore transient cookie read errors
    }
  }

  detach(accountId: string): void {
    const entry = this.entries.get(accountId);
    if (!entry) return;
    entry.disposed = true;
    if (entry.debounceTimer) {
      clearTimeout(entry.debounceTimer);
      entry.debounceTimer = undefined;
    }
    if (typeof entry.cookies.removeListener === 'function') {
      entry.cookies.removeListener('changed', entry.listener);
    } else if (typeof entry.cookies.off === 'function') {
      entry.cookies.off('changed', entry.listener);
    }
    this.entries.delete(accountId);
  }

  disposeAll(): void {
    for (const accountId of [...this.entries.keys()]) {
      this.detach(accountId);
    }
  }
}
