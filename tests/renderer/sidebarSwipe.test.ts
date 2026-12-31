import { describe, expect, it } from 'vitest';
import type { AccountMuseTaskState, AccountRecord } from '../../src/shared/types';
import {
  clampSwipeOffset,
  resolveSwipeRelease,
  selectBatchCloseTargets,
  SWIPE_REVEAL_WIDTH,
} from '../../src/renderer/src/utils/sidebarSwipe';

function makeAcc(
  id: string,
  runtimeState: AccountRecord['runtimeState'],
): Pick<AccountRecord, 'id' | 'runtimeState'> {
  return { id, runtimeState };
}

describe('sidebarSwipe gesture math and batch-close targeting', () => {
  it('clamps horizontal swipe offset cleanly between full-commit max and 0 (with slight rubber-band resistance)', () => {
    expect(clampSwipeOffset(20)).toBe(0);
    expect(clampSwipeOffset(-40)).toBe(-40);
    expect(clampSwipeOffset(-80)).toBe(-80);
    expect(clampSwipeOffset(-200)).toBeGreaterThanOrEqual(-136);
    expect(clampSwipeOffset(-200)).toBeLessThan(-105);
  });

  it('resolves release into close / reveal / reset based on distance and flick velocity', () => {
    // Full swipe past commit threshold -> immediately close
    expect(resolveSwipeRelease(-112, 0)).toBe('close');
    // Fast deliberate left flick past reveal width -> immediately close
    expect(resolveSwipeRelease(-76, -0.75)).toBe('close');
    // Casual quick 56px swipe -> reveal button rather than accidental immediate close
    expect(resolveSwipeRelease(-56, -0.7)).toBe('reveal');
    // Moderate swipe -> snap open to reveal close pill
    expect(resolveSwipeRelease(-50, 0)).toBe('reveal');
    // Small accidental drag -> spring back closed
    expect(resolveSwipeRelease(-18, 0)).toBe('reset');
    // Swiping back right while open -> snap closed
    expect(resolveSwipeRelease(-SWIPE_REVEAL_WIDTH + 24, 0.35)).toBe('reset');
  });

  it('selects idle online accounts safely while skipping working, active, and hibernated accounts', () => {
    const accounts = [
      makeAcc('a1', 'embedded'), // active now
      makeAcc('a2', 'embedded'), // working on muse
      makeAcc('a3', 'embedded'), // online idle -> close!
      makeAcc('a4', 'popped_out'), // online idle popped out -> close!
      makeAcc('a5', 'hibernated'), // already hibernated -> skip
    ];
    const tasks: Record<string, AccountMuseTaskState> = {
      a2: {
        phase: 'working',
        statusText: '视频渲染中',
        unreadCompletedCount: 0,
        lastCompletedAt: null,
        updatedAt: '',
      },
    };

    expect(selectBatchCloseTargets(accounts, tasks, 'a1', 'idle_only')).toEqual(['a3', 'a4']);
    expect(selectBatchCloseTargets(accounts, tasks, 'a1', 'except_active')).toEqual([
      'a2',
      'a3',
      'a4',
    ]);
    expect(selectBatchCloseTargets(accounts, tasks, 'a1', 'all_online')).toEqual([
      'a1',
      'a2',
      'a3',
      'a4',
    ]);
  });
});
