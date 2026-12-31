import { describe, expect, it } from 'vitest';
import {
  createInitialPhysicsState,
  launchTossFromDrag,
  selectCompanionSpriteKey,
  startWalkOrJumpToTarget,
  stepCompanionPhysics,
  updatePetStrokeTracker,
  type PetStrokeTracker,
} from '../../src/renderer/src/utils/companionPhysics';

describe('companionPhysics 2D locomotion, gravity, and multi-frame sprite selection', () => {
  const bounds = { width: 216, height: 900, spriteSize: 56, topSafe: 56, floorY: 834 };

  it('alternates walk1 and walk2 stride frames and emits footstep dust while walking horizontally', () => {
    let state = createInitialPhysicsState(20, 778);
    state = startWalkOrJumpToTarget(state, 150, 778, bounds);
    expect(state.mode).toBe('ground_move');

    const seenFrames = new Set<number>();
    let footsteps = 0;
    for (let i = 0; i < 80; i++) {
      const res = stepCompanionPhysics(state, { bounds, shelfYs: [778], speedScale: 1 }, 0.016);
      state = res.next;
      seenFrames.add(state.walkFrame);
      if (res.events.includes('footstep')) footsteps += 1;
      if (state.mode === 'idle') break;
    }

    expect(state.mode).toBe('idle');
    expect(Math.abs(state.x - 150)).toBeLessThanOrEqual(2);
    expect(seenFrames.has(0)).toBe(true);
    expect(seenFrames.has(1)).toBe(true);
    expect(footsteps).toBeGreaterThanOrEqual(2);
  });

  it('crouches briefly for anticipation then leaps through the air for big vertical moves', () => {
    let state = createInitialPhysicsState(150, 720);
    state = startWalkOrJumpToTarget(state, 150, 420, bounds);
    expect(state.mode).toBe('crouch_jump');

    let sawAirborne = false;
    let sawLanded = false;
    for (let i = 0; i < 120; i++) {
      const res = stepCompanionPhysics(state, { bounds, shelfYs: [420, 778], speedScale: 1 }, 0.016);
      state = res.next;
      if (state.mode === 'airborne') sawAirborne = true;
      if (res.events.includes('landed')) sawLanded = true;
      if (state.mode === 'idle' && sawLanded) break;
    }

    expect(sawAirborne).toBe(true);
    expect(sawLanded).toBe(true);
    expect(state.mode).toBe('idle');
    expect(Math.abs(state.y - 420)).toBeLessThanOrEqual(3);
  });

  it('simulates gravity drop, bounces off sidebar walls when tossed, and lands softly on the floor', () => {
    let state = createInitialPhysicsState(120, 300);
    state = launchTossFromDrag(state, 520, -140);
    expect(state.mode).toBe('airborne');

    let wallBounced = false;
    let landed = false;
    for (let i = 0; i < 160; i++) {
      const res = stepCompanionPhysics(state, { bounds, shelfYs: [], speedScale: 1 }, 0.016);
      state = res.next;
      if (res.events.includes('wall_bounce')) wallBounced = true;
      if (res.events.includes('landed')) landed = true;
      if (state.mode === 'idle' && landed) break;
    }

    expect(wallBounced).toBe(true);
    expect(landed).toBe(true);
    expect(state.mode).toBe('idle');
    expect(state.y).toBe(bounds.floorY - bounds.spriteSize);
    expect(state.x).toBeGreaterThanOrEqual(4);
    expect(state.x + bounds.spriteSize).toBeLessThanOrEqual(bounds.width - 4);
  });

  it('selects animated blink, wave, alternating walk, working clapper, done cheer, dangle, and pet frames accurately', () => {
    expect(
      selectCompanionSpriteKey({
        mood: 'idle',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: true,
        gesture: null,
        gestureTick: 0,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('blink');

    expect(
      selectCompanionSpriteKey({
        mood: 'idle',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: false,
        gesture: 'wave',
        gestureTick: 0,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('wave');

    expect(
      selectCompanionSpriteKey({
        mood: 'idle',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: false,
        gesture: 'wave',
        gestureTick: 2,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('wave_r');

    expect(
      selectCompanionSpriteKey({
        mood: 'idle',
        physicsMode: 'ground_move',
        walkFrame: 1,
        isBlinking: false,
        gesture: null,
        gestureTick: 0,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('walk2');

    expect(
      selectCompanionSpriteKey({
        mood: 'working',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: false,
        gesture: null,
        gestureTick: 0,
        workingTick: 1,
        doneTick: 0,
      }),
    ).toBe('working2');

    expect(
      selectCompanionSpriteKey({
        mood: 'done',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: false,
        gesture: null,
        gestureTick: 0,
        workingTick: 0,
        doneTick: 1,
      }),
    ).toBe('done2');

    expect(
      selectCompanionSpriteKey({
        mood: 'working',
        physicsMode: 'dragging',
        walkFrame: 0,
        isBlinking: false,
        gesture: null,
        gestureTick: 0,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('dangle');

    expect(
      selectCompanionSpriteKey({
        mood: 'idle',
        physicsMode: 'idle',
        walkFrame: 0,
        isBlinking: false,
        gesture: 'pet',
        gestureTick: 0,
        workingTick: 0,
        doneTick: 0,
      }),
    ).toBe('pet');
  });

  it('detects gentle back-and-forth head petting strokes without false triggers on single pass-through', () => {
    let tracker: PetStrokeTracker = { lastX: null, lastDir: 0, reversals: 0, travel: 0, windowStartMs: 0 };

    // Single pass right across the head -> should NOT trigger petting
    for (const x of [10, 20, 32, 44]) {
      const r = updatePetStrokeTracker(tracker, x, 1000);
      tracker = r.next;
      expect(r.triggered).toBe(false);
    }

    // Now rub left then right gently -> triggers petting!
    let triggered = false;
    for (const [x, t] of [
      [30, 1120],
      [18, 1200],
      [34, 1310],
      [44, 1380],
    ] as const) {
      const r = updatePetStrokeTracker(tracker, x, t);
      tracker = r.next;
      if (r.triggered) triggered = true;
    }
    expect(triggered).toBe(true);
  });
});
