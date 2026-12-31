import { clampCompanionPosition, type CompanionBounds, type CompanionMood } from './companionState';

export type CompanionPhysicsMode = 'idle' | 'ground_move' | 'crouch_jump' | 'airborne' | 'dragging';

export type CompanionGesture = 'wave' | 'pet' | 'flip' | 'eat' | null;

export type CompanionSpriteKey =
  | 'sleep'
  | 'idle'
  | 'blink'
  | 'wave'
  | 'wave_r'
  | 'walk1'
  | 'walk2'
  | 'jump'
  | 'dangle'
  | 'pet'
  | 'working1'
  | 'working2'
  | 'done1'
  | 'done2'
  | 'error';

export type CompanionPhysicsEvent = 'footstep' | 'wall_bounce' | 'landed' | 'arrived';

export interface CompanionPhysicsState {
  x: number;
  y: number;
  vx: number;
  vy: number;
  targetX: number;
  targetY: number;
  facing: 1 | -1;
  mode: CompanionPhysicsMode;
  walkFrame: 0 | 1;
  strideAccum: number;
  crouchRemaining: number;
  /** 本次跳跃的目标高度（用于精准落到目标账号行或台阶上） */
  plannedLandingY: number | null;
  /** 自由抛掷时启用重力弹跳与墙面反弹 */
  isFreeToss: boolean;
  /** 落地/起跳挤压弹性倒计时（秒） */
  squashTimer: number;
  squashStrength: number;
  /** 拎起拖拽时的钟摆摆动角度与角速度 */
  swingDeg: number;
  swingVel: number;
}

export interface PetStrokeTracker {
  lastX: number | null;
  lastDir: -1 | 0 | 1;
  reversals: number;
  travel: number;
  windowStartMs: number;
}

const GRAVITY = 1380; // px / s^2
const WALL_RESTITUTION = 0.56;
const FLOOR_RESTITUTION = 0.34;
const STRIDE_PIXEL_STEP = 16;

export function createInitialPhysicsState(x: number, y: number): CompanionPhysicsState {
  return {
    x,
    y,
    vx: 0,
    vy: 0,
    targetX: x,
    targetY: y,
    facing: -1,
    mode: 'idle',
    walkFrame: 0,
    strideAccum: 0,
    crouchRemaining: 0,
    plannedLandingY: null,
    isFreeToss: false,
    squashTimer: 0,
    squashStrength: 0,
    swingDeg: 0,
    swingVel: 0,
  };
}

/**
 * 发起一次移动：
 * - 同层/短距：流畅迈步走过去（交替 walk1/walk2 + 小脚印）
 * - 跨行/大垂直落差：先微蹲蓄力 0.11s，再走抛物线轻盈跃起落位
 */
export function startWalkOrJumpToTarget(
  state: CompanionPhysicsState,
  rawTargetX: number,
  rawTargetY: number,
  bounds: CompanionBounds,
): CompanionPhysicsState {
  const clamped = clampCompanionPosition({ x: rawTargetX, y: rawTargetY }, bounds);
  const dx = clamped.x - state.x;
  const dy = clamped.y - state.y;
  const dist = Math.hypot(dx, dy);

  if (dist < 4) {
    return {
      ...state,
      targetX: clamped.x,
      targetY: clamped.y,
      isFreeToss: false,
    };
  }

  const nextFacing: 1 | -1 = Math.abs(dx) > 2 ? (dx < 0 ? -1 : 1) : state.facing;
  const needsJump = Math.abs(dy) >= 48 || dist >= 165;

  if (needsJump) {
    return {
      ...state,
      targetX: clamped.x,
      targetY: clamped.y,
      facing: nextFacing,
      mode: 'crouch_jump',
      crouchRemaining: 0.11,
      plannedLandingY: clamped.y,
      isFreeToss: false,
      squashTimer: 0.11,
      squashStrength: 0.14,
      vx: 0,
      vy: 0,
    };
  }

  return {
    ...state,
    targetX: clamped.x,
    targetY: clamped.y,
    facing: nextFacing,
    mode: 'ground_move',
    plannedLandingY: null,
    isFreeToss: false,
  };
}

/**
 * 从鼠标拎起释放后进入自由物理落体 + 侧栏弹墙模式
 */
export function launchTossFromDrag(
  state: CompanionPhysicsState,
  throwVx: number,
  throwVy: number,
): CompanionPhysicsState {
  const clampedVx = Math.max(-720, Math.min(720, throwVx));
  const clampedVy = Math.max(-620, Math.min(480, throwVy));
  return {
    ...state,
    mode: 'airborne',
    vx: clampedVx,
    vy: clampedVy,
    facing: Math.abs(clampedVx) > 25 ? (clampedVx < 0 ? -1 : 1) : state.facing,
    plannedLandingY: null,
    isFreeToss: true,
    crouchRemaining: 0,
    swingDeg: 0,
    swingVel: 0,
  };
}

function computeJumpLaunchVelocity(
  fromX: number,
  fromY: number,
  toX: number,
  toY: number,
): { vx: number; vy: number } {
  const dy = toY - fromY;
  // 向上跳或向下跳均保证一段轻盈好看的抛物线弧顶
  const apexY = Math.min(fromY, toY) - Math.max(36, Math.min(72, Math.abs(dy) * 0.28 + 30));
  const riseDist = Math.max(12, fromY - apexY);
  const fallDist = Math.max(12, toY - apexY);
  const vy = -Math.sqrt(2 * GRAVITY * riseDist);
  const tUp = Math.abs(vy) / GRAVITY;
  const tDown = Math.sqrt((2 * fallDist) / GRAVITY);
  const totalT = Math.max(0.26, tUp + tDown);
  const vx = (toX - fromX) / totalT;
  return { vx, vy };
}

export function stepCompanionPhysics(
  state: CompanionPhysicsState,
  input: {
    bounds: CompanionBounds;
    shelfYs: number[];
    speedScale: number;
  },
  rawDt: number,
): { next: CompanionPhysicsState; events: CompanionPhysicsEvent[] } {
  const dt = Math.min(0.045, Math.max(0.001, rawDt));
  const { bounds, speedScale } = input;
  const events: CompanionPhysicsEvent[] = [];

  const minX = 4;
  const maxX = Math.max(minX, bounds.width - bounds.spriteSize - 4);
  const minY = bounds.topSafe;
  const floorTopY = Math.max(minY, bounds.floorY - bounds.spriteSize);

  const next: CompanionPhysicsState = {
    ...state,
    squashTimer: Math.max(0, state.squashTimer - dt),
  };

  if (next.mode === 'dragging') {
    // 弹簧阻尼钟摆：拎起时自然摇晃回正
    const springForce = -next.swingDeg * 52 - next.swingVel * 7.5;
    next.swingVel += springForce * dt;
    next.swingDeg = Math.max(-28, Math.min(28, next.swingDeg + next.swingVel * dt));
    return { next, events };
  }

  if (next.mode === 'crouch_jump') {
    next.crouchRemaining -= dt;
    if (next.crouchRemaining <= 0) {
      const targetY = next.plannedLandingY ?? next.targetY;
      const launch = computeJumpLaunchVelocity(next.x, next.y, next.targetX, targetY);
      next.vx = launch.vx;
      next.vy = launch.vy;
      next.mode = 'airborne';
      next.crouchRemaining = 0;
      next.squashTimer = 0.14;
      next.squashStrength = -0.14; // 纵身拉长起跳
    }
    return { next, events };
  }

  if (next.mode === 'ground_move') {
    const dx = next.targetX - next.x;
    const dy = next.targetY - next.y;
    const dist = Math.hypot(dx, dy);

    if (dist <= 3) {
      next.x = next.targetX;
      next.y = next.targetY;
      next.vx = 0;
      next.vy = 0;
      next.mode = 'idle';
      next.squashTimer = 0.18;
      next.squashStrength = 0.08;
      events.push('arrived');
      return { next, events };
    }

    // 接近目标时平滑减速（ease-out），起跑时柔和加速
    const maxSpeed = 148 * Math.max(0.65, speedScale);
    const desiredSpeed = Math.min(maxSpeed, Math.max(48, dist * 4.2));
    const dirX = dx / dist;
    const dirY = dy / dist;
    const targetVx = dirX * desiredSpeed;
    const targetVy = dirY * desiredSpeed;
    const blend = Math.min(1, dt * 11);
    next.vx += (targetVx - next.vx) * blend;
    next.vy += (targetVy - next.vy) * blend;

    const stepX = next.vx * dt;
    const stepY = next.vy * dt;
    const stepDist = Math.hypot(stepX, stepY);

    if (stepDist >= dist) {
      next.x = next.targetX;
      next.y = next.targetY;
      next.vx = 0;
      next.vy = 0;
      next.mode = 'idle';
      next.squashTimer = 0.18;
      next.squashStrength = 0.08;
      events.push('arrived');
    } else {
      next.x = Math.min(maxX, Math.max(minX, next.x + stepX));
      next.y = Math.min(floorTopY, Math.max(minY, next.y + stepY));
      if (Math.abs(next.vx) > 6) {
        next.facing = next.vx < 0 ? -1 : 1;
      }
      next.strideAccum += stepDist;
      if (next.strideAccum >= STRIDE_PIXEL_STEP) {
        next.strideAccum -= STRIDE_PIXEL_STEP;
        next.walkFrame = next.walkFrame === 0 ? 1 : 0;
        events.push('footstep');
      }
    }
    return { next, events };
  }

  if (next.mode === 'airborne') {
    const prevY = next.y;
    next.vy += GRAVITY * dt;
    next.vx *= Math.pow(next.isFreeToss ? 0.92 : 0.99, dt * 60);
    next.x += next.vx * dt;
    next.y += next.vy * dt;

    // 撞左侧栏边界反弹
    if (next.x < minX) {
      next.x = minX;
      if (Math.abs(next.vx) > 40) {
        next.vx = Math.abs(next.vx) * WALL_RESTITUTION;
        next.facing = 1;
        events.push('wall_bounce');
      } else {
        next.vx = 0;
      }
    } else if (next.x > maxX) {
      next.x = maxX;
      if (Math.abs(next.vx) > 40) {
        next.vx = -Math.abs(next.vx) * WALL_RESTITUTION;
        next.facing = -1;
        events.push('wall_bounce');
      } else {
        next.vx = 0;
      }
    }

    // 撞顶部安全线缓冲
    if (next.y < minY) {
      next.y = minY;
      if (next.vy < 0) next.vy = Math.abs(next.vy) * 0.25;
    }

    // 计划内定点跳跃：下降经过 plannedLandingY 时精准柔和落位
    if (!next.isFreeToss && next.plannedLandingY !== null && next.vy >= 0 && next.y >= next.plannedLandingY) {
      next.x = Math.min(maxX, Math.max(minX, next.targetX));
      next.y = Math.min(floorTopY, Math.max(minY, next.plannedLandingY));
      next.vx = 0;
      next.vy = 0;
      next.plannedLandingY = null;
      next.mode = 'idle';
      next.squashTimer = 0.28;
      next.squashStrength = 0.16;
      events.push('landed', 'arrived');
      return { next, events };
    }

    // 自由抛掷下落：若经过下方某个账号台阶且下落不急，也可自然落到地板
    if (next.isFreeToss && next.vy > 0 && input.shelfYs.length > 0) {
      const crossedShelf = input.shelfYs.find(
        (sy) => prevY <= sy + 2 && next.y >= sy && sy < floorTopY - 24 && Math.abs(next.vx) < 95,
      );
      if (crossedShelf !== undefined) {
        next.y = crossedShelf;
        next.vx = 0;
        next.vy = 0;
        next.targetX = next.x;
        next.targetY = next.y;
        next.isFreeToss = false;
        next.mode = 'idle';
        next.squashTimer = 0.28;
        next.squashStrength = 0.16;
        events.push('landed');
        return { next, events };
      }
    }

    // 触底弹跳落地
    if (next.y >= floorTopY) {
      next.y = floorTopY;
      if (next.isFreeToss && next.vy > 270) {
        next.vy = -next.vy * FLOOR_RESTITUTION;
        next.vx *= 0.68;
        next.squashTimer = 0.22;
        next.squashStrength = 0.18;
        events.push('landed');
      } else {
        next.vx = 0;
        next.vy = 0;
        next.targetX = next.x;
        next.targetY = next.y;
        next.isFreeToss = false;
        next.plannedLandingY = null;
        next.mode = 'idle';
        next.squashTimer = 0.28;
        next.squashStrength = 0.16;
        events.push('landed', 'arrived');
      }
    }
    return { next, events };
  }

  return { next, events };
}

export function selectCompanionSpriteKey(input: {
  mood: CompanionMood;
  physicsMode: CompanionPhysicsMode;
  walkFrame: 0 | 1;
  isBlinking: boolean;
  gesture: CompanionGesture;
  gestureTick: number;
  workingTick: number;
  doneTick: number;
}): CompanionSpriteKey {
  const { mood, physicsMode, walkFrame, isBlinking, gesture, gestureTick, workingTick, doneTick } =
    input;

  if (physicsMode === 'dragging') return 'dangle';
  if (physicsMode === 'airborne') return 'jump';
  if (gesture === 'pet') return 'pet';
  if (gesture === 'flip' || gesture === 'eat') return gestureTick % 2 === 0 ? 'jump' : 'done2';
  if (physicsMode === 'ground_move') return walkFrame === 0 ? 'walk1' : 'walk2';

  if (gesture === 'wave') {
    const cycle: CompanionSpriteKey[] = ['wave', 'idle', 'wave_r', 'idle'];
    return cycle[((gestureTick % cycle.length) + cycle.length) % cycle.length]!;
  }

  if (mood === 'working') {
    return workingTick % 2 === 0 ? 'working1' : 'working2';
  }
  if (mood === 'done') {
    return doneTick % 2 === 0 ? 'done1' : 'done2';
  }
  if (mood === 'error') return 'error';
  if (mood === 'sleep' || mood === 'paused') return 'sleep';

  return isBlinking ? 'blink' : 'idle';
}

export function updatePetStrokeTracker(
  tracker: PetStrokeTracker,
  localX: number,
  nowMs: number,
): { next: PetStrokeTracker; triggered: boolean } {
  if (tracker.lastX === null || nowMs - tracker.windowStartMs > 1400) {
    return {
      next: {
        lastX: localX,
        lastDir: 0,
        reversals: 0,
        travel: 0,
        windowStartMs: nowMs,
      },
      triggered: false,
    };
  }

  const dx = localX - tracker.lastX;
  if (Math.abs(dx) < 3) {
    return { next: tracker, triggered: false };
  }

  const dir: -1 | 1 = dx > 0 ? 1 : -1;
  const reversals =
    tracker.lastDir !== 0 && tracker.lastDir !== dir ? tracker.reversals + 1 : tracker.reversals;
  const travel = tracker.travel + Math.abs(dx);

  if (reversals >= 2 && travel >= 28) {
    return {
      next: {
        lastX: localX,
        lastDir: 0,
        reversals: 0,
        travel: 0,
        windowStartMs: nowMs,
      },
      triggered: true,
    };
  }

  return {
    next: {
      lastX: localX,
      lastDir: dir,
      reversals,
      travel,
      windowStartMs: tracker.windowStartMs,
    },
    triggered: false,
  };
}
