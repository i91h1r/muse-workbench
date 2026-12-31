import type { AccountMuseTaskState, AccountRecord } from '../../../shared/types';
import { getAccountShortGlyph } from './pastelPalette';

export type CompanionMood = 'error' | 'done' | 'working' | 'paused' | 'idle' | 'sleep';
export type CompanionScope = 'all' | 'active';
export type CompanionItemKind = 'error' | 'done' | 'working' | 'paused' | 'online';

export interface CompanionAccountItem {
  accountId: string;
  name: string;
  glyph: string;
  kind: CompanionItemKind;
  detail: string;
  unreadCount: number;
  runtimeState: AccountRecord['runtimeState'];
  needsNodeFix: boolean;
}

export interface CompanionResolveInput {
  accounts: AccountRecord[];
  museTaskStates?: Record<string, AccountMuseTaskState>;
  activeAccountId: string | null;
  engineRunning: boolean;
  activeDownloadingCount: number;
  scope: CompanionScope;
  cycleIndex: number;
}

export interface CompanionResolvedState {
  mood: CompanionMood;
  effectiveScope: CompanionScope;
  engineDown: boolean;
  headline: string;
  subline: string;
  primaryAccountId: string | null;
  primaryItem: CompanionAccountItem | null;
  /** 按 报错 > 已完成 > 创作中 > 暂停 排序的待关注账号队列 */
  urgentQueue: CompanionAccountItem[];
  /** 其余在线空闲账号（供多号战况抽屉一键跳转/休眠） */
  idleOnlineItems: CompanionAccountItem[];
  counts: {
    error: number;
    done: number;
    working: number;
    paused: number;
    online: number;
    total: number;
    urgentTotal: number;
  };
}

const PRIORITY_RANK: Record<CompanionItemKind, number> = {
  error: 0,
  done: 1,
  working: 2,
  paused: 3,
  online: 4,
};

function formatHealthErrorText(acc: AccountRecord): string {
  if (acc.healthStatus === 'node_missing') return '节点已失效';
  if (acc.healthStatus === 'engine_down') return '代理引擎停止';
  if (acc.healthStatus === 'decrypt_failed') return '凭证需重导';
  if (acc.healthMessage) {
    return acc.healthMessage.length > 16 ? `${acc.healthMessage.slice(0, 16)}…` : acc.healthMessage;
  }
  return '代理连接异常';
}

function classifyAccount(
  acc: AccountRecord,
  task?: AccountMuseTaskState,
): CompanionAccountItem | null {
  const glyph = getAccountShortGlyph(acc.name);
  const hasHealthErr =
    acc.healthStatus === 'node_missing' ||
    acc.healthStatus === 'engine_down' ||
    acc.healthStatus === 'decrypt_failed' ||
    acc.healthStatus === 'error';

  if (hasHealthErr) {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'error',
      detail: formatHealthErrorText(acc),
      unreadCount: task?.unreadCompletedCount ?? 0,
      runtimeState: acc.runtimeState,
      needsNodeFix: acc.healthStatus === 'node_missing' || acc.healthStatus === 'error',
    };
  }

  if (task?.phase === 'error') {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'error',
      detail: task.statusText || '页面异常',
      unreadCount: task.unreadCompletedCount,
      runtimeState: acc.runtimeState,
      needsNodeFix: false,
    };
  }

  if ((task?.unreadCompletedCount ?? 0) > 0) {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'done',
      detail: task?.statusText || '新成片已完成',
      unreadCount: task?.unreadCompletedCount ?? 1,
      runtimeState: acc.runtimeState,
      needsNodeFix: false,
    };
  }

  if (task?.phase === 'working') {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'working',
      detail: task.statusText || 'Muse 创作中',
      unreadCount: 0,
      runtimeState: acc.runtimeState,
      needsNodeFix: false,
    };
  }

  if (task?.phase === 'paused') {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'paused',
      detail: task.statusText || '任务已暂停',
      unreadCount: 0,
      runtimeState: acc.runtimeState,
      needsNodeFix: false,
    };
  }

  if (acc.runtimeState !== 'hibernated') {
    return {
      accountId: acc.id,
      name: acc.name,
      glyph,
      kind: 'online',
      detail:
        acc.runtimeState === 'popped_out'
          ? '独立窗口运行中'
          : acc.lastLatencyMs
            ? `在线 · ${acc.lastLatencyMs}ms`
            : '在线待命中',
      unreadCount: 0,
      runtimeState: acc.runtimeState,
      needsNodeFix: false,
    };
  }

  return null;
}

/**
 * 纯函数多账号伴侣状态决策引擎：
 * - 全局模式按「引擎故障 > 账号报错 > 成片完工 > 正在创作 > 暂停 > 在线待机 > 休眠小憩」收敛
 * - 当前号模式紧盯正在打开的账号，同时保留全局 urgentQueue 胶囊，绝不漏掉后台急件
 * - 同一最高优先级存在多个账号时，随 cycleIndex 顺次轮播/点切
 */
export function resolveCompanionState(input: CompanionResolveInput): CompanionResolvedState {
  const {
    accounts,
    museTaskStates,
    activeAccountId,
    engineRunning,
    activeDownloadingCount,
    scope,
    cycleIndex,
  } = input;

  const urgentQueue: CompanionAccountItem[] = [];
  const idleOnlineItems: CompanionAccountItem[] = [];
  let onlineCount = 0;

  for (const acc of accounts) {
    if (acc.runtimeState !== 'hibernated') onlineCount += 1;
    const item = classifyAccount(acc, museTaskStates?.[acc.id]);
    if (!item) continue;
    if (item.kind === 'online') {
      idleOnlineItems.push(item);
    } else {
      urgentQueue.push(item);
    }
  }

  urgentQueue.sort((a, b) => PRIORITY_RANK[a.kind] - PRIORITY_RANK[b.kind]);

  const errorItems = urgentQueue.filter((i) => i.kind === 'error');
  const doneItems = urgentQueue.filter((i) => i.kind === 'done');
  const workingItems = urgentQueue.filter((i) => i.kind === 'working');
  const pausedItems = urgentQueue.filter((i) => i.kind === 'paused');

  const counts = {
    error: errorItems.length,
    done: doneItems.length,
    working: workingItems.length,
    paused: pausedItems.length,
    online: onlineCount,
    total: accounts.length,
    urgentTotal: urgentQueue.length,
  };

  const activeAccount = activeAccountId
    ? accounts.find((a) => a.id === activeAccountId) ?? null
    : null;
  const effectiveScope: CompanionScope = scope === 'active' && activeAccount ? 'active' : 'all';

  // 引擎停止永远是最高优先级告警
  if (!engineRunning) {
    return {
      mood: 'error',
      effectiveScope,
      engineDown: true,
      headline: '代理引擎已停止',
      subline: '点我立即重启内核恢复隔离通道',
      primaryAccountId: activeAccount?.id ?? null,
      primaryItem: null,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  // 单号贴身锁定模式（用户手动切到「当前」）
  if (effectiveScope === 'active' && activeAccount) {
    const activeItem = classifyAccount(activeAccount, museTaskStates?.[activeAccount.id]);
    if (!activeItem) {
      return {
        mood: 'paused',
        effectiveScope,
        engineDown: false,
        headline: `${activeAccount.name} 已休眠`,
        subline: '点我一键唤醒，保留原登录态',
        primaryAccountId: activeAccount.id,
        primaryItem: {
          accountId: activeAccount.id,
          name: activeAccount.name,
          glyph: getAccountShortGlyph(activeAccount.name),
          kind: 'paused',
          detail: '已休眠省内存',
          unreadCount: 0,
          runtimeState: activeAccount.runtimeState,
          needsNodeFix: false,
        },
        urgentQueue,
        idleOnlineItems,
        counts,
      };
    }

    const moodMap: Record<CompanionItemKind, CompanionMood> = {
      error: 'error',
      done: 'done',
      working: 'working',
      paused: 'paused',
      online: 'idle',
    };

    return {
      mood: moodMap[activeItem.kind],
      effectiveScope,
      engineDown: false,
      headline:
        activeItem.kind === 'done'
          ? `${activeItem.name} 成片好了`
          : activeItem.kind === 'error'
            ? `${activeItem.name} 异常`
            : activeItem.kind === 'working'
              ? `${activeItem.name} 创作中`
              : activeItem.kind === 'paused'
                ? `${activeItem.name} 已暂停`
                : `${activeItem.name} 待命中`,
      subline: activeItem.detail,
      primaryAccountId: activeItem.accountId,
      primaryItem: activeItem,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  // 全局总控模式：按最高紧急级别聚合 + 同级多号轮播/点切
  const pickFrom = (list: CompanionAccountItem[]): CompanionAccountItem => {
    const safeIdx = ((cycleIndex % list.length) + list.length) % list.length;
    return list[safeIdx]!;
  };

  if (errorItems.length > 0) {
    const item = pickFrom(errorItems);
    return {
      mood: 'error',
      effectiveScope,
      engineDown: false,
      headline:
        errorItems.length > 1
          ? `${errorItems.length} 个异常 · ${item.name}`
          : `${item.name} 异常`,
      subline: item.detail,
      primaryAccountId: item.accountId,
      primaryItem: item,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  if (doneItems.length > 0) {
    const item = pickFrom(doneItems);
    return {
      mood: 'done',
      effectiveScope,
      engineDown: false,
      headline:
        doneItems.length > 1
          ? `${doneItems.length} 个成片 · ${item.name}`
          : `${item.name} 成片好了`,
      subline: item.detail,
      primaryAccountId: item.accountId,
      primaryItem: item,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  if (workingItems.length > 0) {
    const item = pickFrom(workingItems);
    return {
      mood: 'working',
      effectiveScope,
      engineDown: false,
      headline:
        workingItems.length > 1
          ? `${workingItems.length} 个创作中 · ${item.name}`
          : `${item.name} 创作中`,
      subline: item.detail,
      primaryAccountId: item.accountId,
      primaryItem: item,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  if (activeDownloadingCount > 0) {
    return {
      mood: 'working',
      effectiveScope,
      engineDown: false,
      headline: `高速下载中 (${activeDownloadingCount})`,
      subline: '素材正在 8 线程落盘归档',
      primaryAccountId: activeAccount?.id ?? null,
      primaryItem: null,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  if (pausedItems.length > 0) {
    const item = pickFrom(pausedItems);
    return {
      mood: 'paused',
      effectiveScope,
      engineDown: false,
      headline: `${item.name} 已暂停`,
      subline: item.detail,
      primaryAccountId: item.accountId,
      primaryItem: item,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  if (onlineCount > 0) {
    const focusIdle =
      (activeAccount && idleOnlineItems.find((i) => i.accountId === activeAccount.id)) ||
      idleOnlineItems[0] ||
      null;
    return {
      mood: 'idle',
      effectiveScope,
      engineDown: false,
      headline: `${onlineCount} 个通道在线待命`,
      subline: focusIdle ? `${focusIdle.name} · ${focusIdle.detail}` : '随时可开始创作',
      primaryAccountId: focusIdle?.accountId ?? null,
      primaryItem: focusIdle,
      urgentQueue,
      idleOnlineItems,
      counts,
    };
  }

  return {
    mood: 'sleep',
    effectiveScope,
    engineDown: false,
    headline: '小猫正在小憩',
    subline: accounts.length > 0 ? '点任一通道唤醒创作' : '新建首个隔离账号吧',
    primaryAccountId: null,
    primaryItem: null,
    urgentQueue,
    idleOnlineItems,
    counts,
  };
}

export interface CompanionBounds {
  width: number;
  height: number;
  spriteSize: number;
  topSafe: number;
  floorY: number;
}

export interface CompanionPoint {
  x: number;
  y: number;
}

export interface RowAnchorResult extends CompanionPoint {
  offscreen: 'visible' | 'above' | 'below';
}

export interface RoamingWaypoint extends CompanionPoint {
  zone: 'floor' | 'meadow' | 'divider' | 'active_tab' | 'brand';
}

export function clampCompanionPosition(
  point: CompanionPoint,
  bounds: CompanionBounds,
): CompanionPoint {
  const minX = 4;
  const maxX = Math.max(minX, bounds.width - bounds.spriteSize - 4);
  const minY = bounds.topSafe;
  const maxY = Math.max(minY, bounds.floorY - bounds.spriteSize);
  return {
    x: Math.round(Math.min(maxX, Math.max(minX, point.x))),
    y: Math.round(Math.min(maxY, Math.max(minY, point.y))),
  };
}

export function computeRowAnchorPoint(input: {
  bounds: CompanionBounds;
  scrollBox: { top: number; bottom: number };
  rowRect: { top: number; bottom: number };
  collapsed: boolean;
}): RowAnchorResult {
  const { bounds, scrollBox, rowRect, collapsed } = input;
  const anchorX = collapsed
    ? Math.max(4, bounds.width - bounds.spriteSize - 3)
    : bounds.width - bounds.spriteSize - 6;

  if (rowRect.bottom < scrollBox.top + 8) {
    const pt = clampCompanionPosition(
      { x: anchorX, y: scrollBox.top - Math.round(bounds.spriteSize * 0.42) },
      bounds,
    );
    return { ...pt, offscreen: 'above' };
  }

  if (rowRect.top > scrollBox.bottom - 8) {
    const pt = clampCompanionPosition(
      { x: anchorX, y: Math.min(bounds.floorY, scrollBox.bottom) - bounds.spriteSize },
      bounds,
    );
    return { ...pt, offscreen: 'below' };
  }

  const targetY = collapsed
    ? rowRect.bottom - bounds.spriteSize + 2
    : rowRect.bottom - bounds.spriteSize + 4;
  const pt = clampCompanionPosition({ x: anchorX, y: targetY }, bounds);
  return { ...pt, offscreen: 'visible' };
}

export function pickIdleRoamingWaypoint(input: {
  bounds: CompanionBounds;
  scrollBox: { top: number; bottom: number };
  lastRowBottom: number | null;
  dividerY: number | null;
  activeItemTop: number | null;
  collapsed: boolean;
  stepIndex: number;
}): RoamingWaypoint {
  const { bounds, scrollBox, lastRowBottom, dividerY, activeItemTop, collapsed, stepIndex } = input;
  const floorTop = bounds.floorY - bounds.spriteSize;
  const rightX = collapsed
    ? Math.round((bounds.width - bounds.spriteSize) / 2)
    : bounds.width - bounds.spriteSize - 10;
  const leftX = collapsed ? Math.round((bounds.width - bounds.spriteSize) / 2) : 14;
  const midX = Math.round((bounds.width - bounds.spriteSize) / 2);

  const candidates: RoamingWaypoint[] = [];

  // 1. 底部状态栏上方散步（左/右）
  candidates.push({
    ...clampCompanionPosition({ x: leftX, y: floorTop }, bounds),
    zone: 'floor',
  });

  // 2. 账号列表下方空旷草坪自由漫步（若有空间）
  if (lastRowBottom !== null && bounds.floorY - lastRowBottom > bounds.spriteSize + 20) {
    const meadowMidY = lastRowBottom + Math.round((bounds.floorY - lastRowBottom - bounds.spriteSize) * 0.46);
    candidates.push({
      ...clampCompanionPosition({ x: midX, y: meadowMidY }, bounds),
      zone: 'meadow',
    });
    if (!collapsed) {
      candidates.push({
        ...clampCompanionPosition({ x: leftX + 10, y: Math.max(lastRowBottom + 10, meadowMidY - 26) }, bounds),
        zone: 'meadow',
      });
    }
  }

  // 3. 当前激活的液态白色标签肩部停留
  if (activeItemTop !== null) {
    candidates.push({
      ...clampCompanionPosition(
        { x: rightX, y: activeItemTop - Math.round(bounds.spriteSize * 0.72) },
        bounds,
      ),
      zone: 'active_tab',
    });
  }

  // 4. 底部状态栏右侧停靠
  candidates.push({
    ...clampCompanionPosition({ x: rightX, y: floorTop }, bounds),
    zone: 'floor',
  });

  // 5. 「隔离通道」分割台阶栖息
  if (dividerY !== null) {
    candidates.push({
      ...clampCompanionPosition(
        { x: rightX, y: dividerY - bounds.spriteSize + 10 },
        bounds,
      ),
      zone: 'divider',
    });
  } else if (scrollBox.top > bounds.topSafe + bounds.spriteSize) {
    candidates.push({
      ...clampCompanionPosition(
        { x: rightX, y: scrollBox.top - bounds.spriteSize + 6 },
        bounds,
      ),
      zone: 'divider',
    });
  }

  // 6. 顶部品牌栏右侧探头挥手
  if (!collapsed) {
    candidates.push({
      ...clampCompanionPosition({ x: rightX, y: bounds.topSafe + 4 }, bounds),
      zone: 'brand',
    });
  }

  const idx = ((stepIndex % candidates.length) + candidates.length) % candidates.length;
  return candidates[idx]!;
}
