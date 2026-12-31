import { describe, expect, it } from 'vitest';
import type { AccountMuseTaskState, AccountRecord } from '../../src/shared/types';
import {
  clampCompanionPosition,
  computeRowAnchorPoint,
  pickIdleRoamingWaypoint,
  resolveCompanionState,
} from '../../src/renderer/src/utils/companionState';

function makeAccount(overrides: Partial<AccountRecord> & { id: string; name: string }): AccountRecord {
  return {
    groupName: '默认分组',
    notes: '',
    colorTag: '#cfc7fa',
    proxyMode: 'node',
    boundNodeName: '🇯🇵 日本-01',
    manualProxyId: null,
    downloadDir: null,
    lastExitIp: '54.248.132.119',
    lastExitCountry: 'JP',
    lastExitTimezone: 'Asia/Tokyo',
    lastLatencyMs: 65,
    lastCheckedAt: null,
    healthStatus: 'ok',
    healthMessage: null,
    runtimeState: 'hibernated',
    fingerprint: {
      seed: 'seed0001',
      timezoneMode: 'auto',
      manualTimezone: null,
      localeMode: 'auto',
      manualLocale: null,
      hardwareConcurrency: 10,
      deviceMemory: 16,
      screen: { width: 1920, height: 1080, availWidth: 1920, availHeight: 1040, colorDepth: 24, deviceScaleFactor: 2 },
      webglVendor: 'Apple',
      webglRenderer: 'Apple M4',
      macOsVersion: '15_1',
      mediaDevices: [],
      canvasNoise: true,
      webglNoise: true,
      audioNoise: true,
      clientRectsNoise: true,
    },
    sortOrder: 0,
    createdAt: '2026-12-27T00:00:00.000Z',
    lastActiveAt: null,
    ...overrides,
  };
}

describe('resolveCompanionState', () => {
  it('returns sleep mood when all accounts are hibernated and engine is healthy', () => {
    const accounts = [makeAccount({ id: 'a1', name: 'Muse-01' })];
    const res = resolveCompanionState({
      accounts,
      museTaskStates: {},
      activeAccountId: null,
      engineRunning: true,
      activeDownloadingCount: 0,
      scope: 'all',
      cycleIndex: 0,
    });

    expect(res.mood).toBe('sleep');
    expect(res.urgentQueue).toHaveLength(0);
    expect(res.counts.online).toBe(0);
  });

  it('orders multi-account urgent queue strictly as error > done > working > paused', () => {
    const accounts = [
      makeAccount({ id: 'a1', name: 'Muse-01', runtimeState: 'embedded' }),
      makeAccount({ id: 'a2', name: 'Muse-02', runtimeState: 'embedded' }),
      makeAccount({ id: 'a3', name: 'Muse-03', runtimeState: 'embedded' }),
      makeAccount({ id: 'a4', name: 'Muse-04', runtimeState: 'embedded', healthStatus: 'node_missing' }),
      makeAccount({ id: 'a5', name: 'Muse-05', runtimeState: 'embedded' }),
    ];
    const museTaskStates: Record<string, AccountMuseTaskState> = {
      a1: { phase: 'working', statusText: '视频渲染中', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
      a2: { phase: 'completed', statusText: '新生成 1 个视频成片', unreadCompletedCount: 1, lastCompletedAt: '', updatedAt: '' },
      a3: { phase: 'paused', statusText: '任务已暂停', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
      a5: { phase: 'working', statusText: '准备视频项目中', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
    };

    const res = resolveCompanionState({
      accounts,
      museTaskStates,
      activeAccountId: 'a1',
      engineRunning: true,
      activeDownloadingCount: 0,
      scope: 'all',
      cycleIndex: 0,
    });

    expect(res.mood).toBe('error');
    expect(res.urgentQueue.map((item) => [item.accountId, item.kind])).toEqual([
      ['a4', 'error'],
      ['a2', 'done'],
      ['a1', 'working'],
      ['a5', 'working'],
      ['a3', 'paused'],
    ]);
    expect(res.counts.error).toBe(1);
    expect(res.counts.done).toBe(1);
    expect(res.counts.working).toBe(2);
    expect(res.counts.paused).toBe(1);
  });

  it('supports active-account lock scope while still preserving global urgentQueue chips', () => {
    const accounts = [
      makeAccount({ id: 'a1', name: 'Muse-01', runtimeState: 'embedded' }),
      makeAccount({ id: 'a2', name: 'Muse-02', runtimeState: 'embedded' }),
    ];
    const museTaskStates: Record<string, AccountMuseTaskState> = {
      a1: { phase: 'working', statusText: '视频渲染中', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
      a2: { phase: 'completed', statusText: '新生成 1 个视频成片', unreadCompletedCount: 1, lastCompletedAt: '', updatedAt: '' },
    };

    const res = resolveCompanionState({
      accounts,
      museTaskStates,
      activeAccountId: 'a1',
      engineRunning: true,
      activeDownloadingCount: 0,
      scope: 'active',
      cycleIndex: 0,
    });

    // Locked on active account a1 (working), even though background a2 is done
    expect(res.mood).toBe('working');
    expect(res.primaryAccountId).toBe('a1');
    expect(res.headline).toContain('Muse-01');
    // Background urgent queue still exposes a2 so user never misses it
    expect(res.urgentQueue.some((i) => i.accountId === 'a2' && i.kind === 'done')).toBe(true);
  });

  it('flags engine down as highest-priority error mood', () => {
    const accounts = [makeAccount({ id: 'a1', name: 'Muse-01', runtimeState: 'embedded' })];
    const res = resolveCompanionState({
      accounts,
      museTaskStates: {},
      activeAccountId: 'a1',
      engineRunning: false,
      activeDownloadingCount: 0,
      scope: 'all',
      cycleIndex: 0,
    });

    expect(res.mood).toBe('error');
    expect(res.engineDown).toBe(true);
    expect(res.headline).toContain('代理引擎');
  });

  it('cycles through multiple working accounts cleanly when cycleIndex advances', () => {
    const accounts = [
      makeAccount({ id: 'a17', name: 'Muse-17', runtimeState: 'embedded' }),
      makeAccount({ id: 'a18', name: 'Muse-18', runtimeState: 'embedded' }),
    ];
    const museTaskStates: Record<string, AccountMuseTaskState> = {
      a17: { phase: 'working', statusText: '视频渲染中', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
      a18: { phase: 'working', statusText: '准备视频项目中', unreadCompletedCount: 0, lastCompletedAt: null, updatedAt: '' },
    };

    const first = resolveCompanionState({
      accounts,
      museTaskStates,
      activeAccountId: null,
      engineRunning: true,
      activeDownloadingCount: 0,
      scope: 'all',
      cycleIndex: 0,
    });
    const second = resolveCompanionState({
      accounts,
      museTaskStates,
      activeAccountId: null,
      engineRunning: true,
      activeDownloadingCount: 0,
      scope: 'all',
      cycleIndex: 1,
    });

    expect(first.mood).toBe('working');
    expect(first.primaryAccountId).toBe('a17');
    expect(second.primaryAccountId).toBe('a18');
  });
});

describe('sidebar roaming & patrol geometry', () => {
  const bounds = { width: 216, height: 900, spriteSize: 58, topSafe: 46, floorY: 834 };
  const scrollBox = { top: 260, bottom: 820 };

  it('perches neatly beside a visible account row inside the sidebar bounds', () => {
    const anchor = computeRowAnchorPoint({
      bounds,
      scrollBox,
      rowRect: { top: 410, bottom: 458 },
      collapsed: false,
    });

    expect(anchor.offscreen).toBe('visible');
    expect(anchor.x).toBeGreaterThanOrEqual(8);
    expect(anchor.x + bounds.spriteSize).toBeLessThanOrEqual(bounds.width);
    expect(anchor.y).toBeGreaterThanOrEqual(bounds.topSafe);
    expect(anchor.y + bounds.spriteSize).toBeLessThanOrEqual(bounds.floorY + 6);
  });

  it('clamps to top or bottom scroll rim with offscreen direction when target row is scrolled away', () => {
    const above = computeRowAnchorPoint({
      bounds,
      scrollBox,
      rowRect: { top: 150, bottom: 198 },
      collapsed: false,
    });
    expect(above.offscreen).toBe('above');
    expect(above.y).toBeLessThanOrEqual(scrollBox.top + 10);

    const below = computeRowAnchorPoint({
      bounds,
      scrollBox,
      rowRect: { top: 920, bottom: 968 },
      collapsed: false,
    });
    expect(below.offscreen).toBe('below');
    expect(below.y + bounds.spriteSize).toBeLessThanOrEqual(bounds.floorY + 4);
  });

  it('picks varied full-sidebar idle waypoints across floor, open meadow, divider, and active pill', () => {
    const points = [0, 1, 2, 3, 4].map((step) =>
      pickIdleRoamingWaypoint({
        bounds,
        scrollBox,
        lastRowBottom: 520,
        dividerY: 256,
        activeItemTop: 120,
        collapsed: false,
        stepIndex: step,
      }),
    );

    const distinctYs = new Set(points.map((p) => Math.round(p.y / 30)));
    expect(distinctYs.size).toBeGreaterThanOrEqual(3);
    for (const pt of points) {
      expect(pt.x).toBeGreaterThanOrEqual(4);
      expect(pt.x + bounds.spriteSize).toBeLessThanOrEqual(bounds.width - 2);
      expect(pt.y).toBeGreaterThanOrEqual(bounds.topSafe);
      expect(pt.y + bounds.spriteSize).toBeLessThanOrEqual(bounds.floorY + 4);
    }
  });

  it('clamps user-dragged coordinates strictly inside the sidebar width and safe height', () => {
    const clamped = clampCompanionPosition({ x: 350, y: 12 }, bounds);
    expect(clamped.x + bounds.spriteSize).toBeLessThanOrEqual(bounds.width - 4);
    expect(clamped.y).toBeGreaterThanOrEqual(bounds.topSafe);
  });
});
