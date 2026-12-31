import { EventEmitter } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ProductionPool } from '../../src/main/collaboration/pool';
import {
  MuseAuthWatcher,
  type AuthCookieLike,
  type CookieChangedListener,
  type MuseAuthChangeEvent,
} from '../../src/main/protocol/museAuthWatcher';

class MockCookieStore {
  private readonly emitter = new EventEmitter();
  private cookies: AuthCookieLike[] = [];

  constructor(initial: AuthCookieLike[] = []) {
    this.cookies = [...initial];
  }

  async get(_filter: { url: string }): Promise<AuthCookieLike[]> {
    return [...this.cookies];
  }

  on(event: 'changed', listener: CookieChangedListener): void {
    this.emitter.on(event, listener);
  }

  removeListener(event: 'changed', listener: CookieChangedListener): void {
    this.emitter.removeListener(event, listener);
  }

  listenerCount(): number {
    return this.emitter.listenerCount('changed');
  }

  emitSet(cookie: AuthCookieLike, cause = 'explicit'): void {
    const idx = this.cookies.findIndex(
      (c) => c.name === cookie.name && (c.domain ?? 'muse.ai') === (cookie.domain ?? 'muse.ai'),
    );
    if (idx >= 0) {
      const prev = this.cookies[idx]!;
      this.cookies[idx] = cookie;
      this.emitter.emit('changed', {}, prev, 'overwrite', true);
      this.emitter.emit('changed', {}, cookie, cause, false);
    } else {
      this.cookies.push(cookie);
      this.emitter.emit('changed', {}, cookie, cause, false);
    }
  }

  emitRemove(name: string, domain = 'muse.ai', cause = 'explicit'): void {
    const idx = this.cookies.findIndex(
      (c) => c.name === name && (c.domain ?? 'muse.ai') === domain,
    );
    const removed = idx >= 0 ? this.cookies.splice(idx, 1)[0]! : { name, value: '', domain };
    this.emitter.emit('changed', {}, removed, cause, true);
  }
}

describe('MuseAuthWatcher', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('seeds existing session without false trigger and fires switch on sign-out -> new login', async () => {
    vi.useFakeTimers();
    const events: MuseAuthChangeEvent[] = [];
    const watcher = new MuseAuthWatcher({
      debounceMs: 200,
      settleAfterSuppressMs: 100,
      onAuthChanged: (evt) => {
        events.push(evt);
      },
    });

    const store = new MockCookieStore([
      { name: 'hatch_sess', value: 'old-session-token', domain: 'muse.ai' },
      { name: '__Host-hatch_one_tap', value: 'old-one-tap', domain: 'muse.ai' },
    ]);
    watcher.attach('acc-1', { cookies: store });
    await Promise.resolve();

    // Opening an already-signed-in window produces zero spurious events
    await vi.advanceTimersByTimeAsync(500);
    expect(events).toEqual([]);

    // User explicitly logs out and logs into a different Muse account
    store.emitRemove('hatch_sess', 'muse.ai', 'explicit');
    store.emitSet({ name: 'hatch_sess', value: 'new-session-token', domain: 'muse.ai' });
    await vi.advanceTimersByTimeAsync(250);

    expect(events).toEqual([
      { accountId: 'acc-1', isAccountSwitchOrFreshLogin: true },
    ]);
    watcher.disposeAll();
  });

  it('ignores internal One-Tap renewal inside runSuppressed and updates baseline cleanly', async () => {
    vi.useFakeTimers();
    const events: MuseAuthChangeEvent[] = [];
    const watcher = new MuseAuthWatcher({
      debounceMs: 200,
      settleAfterSuppressMs: 300,
      onAuthChanged: (evt) => {
        events.push(evt);
      },
    });

    const store = new MockCookieStore([
      { name: 'hatch_sess', value: 'sess-v1', domain: 'muse.ai' },
      { name: '__Host-hatch_one_tap', value: 'one-tap-a', domain: 'muse.ai' },
    ]);
    watcher.attach('acc-1', { cookies: store });
    await Promise.resolve();

    await watcher.runSuppressed('acc-1', async () => {
      store.emitSet({ name: 'hatch_sess', value: 'sess-v2-renewed', domain: 'muse.ai' });
    });
    await vi.advanceTimersByTimeAsync(600);
    expect(events).toEqual([]);

    // Re-emitting the same renewed value after settle still does not fire
    store.emitSet({ name: 'hatch_sess', value: 'sess-v2-renewed', domain: 'muse.ai' });
    await vi.advanceTimersByTimeAsync(300);
    expect(events).toEqual([]);
    watcher.disposeAll();
  });

  it('distinguishes same-one-tap session overwrite vs one-tap identity switch', async () => {
    vi.useFakeTimers();
    const events: MuseAuthChangeEvent[] = [];
    const watcher = new MuseAuthWatcher({
      debounceMs: 200,
      onAuthChanged: (evt) => {
        events.push(evt);
      },
    });

    const store = new MockCookieStore([
      { name: 'hatch_sess', value: 'sess-a', domain: 'muse.ai' },
      { name: '__Host-hatch_one_tap', value: 'one-tap-a', domain: 'muse.ai' },
    ]);
    watcher.attach('acc-1', { cookies: store });
    await Promise.resolve();

    // Direct overwrite of hatch_sess without logout or one-tap change -> isAccountSwitchOrFreshLogin = false
    store.emitSet({ name: 'hatch_sess', value: 'sess-a2', domain: 'muse.ai' });
    await vi.advanceTimersByTimeAsync(250);
    expect(events).toEqual([
      { accountId: 'acc-1', isAccountSwitchOrFreshLogin: false },
    ]);

    // Switching account changes both hatch_sess and __Host-hatch_one_tap -> isAccountSwitchOrFreshLogin = true
    store.emitSet({ name: 'hatch_sess', value: 'sess-b', domain: 'muse.ai' });
    store.emitSet({ name: '__Host-hatch_one_tap', value: 'one-tap-b', domain: 'muse.ai' });
    await vi.advanceTimersByTimeAsync(250);
    expect(events).toEqual([
      { accountId: 'acc-1', isAccountSwitchOrFreshLogin: false },
      { accountId: 'acc-1', isAccountSwitchOrFreshLogin: true },
    ]);
    watcher.disposeAll();
  });

  it('treats next login after resetBaseline (clear cache / reset env) as fresh login and detaches cleanly', async () => {
    vi.useFakeTimers();
    const events: MuseAuthChangeEvent[] = [];
    const watcher = new MuseAuthWatcher({
      debounceMs: 200,
      onAuthChanged: (evt) => {
        events.push(evt);
      },
    });

    const store = new MockCookieStore([
      { name: 'hatch_sess', value: 'sess-1', domain: 'muse.ai' },
    ]);
    watcher.attach('acc-1', { cookies: store });
    await Promise.resolve();
    expect(store.listenerCount()).toBe(1);

    await watcher.runSuppressed('acc-1', async () => {
      store.emitRemove('hatch_sess', 'muse.ai', 'explicit');
    });
    watcher.resetBaseline('acc-1');
    await vi.advanceTimersByTimeAsync(1_200);
    expect(events).toEqual([]);

    store.emitSet({ name: 'hatch_sess', value: 'sess-fresh', domain: 'muse.ai' });
    await vi.advanceTimersByTimeAsync(250);
    expect(events).toEqual([
      { accountId: 'acc-1', isAccountSwitchOrFreshLogin: true },
    ]);

    watcher.detach('acc-1');
    expect(store.listenerCount()).toBe(0);
  });
});

describe('ProductionPool.clearCooldown onlyStates filter', () => {
  it('preserves quota cooldown when only non-quota states are requested, and clears all when omitted', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT)');
    const future = Date.now() + 3_600_000;
    db.prepare('INSERT INTO settings (key, value) VALUES (?, ?)').run(
      'muse-production',
      JSON.stringify({
        'acc-quota': { state: 'quota', retryAt: future, remaining: 0, checked: Date.now() },
        'acc-login': { state: 'login', retryAt: future, checked: Date.now() },
      }),
    );

    const pool = new ProductionPool(db);
    expect(pool.clearCooldown('acc-quota', ['login', 'offline', 'blocked', 'rate'])).toBe(false);
    expect(pool.globalStatus(['acc-quota'])['acc-quota']?.state).toBe('quota');

    expect(pool.clearCooldown('acc-login', ['login', 'offline', 'blocked', 'rate'])).toBe(true);
    expect(pool.globalStatus(['acc-login'])['acc-login']?.state).toBe('ready');

    expect(pool.clearCooldown('acc-quota')).toBe(true);
    const cleared = pool.globalStatus(['acc-quota'])['acc-quota'];
    expect(cleared?.state).toBe('ready');
    expect(cleared?.retryAt).toBeUndefined();
    expect(cleared?.remaining).toBeUndefined();
    db.close();
  });
});
