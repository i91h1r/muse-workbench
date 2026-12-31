import type { AccountMuseTaskState, AccountRecord } from '../../../shared/types';

/** 轻滑停靠露出的右侧「关闭」按钮宽度（px） */
export const SWIPE_REVEAL_WIDTH = 64;

/** 深度左滑直接触发关闭的提交阈值（px） */
export const SWIPE_COMMIT_THRESHOLD = 104;

/** 过拉阻尼上限（px） */
export const SWIPE_MAX_PULL = 136;

export type SwipeReleaseAction = 'close' | 'reveal' | 'reset';
export type BatchCloseMode = 'idle_only' | 'except_active' | 'all_online';

/**
 * 约束水平左滑位移：
 * - 右滑（>= 0）归零，防止误拖出左侧边界
 * - 0 ~ -SWIPE_COMMIT_THRESHOLD 1:1 线性跟手
 * - 超过提交阈值后采用双曲阻尼回弹，最深停在 -SWIPE_MAX_PULL 内
 */
export function clampSwipeOffset(rawOffset: number): number {
  if (!Number.isFinite(rawOffset) || rawOffset >= 0) return 0;
  if (rawOffset >= -SWIPE_COMMIT_THRESHOLD) return rawOffset;
  const over = -rawOffset - SWIPE_COMMIT_THRESHOLD;
  const maxExtra = SWIPE_MAX_PULL - SWIPE_COMMIT_THRESHOLD;
  const dampedExtra = (maxExtra * over) / (over + 64);
  return -(SWIPE_COMMIT_THRESHOLD + dampedExtra);
}

/**
 * 根据松手时的左滑距离与瞬时速度（px/ms，左滑为负、右滑为正）判定落地动作：
 * - 'close'：深滑过阈值或过半速甩，直接休眠关闭该账号
 * - 'reveal'：轻滑过半停靠，露出红色「关闭」胶囊等待点击
 * - 'reset'：误触微动或主动右滑，回弹归位
 */
export function resolveSwipeRelease(
  offsetX: number,
  velocityX: number,
): SwipeReleaseAction {
  if (!Number.isFinite(offsetX)) return 'reset';
  const vel = Number.isFinite(velocityX) ? velocityX : 0;

  if (vel > 0.25) return 'reset';
  if (offsetX <= -SWIPE_COMMIT_THRESHOLD) return 'close';
  if (vel <= -0.7 && offsetX <= -72) return 'close';
  if (offsetX <= -34 || (vel <= -0.25 && offsetX <= -22)) return 'reveal';
  return 'reset';
}

/**
 * 按模式筛选可批量关闭（休眠）的在线账号 ID 列表：
 * - 'idle_only'：仅关闭闲置在线账号（自动跳过当前浏览中账号与正在生成任务的账号）
 * - 'except_active'：关闭除当前浏览账号外的全部在线账号
 * - 'all_online'：关闭全部在线账号
 */
export function selectBatchCloseTargets(
  accounts: ReadonlyArray<Pick<AccountRecord, 'id' | 'runtimeState'>>,
  museTaskStates: Record<string, AccountMuseTaskState> | undefined,
  activeAccountId: string | null,
  mode: BatchCloseMode,
): string[] {
  const online = accounts.filter((acc) => acc.runtimeState !== 'hibernated');
  if (mode === 'all_online') {
    return online.map((acc) => acc.id);
  }
  if (mode === 'except_active') {
    return online.filter((acc) => acc.id !== activeAccountId).map((acc) => acc.id);
  }
  return online
    .filter((acc) => {
      if (acc.id === activeAccountId) return false;
      const task = museTaskStates?.[acc.id];
      return task?.phase !== 'working';
    })
    .map((acc) => acc.id);
}
