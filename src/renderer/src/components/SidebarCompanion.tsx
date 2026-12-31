import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  Cat,
  Check,
  ChevronDown,
  ChevronUp,
  Eye,
  MousePointerClick,
  Pause,
  Plus,
  Power,
  RefreshCw,
  Sparkles,
  Wrench,
  X,
} from 'lucide-react';
import type { AccountMuseTaskState, AccountRecord } from '../../../shared/types';
import spriteBlink from '../assets/companion/muse-companion-blink.webp';
import spriteDangle from '../assets/companion/muse-companion-dangle.webp';
import spriteDone1 from '../assets/companion/muse-companion-done1.webp';
import spriteDone2 from '../assets/companion/muse-companion-done2.webp';
import spriteError from '../assets/companion/muse-companion-error.webp';
import spriteIdle from '../assets/companion/muse-companion-idle.webp';
import spriteJump from '../assets/companion/muse-companion-jump.webp';
import spritePet from '../assets/companion/muse-companion-pet.webp';
import spriteSleep from '../assets/companion/muse-companion-sleep.webp';
import spriteWalk1 from '../assets/companion/muse-companion-walk1.webp';
import spriteWalk2 from '../assets/companion/muse-companion-walk2.webp';
import spriteWave from '../assets/companion/muse-companion-wave.webp';
import spriteWaveR from '../assets/companion/muse-companion-wave_r.webp';
import spriteWorking1 from '../assets/companion/muse-companion-working1.webp';
import spriteWorking2 from '../assets/companion/muse-companion-working2.webp';
import {
  createInitialPhysicsState,
  launchTossFromDrag,
  selectCompanionSpriteKey,
  startWalkOrJumpToTarget,
  stepCompanionPhysics,
  updatePetStrokeTracker,
  type CompanionGesture,
  type CompanionPhysicsState,
  type CompanionSpriteKey,
  type PetStrokeTracker,
} from '../utils/companionPhysics';
import {
  clampCompanionPosition,
  computeRowAnchorPoint,
  pickIdleRoamingWaypoint,
  resolveCompanionState,
  type CompanionAccountItem,
  type CompanionBounds,
  type CompanionMood,
  type CompanionScope,
} from '../utils/companionState';
import { selectBatchCloseTargets } from '../utils/sidebarSwipe';

interface SidebarCompanionProps {
  accounts: AccountRecord[];
  museTaskStates?: Record<string, AccountMuseTaskState>;
  activeAccountId: string | null;
  activeKey: string;
  nodeCount: number;
  engineRunning: boolean;
  activeDownloadingCount: number;
  collapsed: boolean;
  suppressRoaming?: boolean;
  asideRef: React.RefObject<HTMLElement | null>;
  scrollRef: React.RefObject<HTMLDivElement | null>;
  dividerRef: React.RefObject<HTMLDivElement | null>;
  itemRefs: React.MutableRefObject<Map<string, HTMLElement>>;
  onSelectAccount: (accountId: string) => void;
  onEditAccount: (account: AccountRecord) => void;
  onHibernateAccount: (accountId: string) => void;
  onBatchHibernateAccounts?: (accountIds: string[]) => void;
  onAddAccount: () => void;
  onOpenNodePool: () => void;
  onRestartEngine: () => void;
}

const SPRITE_MAP: Record<CompanionSpriteKey, string> = {
  sleep: spriteSleep,
  idle: spriteIdle,
  blink: spriteBlink,
  wave: spriteWave,
  wave_r: spriteWaveR,
  walk1: spriteWalk1,
  walk2: spriteWalk2,
  jump: spriteJump,
  dangle: spriteDangle,
  pet: spritePet,
  working1: spriteWorking1,
  working2: spriteWorking2,
  done1: spriteDone1,
  done2: spriteDone2,
  error: spriteError,
};

const MOOD_PILL_STYLE: Record<
  CompanionMood,
  { bg: string; border: string; text: string; dot: string; label: string }
> = {
  error: {
    bg: 'rgba(255, 240, 244, 0.96)',
    border: 'rgba(244, 63, 94, 0.28)',
    text: '#B8204B',
    dot: '#E11D48',
    label: '异常',
  },
  done: {
    bg: 'rgba(255, 242, 248, 0.96)',
    border: 'rgba(236, 82, 120, 0.26)',
    text: '#BD2955',
    dot: '#EC5278',
    label: '已完工',
  },
  working: {
    bg: 'rgba(255, 249, 236, 0.96)',
    border: 'rgba(245, 158, 11, 0.28)',
    text: '#A55A09',
    dot: '#F59E0B',
    label: '创作中',
  },
  paused: {
    bg: 'rgba(244, 242, 255, 0.96)',
    border: 'rgba(110, 95, 242, 0.24)',
    text: '#5142CF',
    dot: '#6E5FF2',
    label: '已暂停',
  },
  idle: {
    bg: 'rgba(255, 255, 255, 0.96)',
    border: 'rgba(46, 201, 167, 0.28)',
    text: '#107862',
    dot: '#17B897',
    label: '待命中',
  },
  sleep: {
    bg: 'rgba(255, 255, 255, 0.95)',
    border: 'rgba(110, 95, 242, 0.18)',
    text: '#5F6584',
    dot: '#9BA0BC',
    label: '小憩中',
  },
};

const IDLE_WHISPERS = [
  '挥挥手~ 我在巡逻呢',
  '摸我头顶会开心哦~',
  '双击空白处丢星星给我！',
  '拎我起来甩一甩试试~',
];

const PET_WHISPERS = [
  '呼噜呼噜~ 好舒服呀',
  '嘿嘿，摸头充满灵感啦♥',
  '再多摸两下嘛~',
];

const SLEEP_WHISPERS = [
  '呼噜… 内存全省下来啦',
  '点任一通道我就醒过来~',
  '双击空白处用星星叫醒我',
];

interface BurstParticle {
  id: number;
  glyph: string;
  dx: number;
  dy: number;
  color: string;
}

interface DustPuff {
  id: number;
  x: number;
  y: number;
  size: number;
}

interface TreatStar {
  id: number;
  x: number;
  y: number;
}

/**
 * 全左侧栏自由漫游的 15 帧 3D 毛绒小猫陪伴层 + 2D 弹性物理引擎 + 随身快捷环：
 * - 真正眨眼（idle ⇄ blink 0px 像素对齐）、左右手招手（wave / wave_r）、拍电影打板（working1 ⇄ working2）、
 *   跃起欢呼（done1 ⇄ done2）、交替迈步（walk1 ⇄ walk2）、腾空跳跃（jump）、拎起晃腿（dangle）、摸头害羞（pet）
 * - 真实 2D 弹性物理：起跳前蓄力微蹲、加速/减速步态与脚印微尘、拎起钟摆摇晃、甩手重力下落与侧栏弹墙回弹
 * - 丰富趣味与实用交互：摸头蹭蹭、双击空白处投喂灵感星、双击小猫空翻撒娇、逗猫追鼠标、悬停快捷圆钮环、下载/切号实时呼应
 */
export const SidebarCompanion: React.FC<SidebarCompanionProps> = ({
  accounts,
  museTaskStates,
  activeAccountId,
  activeKey,
  nodeCount,
  engineRunning,
  activeDownloadingCount,
  collapsed,
  suppressRoaming = false,
  asideRef,
  scrollRef,
  dividerRef,
  itemRefs,
  onSelectAccount,
  onEditAccount,
  onHibernateAccount,
  onBatchHibernateAccounts,
  onAddAccount,
  onOpenNodePool,
  onRestartEngine,
}) => {
  const [scope, setScope] = useState<CompanionScope>('all');
  const [patrolIndex, setPatrolIndex] = useState(0);
  const [idleStep, setIdleStep] = useState(0);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [contextMenuOpen, setContextMenuOpen] = useState(false);
  const [tuckedAway, setTuckedAway] = useState(false);
  const [chaseCursorMode, setChaseCursorMode] = useState(false);

  // 动画帧驱动状态（轻量化：仅在关键帧变化时更新）
  const [physicsModeVisual, setPhysicsModeVisual] = useState<CompanionPhysicsState['mode']>('idle');
  const [walkFrameVisual, setWalkFrameVisual] = useState<0 | 1>(0);
  const [isBlinking, setIsBlinking] = useState(false);
  const [gesture, setGesture] = useState<CompanionGesture>(null);
  const [gestureTick, setGestureTick] = useState(0);
  const [workingTick, setWorkingTick] = useState(0);
  const [doneTick, setDoneTick] = useState(0);

  const [offscreenDir, setOffscreenDir] = useState<'visible' | 'above' | 'below'>('visible');
  const [bubbleAlign, setBubbleAlign] = useState<'left' | 'right' | 'center'>('right');
  const [bubbleBelow, setBubbleBelow] = useState(false);
  const [petHovered, setPetHovered] = useState(false);
  const [poked, setPoked] = useState(false);
  const [whisper, setWhisper] = useState<string | null>(null);
  const [particles, setParticles] = useState<BurstParticle[]>([]);
  const [dustPuffs, setDustPuffs] = useState<DustPuff[]>([]);
  const [activeTreat, setActiveTreat] = useState<TreatStar | null>(null);

  const footerRef = useRef<HTMLDivElement | null>(null);
  const drawerRootRef = useRef<HTMLDivElement | null>(null);
  const actorRef = useRef<HTMLDivElement | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const shadowRef = useRef<HTMLDivElement | null>(null);

  const whisperCountRef = useRef(0);
  const petCountRef = useRef(0);
  const whisperTimerRef = useRef<number | null>(null);
  const pokeTimerRef = useRef<number | null>(null);
  const gestureTimerRef = useRef<number | null>(null);
  const hoverLeaveTimerRef = useRef<number | null>(null);
  const clickDelayTimerRef = useRef<number | null>(null);
  const particleIdRef = useRef(0);
  const dustIdRef = useRef(0);
  const treatIdRef = useRef(0);

  const petHoveredRef = useRef(false);
  const drawerOpenRef = useRef(false);
  const contextMenuOpenRef = useRef(false);
  const chaseCursorRef = useRef(false);
  const activeTreatRef = useRef<TreatStar | null>(null);
  const reducedMotionRef = useRef(false);
  const prevActiveAccountRef = useRef<string | null>(activeAccountId);
  const prevDownloadingRef = useRef<number>(activeDownloadingCount);
  const cursorInAsideRef = useRef<{ x: number; y: number; active: boolean }>({
    x: 0,
    y: 0,
    active: false,
  });
  const petTrackerRef = useRef<PetStrokeTracker>({
    lastX: null,
    lastDir: 0,
    reversals: 0,
    travel: 0,
    windowStartMs: 0,
  });

  // 拖拽物理采样
  const dragMetaRef = useRef<{
    active: boolean;
    moved: boolean;
    startPtrX: number;
    startPtrY: number;
    startX: number;
    startY: number;
    samples: Array<{ x: number; y: number; t: number }>;
  }>({
    active: false,
    moved: false,
    startPtrX: 0,
    startPtrY: 0,
    startX: 0,
    startY: 0,
    samples: [],
  });

  const userParkedUntilRef = useRef(0);
  const dodgeUntilRef = useRef(0);
  const initializedRef = useRef(false);
  const lastFrameTsRef = useRef(0);
  const physRef = useRef<CompanionPhysicsState>(createInitialPhysicsState(146, 720));

  const spriteSize = collapsed ? 38 : 60;

  // 预解码全部 15 帧透明 WebP，保证眨眼 / 招手 / 迈步 / 打板 0ms 无闪烁切换
  useEffect(() => {
    const imgs: HTMLImageElement[] = [];
    for (const src of Object.values(SPRITE_MAP)) {
      const img = new Image();
      img.src = src;
      void img.decode?.().catch(() => {});
      imgs.push(img);
    }
    return () => {
      imgs.length = 0;
    };
  }, []);

  useEffect(() => {
    petHoveredRef.current = petHovered;
  }, [petHovered]);

  useEffect(() => {
    drawerOpenRef.current = drawerOpen;
  }, [drawerOpen]);

  useEffect(() => {
    contextMenuOpenRef.current = contextMenuOpen;
  }, [contextMenuOpen]);

  useEffect(() => {
    chaseCursorRef.current = chaseCursorMode;
  }, [chaseCursorMode]);

  useEffect(() => {
    activeTreatRef.current = activeTreat;
  }, [activeTreat]);

  useEffect(() => {
    reducedMotionRef.current =
      typeof window !== 'undefined' &&
      window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  }, []);

  const resolved = useMemo(
    () =>
      resolveCompanionState({
        accounts,
        museTaskStates,
        activeAccountId,
        engineRunning,
        activeDownloadingCount,
        scope,
        cycleIndex: patrolIndex,
      }),
    [
      accounts,
      museTaskStates,
      activeAccountId,
      engineRunning,
      activeDownloadingCount,
      scope,
      patrolIndex,
    ],
  );

  const escortedItem: CompanionAccountItem | null = useMemo(() => {
    if (resolved.engineDown) return null;
    if (resolved.effectiveScope === 'active') return resolved.primaryItem;
    if (resolved.urgentQueue.length > 0) {
      const idx =
        ((patrolIndex % resolved.urgentQueue.length) + resolved.urgentQueue.length) %
        resolved.urgentQueue.length;
      return resolved.urgentQueue[idx] ?? resolved.primaryItem;
    }
    return null;
  }, [resolved, patrolIndex]);

  const activeMood: CompanionMood = useMemo(() => {
    if (resolved.engineDown) return 'error';
    if (escortedItem) {
      if (escortedItem.kind === 'error') return 'error';
      if (escortedItem.kind === 'done') return 'done';
      if (escortedItem.kind === 'working') return 'working';
      if (escortedItem.kind === 'paused') return 'paused';
      return 'idle';
    }
    return resolved.mood;
  }, [resolved.engineDown, resolved.mood, escortedItem]);

  const activeMoodRef = useRef<CompanionMood>(activeMood);
  useEffect(() => {
    activeMoodRef.current = activeMood;
  }, [activeMood]);

  const showWhisper = useCallback((text: string, durationMs = 2600) => {
    setWhisper(text);
    if (whisperTimerRef.current !== null) window.clearTimeout(whisperTimerRef.current);
    whisperTimerRef.current = window.setTimeout(() => setWhisper(null), durationMs);
  }, []);

  const emitParticles = useCallback(
    (kind: 'spark' | 'heart' | 'celebrate' = 'spark') => {
      const palette =
        kind === 'heart'
          ? ['#EC5278', '#F472B6', '#FB7185']
          : kind === 'celebrate'
            ? ['#EC5278', '#8B7BFF', '#2EC9A7', '#F59E0B']
            : ['#8B7BFF', '#2EC9A7', '#F59E0B'];
      const glyphs =
        kind === 'heart'
          ? ['♥', '♥', '✦']
          : kind === 'celebrate'
            ? ['★', '✦', '♥', '✧']
            : ['✦', '✧', '♥'];
      const count = kind === 'celebrate' ? 4 : 3;
      const batch: BurstParticle[] = Array.from({ length: count }, (_, i) => ({
        id: ++particleIdRef.current,
        glyph: glyphs[i % glyphs.length]!,
        dx: (i - (count - 1) / 2) * 20 + (Math.random() * 10 - 5),
        dy: -(22 + Math.random() * 16),
        color: palette[i % palette.length]!,
      }));
      setParticles((prev) => [...prev.slice(-8), ...batch]);
      window.setTimeout(() => {
        const ids = new Set(batch.map((pt) => pt.id));
        setParticles((prev) => prev.filter((pt) => !ids.has(pt.id)));
      }, 780);
    },
    [],
  );

  const emitDust = useCallback((x: number, y: number, count = 1) => {
    const batch: DustPuff[] = Array.from({ length: count }, (_, i) => ({
      id: ++dustIdRef.current,
      x: x + (i - (count - 1) / 2) * 10 + (Math.random() * 6 - 3),
      y: y + (Math.random() * 4 - 2),
      size: count > 1 ? 6 + Math.random() * 4 : 5 + Math.random() * 3,
    }));
    setDustPuffs((prev) => [...prev.slice(-8), ...batch]);
    window.setTimeout(() => {
      const ids = new Set(batch.map((d) => d.id));
      setDustPuffs((prev) => prev.filter((d) => !ids.has(d.id)));
    }, 520);
  }, []);

  const triggerPokeBounce = useCallback(() => {
    setPoked(false);
    window.requestAnimationFrame(() => setPoked(true));
    if (pokeTimerRef.current !== null) window.clearTimeout(pokeTimerRef.current);
    pokeTimerRef.current = window.setTimeout(() => setPoked(false), 420);
  }, []);

  const playGesture = useCallback((nextGesture: Exclude<CompanionGesture, null>, durationMs: number) => {
    setGesture(nextGesture);
    setGestureTick(0);
    if (gestureTimerRef.current !== null) window.clearTimeout(gestureTimerRef.current);
    gestureTimerRef.current = window.setTimeout(() => {
      setGesture(null);
      gestureTimerRef.current = null;
    }, durationMs);
  }, []);

  const measureSidebarGeometry = useCallback((): {
    bounds: CompanionBounds;
    scrollBox: { top: number; bottom: number };
    dividerY: number | null;
    lastRowBottom: number | null;
    activeItemTop: number | null;
    shelfYs: number[];
    asideRect: DOMRect;
  } | null => {
    const aside = asideRef.current;
    if (!aside) return null;
    const asideRect = aside.getBoundingClientRect();
    const footerRect = footerRef.current?.getBoundingClientRect();
    const scrollRect = scrollRef.current?.getBoundingClientRect();
    const dividerRect = dividerRef.current?.getBoundingClientRect();

    const floorY = footerRect
      ? Math.max(120, Math.round(footerRect.top - asideRect.top - 2))
      : Math.max(120, Math.round(asideRect.height - 62));

    const bounds: CompanionBounds = {
      width: Math.round(asideRect.width),
      height: Math.round(asideRect.height),
      spriteSize,
      topSafe: collapsed ? 54 : 56,
      floorY,
    };

    const scrollBox = scrollRect
      ? {
          top: Math.round(scrollRect.top - asideRect.top),
          bottom: Math.round(scrollRect.bottom - asideRect.top),
        }
      : { top: 240, bottom: floorY };

    const dividerY = dividerRect ? Math.round(dividerRect.top - asideRect.top) : null;

    let lastRowBottom: number | null = null;
    if (accounts.length > 0) {
      const lastAcc = accounts[accounts.length - 1]!;
      const lastEl = itemRefs.current.get(`acc:${lastAcc.id}`);
      if (lastEl) {
        const lr = lastEl.getBoundingClientRect();
        lastRowBottom = Math.round(lr.bottom - asideRect.top);
      }
    }

    let activeItemTop: number | null = null;
    const activeEl = itemRefs.current.get(activeKey);
    if (activeEl) {
      const ar = activeEl.getBoundingClientRect();
      if (ar.bottom > asideRect.top + 48 && ar.top < asideRect.top + floorY - 20) {
        activeItemTop = Math.round(ar.top - asideRect.top);
      }
    }

    // 收集可供自由落体停靠的台阶高度（分割线、可见账号底边）
    const shelfYs: number[] = [];
    if (dividerY !== null) shelfYs.push(dividerY - spriteSize + 10);
    if (activeItemTop !== null) shelfYs.push(activeItemTop - Math.round(spriteSize * 0.72));

    return { bounds, scrollBox, dividerY, lastRowBottom, activeItemTop, shelfYs, asideRect };
  }, [asideRef, scrollRef, dividerRef, itemRefs, accounts, activeKey, spriteSize, collapsed]);

  const updateBubblePlacement = useCallback(
    (x: number, y: number) => {
      const asideWidth = asideRef.current?.getBoundingClientRect().width ?? (collapsed ? 82 : 216);
      setBubbleBelow(y < 104);
      if (collapsed) {
        setBubbleAlign('center');
      } else if (x < 56) {
        setBubbleAlign('left');
      } else if (x + spriteSize > asideWidth - 56) {
        setBubbleAlign('right');
      } else {
        setBubbleAlign('center');
      }
    },
    [asideRef, collapsed, spriteSize],
  );

  const commandMoveTo = useCallback(
    (nextX: number, nextY: number, snap = false) => {
      const geo = measureSidebarGeometry();
      if (!geo) return;
      const clamped = clampCompanionPosition({ x: nextX, y: nextY }, geo.bounds);
      if (snap || !initializedRef.current) {
        initializedRef.current = true;
        physRef.current = createInitialPhysicsState(clamped.x, clamped.y);
        setPhysicsModeVisual('idle');
        if (actorRef.current) {
          actorRef.current.style.transform = `translate3d(${clamped.x.toFixed(1)}px, ${clamped.y.toFixed(1)}px, 0)`;
          actorRef.current.dataset.companionX = String(Math.round(clamped.x));
          actorRef.current.dataset.companionY = String(Math.round(clamped.y));
        }
      } else {
        physRef.current = startWalkOrJumpToTarget(physRef.current, clamped.x, clamped.y, geo.bounds);
        setPhysicsModeVisual(physRef.current.mode);
      }
      updateBubblePlacement(clamped.x, clamped.y);
    },
    [measureSidebarGeometry, updateBubblePlacement],
  );

  // 投喂一颗发光灵感星：小猫欢呼并冲去接住吃掉
  const dropTreatAt = useCallback(
    (rawX: number, rawY: number) => {
      const geo = measureSidebarGeometry();
      if (!geo) return;
      const starX = Math.max(18, Math.min(geo.bounds.width - 18, Math.round(rawX)));
      const starY = Math.max(
        geo.bounds.topSafe + 20,
        Math.min(geo.bounds.floorY - 12, Math.round(rawY)),
      );
      const treat: TreatStar = { id: ++treatIdRef.current, x: starX, y: starY };
      setActiveTreat(treat);
      activeTreatRef.current = treat;
      setTuckedAway(false);
      userParkedUntilRef.current = Date.now() + 6500;
      showWhisper('哇！灵感星！我来啦~', 2200);
      commandMoveTo(starX - spriteSize / 2, starY - spriteSize + 8, false);
    },
    [measureSidebarGeometry, showWhisper, commandMoveTo, spriteSize],
  );

  const dropRandomTreat = useCallback(() => {
    const geo = measureSidebarGeometry();
    if (!geo) return;
    const rx = 34 + Math.random() * Math.max(30, geo.bounds.width - 68);
    const minY = geo.lastRowBottom
      ? Math.min(geo.bounds.floorY - 40, geo.lastRowBottom + 24)
      : geo.bounds.floorY - 90;
    const ry = Math.max(
      geo.bounds.topSafe + 34,
      minY + Math.random() * Math.max(12, geo.bounds.floorY - 22 - minY),
    );
    dropTreatAt(rx, ry);
  }, [measureSidebarGeometry, dropTreatAt]);

  // 自动同步巡逻目标 / 自由漫游点
  const syncTargetDestination = useCallback(
    (snap = false) => {
      if (tuckedAway) return;
      if (dragMetaRef.current.active || activeTreatRef.current || chaseCursorRef.current) return;
      const now = Date.now();
      if (!snap && (now < userParkedUntilRef.current || now < dodgeUntilRef.current)) return;

      const geo = measureSidebarGeometry();
      if (!geo) return;

      if (resolved.engineDown) {
        setOffscreenDir('visible');
        commandMoveTo(
          collapsed ? Math.round((geo.bounds.width - spriteSize) / 2) : 14,
          geo.bounds.floorY - spriteSize,
          snap,
        );
        return;
      }

      if (escortedItem) {
        const rowEl = itemRefs.current.get(`acc:${escortedItem.accountId}`);
        if (rowEl) {
          const r = rowEl.getBoundingClientRect();
          const anchor = computeRowAnchorPoint({
            bounds: geo.bounds,
            scrollBox: geo.scrollBox,
            rowRect: {
              top: Math.round(r.top - geo.asideRect.top),
              bottom: Math.round(r.bottom - geo.asideRect.top),
            },
            collapsed,
          });
          setOffscreenDir(anchor.offscreen);
          commandMoveTo(anchor.x, anchor.y, snap);
          return;
        }
      }

      setOffscreenDir('visible');
      const waypoint = pickIdleRoamingWaypoint({
        bounds: geo.bounds,
        scrollBox: geo.scrollBox,
        lastRowBottom: geo.lastRowBottom,
        dividerY: geo.dividerY,
        activeItemTop: geo.activeItemTop,
        collapsed,
        stepIndex: idleStep,
      });
      commandMoveTo(waypoint.x, waypoint.y, snap);
    },
    [
      tuckedAway,
      measureSidebarGeometry,
      resolved.engineDown,
      escortedItem,
      itemRefs,
      collapsed,
      spriteSize,
      idleStep,
      commandMoveTo,
    ],
  );

  const stopChaseMode = useCallback(
    (whisperText = '好哒，恢复正常巡逻~') => {
      chaseCursorRef.current = false;
      setChaseCursorMode(false);
      showWhisper(whisperText, 2200);
      window.requestAnimationFrame(() => syncTargetDestination(false));
    },
    [showWhisper, syncTargetDestination],
  );

  // 初始化与状态变化跟随
  useEffect(() => {
    if (tuckedAway) return;
    const raf = window.requestAnimationFrame(() => {
      syncTargetDestination(!initializedRef.current);
    });
    return () => window.cancelAnimationFrame(raf);
  }, [tuckedAway, syncTargetDestination]);

  // 切换账号时小猫招手呼应
  useEffect(() => {
    if (prevActiveAccountRef.current !== activeAccountId) {
      prevActiveAccountRef.current = activeAccountId;
      if (activeAccountId && !tuckedAway && activeMood === 'idle') {
        playGesture('wave', 1400);
      }
    }
  }, [activeAccountId, tuckedAway, activeMood, playGesture]);

  // 下载开始 / 下载完成实时互动反馈
  useEffect(() => {
    const prev = prevDownloadingRef.current;
    prevDownloadingRef.current = activeDownloadingCount;
    if (tuckedAway) return;
    if (activeDownloadingCount > prev && prev === 0) {
      showWhisper('高速下载中，我来护航~', 2400);
      emitParticles('spark');
    } else if (prev > 0 && activeDownloadingCount === 0) {
      playGesture('eat', 1600);
      emitParticles('celebrate');
      showWhisper('素材下载完成啦！★', 2800);
    }
  }, [activeDownloadingCount, tuckedAway, showWhisper, emitParticles, playGesture]);

  // 自然眨眼时钟（每 2.4–4.8s 眨眼一次，30% 概率俏皮双眨眼）
  useEffect(() => {
    if (tuckedAway || reducedMotionRef.current) return;
    let t1: number | null = null;
    let t2: number | null = null;
    let t3: number | null = null;
    let t4: number | null = null;
    let cancelled = false;

    const scheduleBlink = () => {
      const waitMs = 2400 + Math.random() * 2400;
      t1 = window.setTimeout(() => {
        if (cancelled) return;
        setIsBlinking(true);
        t2 = window.setTimeout(() => {
          if (cancelled) return;
          setIsBlinking(false);
          if (Math.random() < 0.32) {
            t3 = window.setTimeout(() => {
              if (cancelled) return;
              setIsBlinking(true);
              t4 = window.setTimeout(() => {
                if (cancelled) return;
                setIsBlinking(false);
                scheduleBlink();
              }, 125);
            }, 130);
          } else {
            scheduleBlink();
          }
        }, 145);
      }, waitMs);
    };

    scheduleBlink();
    return () => {
      cancelled = true;
      if (t1 !== null) window.clearTimeout(t1);
      if (t2 !== null) window.clearTimeout(t2);
      if (t3 !== null) window.clearTimeout(t3);
      if (t4 !== null) window.clearTimeout(t4);
    };
  }, [tuckedAway]);

  // 动作子帧节拍器：招手左右臂交替、创作打板开合、完工欢呼蹦跳
  useEffect(() => {
    if (tuckedAway || reducedMotionRef.current) return;
    if (!gesture) return;
    const stepMs = gesture === 'wave' ? 320 : 240;
    const id = window.setInterval(() => setGestureTick((t) => t + 1), stepMs);
    return () => window.clearInterval(id);
  }, [tuckedAway, gesture]);

  useEffect(() => {
    if (tuckedAway || reducedMotionRef.current || activeMood !== 'working') return;
    const id = window.setInterval(() => setWorkingTick((t) => t + 1), 760);
    return () => window.clearInterval(id);
  }, [tuckedAway, activeMood]);

  useEffect(() => {
    if (tuckedAway || reducedMotionRef.current || activeMood !== 'done') return;
    const id = window.setInterval(() => setDoneTick((t) => t + 1), 360);
    return () => window.clearInterval(id);
  }, [tuckedAway, activeMood]);

  // 空闲时偶尔自主招手打招呼，打破静止感
  useEffect(() => {
    if (tuckedAway || reducedMotionRef.current || activeMood !== 'idle') return;
    const id = window.setInterval(() => {
      if (
        physRef.current.mode === 'idle' &&
        !dragMetaRef.current.active &&
        !drawerOpenRef.current &&
        !activeTreatRef.current
      ) {
        playGesture('wave', 1350);
      }
    }, 7600);
    return () => window.clearInterval(id);
  }, [tuckedAway, activeMood, playGesture]);

  // 侧栏尺寸或折叠状态变化时重新校准位置
  useEffect(() => {
    if (tuckedAway) return;
    const aside = asideRef.current;
    if (!aside) return;
    const ro = new ResizeObserver(() => {
      const geo = measureSidebarGeometry();
      if (!geo) return;
      const p = physRef.current;
      const clamped = clampCompanionPosition({ x: p.x, y: p.y }, geo.bounds);
      p.x = clamped.x;
      p.y = clamped.y;
      syncTargetDestination(false);
    });
    ro.observe(aside);
    return () => ro.disconnect();
  }, [tuckedAway, asideRef, measureSidebarGeometry, syncTargetDestination]);

  // 列表滚动时实时跟紧护送账号
  useEffect(() => {
    if (tuckedAway) return;
    const scroller = scrollRef.current;
    if (!scroller) return;
    const onScroll = () => {
      if (escortedItem && !activeTreatRef.current && !chaseCursorRef.current) {
        syncTargetDestination(false);
      }
    };
    scroller.addEventListener('scroll', onScroll, { passive: true });
    return () => scroller.removeEventListener('scroll', onScroll);
  }, [tuckedAway, scrollRef, escortedItem, syncTargetDestination]);

  // 多号自动巡逻串门计时器
  useEffect(() => {
    if (tuckedAway || drawerOpen || resolved.engineDown || chaseCursorMode) return;
    if (resolved.effectiveScope === 'all' && resolved.urgentQueue.length > 1) {
      const id = window.setInterval(() => {
        if (
          !dragMetaRef.current.active &&
          !petHoveredRef.current &&
          !activeTreatRef.current &&
          Date.now() >= userParkedUntilRef.current
        ) {
          setPatrolIndex((i) => i + 1);
        }
      }, 5400);
      return () => window.clearInterval(id);
    }
    return undefined;
  }, [
    tuckedAway,
    drawerOpen,
    resolved.engineDown,
    resolved.effectiveScope,
    resolved.urgentQueue.length,
    chaseCursorMode,
  ]);

  // 空闲自由漫游换位计时器
  useEffect(() => {
    if (tuckedAway || drawerOpen || resolved.engineDown || escortedItem || chaseCursorMode) return;
    if (reducedMotionRef.current) return;
    const intervalMs = activeMood === 'sleep' ? 8800 : 4800;
    const id = window.setInterval(() => {
      if (
        !dragMetaRef.current.active &&
        !petHoveredRef.current &&
        !activeTreatRef.current &&
        Date.now() >= userParkedUntilRef.current
      ) {
        setIdleStep((s) => s + 1);
      }
    }, intervalMs);
    return () => window.clearInterval(id);
  }, [tuckedAway, drawerOpen, resolved.engineDown, escortedItem, activeMood, chaseCursorMode]);

  // 侧栏全局鼠标监听：1) 光标凝视追踪  2) 逗猫追鼠标  3) 悬停账号行时智能让路  4) 双击空白处投喂灵感星
  useEffect(() => {
    if (tuckedAway) return;
    const aside = asideRef.current;
    if (!aside) return;

    const onMouseMove = (e: MouseEvent) => {
      const asideRect = aside.getBoundingClientRect();
      const ptrX = e.clientX - asideRect.left;
      const ptrY = e.clientY - asideRect.top;
      cursorInAsideRef.current = { x: ptrX, y: ptrY, active: true };

      const p = physRef.current;
      if (dragMetaRef.current.active || drawerOpenRef.current || contextMenuOpenRef.current) return;

      // 逗猫追鼠标模式：小猫兴冲冲追着光标满侧栏跑；悬停到小猫、快捷动作环或底栏时立刻定住方便点击关闭
      if (chaseCursorRef.current && !activeTreatRef.current) {
        const target = e.target as HTMLElement | null;
        if (
          petHoveredRef.current ||
          (target && (actorRef.current?.contains(target) || drawerRootRef.current?.contains(target)))
        ) {
          return;
        }
        const cx = p.x + spriteSize * 0.5;
        const cy = p.y + spriteSize * 0.55;
        const dist = Math.hypot(ptrX - cx, ptrY - cy);
        if (dist > 56) {
          const offsetX = ptrX > cx ? -32 : 32;
          commandMoveTo(ptrX + offsetX - spriteSize / 2, ptrY - spriteSize * 0.6, false);
        }
        return;
      }

      // 平时鼠标移近小猫占着的账号行时，主动往旁挪步让开点击
      if (collapsed || petHoveredRef.current || activeTreatRef.current) return;
      if (Date.now() < dodgeUntilRef.current || Date.now() < userParkedUntilRef.current) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (actorRef.current?.contains(target) || drawerRootRef.current?.contains(target)) return;

      const overInteractiveRow = target.closest('.liquid-account-item, .liquid-nav-item');
      if (!overInteractiveRow) return;

      const petCenterX = p.x + spriteSize * 0.5;
      const petCenterY = p.y + spriteSize * 0.55;
      if (Math.abs(ptrY - petCenterY) < 26 && Math.abs(ptrX - petCenterX) < 52) {
        const geo = measureSidebarGeometry();
        if (!geo) return;
        const dodgeX =
          ptrX > geo.bounds.width * 0.5 ? 14 : geo.bounds.width - spriteSize - 8;
        const preferDown = petCenterY + 64 < geo.bounds.floorY;
        const dodgeY = preferDown ? p.y + 52 : Math.max(geo.bounds.topSafe, p.y - 54);
        dodgeUntilRef.current = Date.now() + 2200;
        commandMoveTo(dodgeX, dodgeY, false);
      }
    };

    const onMouseLeave = () => {
      cursorInAsideRef.current.active = false;
    };

    const onDoubleClick = (e: MouseEvent) => {
      if (collapsed) return;
      const target = e.target as HTMLElement | null;
      if (!target) return;
      // 仅在左侧栏空白区域（非按钮/非小猫/非抽屉/非顶部拖动条）双击才投放灵感星
      if (
        target.closest('button, input, [role="button"], [role="dialog"], [role="menu"], .app-drag')
      ) {
        return;
      }
      const asideRect = aside.getBoundingClientRect();
      dropTreatAt(e.clientX - asideRect.left, e.clientY - asideRect.top);
    };

    aside.addEventListener('mousemove', onMouseMove, { passive: true });
    aside.addEventListener('mouseleave', onMouseLeave, { passive: true });
    aside.addEventListener('dblclick', onDoubleClick);
    return () => {
      aside.removeEventListener('mousemove', onMouseMove);
      aside.removeEventListener('mouseleave', onMouseLeave);
      aside.removeEventListener('dblclick', onDoubleClick);
    };
  }, [tuckedAway, collapsed, asideRef, spriteSize, measureSidebarGeometry, commandMoveTo, dropTreatAt]);

  // 60fps 真实弹性物理循环（加速度/减速、起跳蓄力、重力弹墙、钟摆晃荡、光标凝视倾斜）
  useEffect(() => {
    if (tuckedAway) return;
    let rafId = 0;

    const tick = (ts: number) => {
      const dt = lastFrameTsRef.current > 0 ? Math.min(0.045, (ts - lastFrameTsRef.current) / 1000) : 0.016;
      lastFrameTsRef.current = ts;

      const geo = measureSidebarGeometry();
      if (geo) {
        const mood = activeMoodRef.current;
        const speedScale =
          activeTreatRef.current || chaseCursorRef.current
            ? 1.45
            : mood === 'error' || mood === 'done'
              ? 1.35
              : mood === 'working'
                ? 1.1
                : 0.85;

        const prevMode = physRef.current.mode;
        const prevWalk = physRef.current.walkFrame;
        const res = stepCompanionPhysics(
          physRef.current,
          { bounds: geo.bounds, shelfYs: geo.shelfYs, speedScale },
          dt,
        );
        physRef.current = res.next;

        if (res.next.mode !== prevMode) {
          setPhysicsModeVisual(res.next.mode);
        }
        if (res.next.walkFrame !== prevWalk) {
          setWalkFrameVisual(res.next.walkFrame);
        }

        for (const ev of res.events) {
          if (ev === 'footstep') {
            emitDust(res.next.x + spriteSize * 0.5, res.next.y + spriteSize - 4, 1);
          } else if (ev === 'wall_bounce') {
            emitDust(
              res.next.x < 16 ? 8 : geo.bounds.width - 8,
              res.next.y + spriteSize * 0.55,
              2,
            );
            triggerPokeBounce();
          } else if (ev === 'landed') {
            emitDust(res.next.x + spriteSize * 0.5, res.next.y + spriteSize - 3, 2);
            updateBubblePlacement(res.next.x, res.next.y);
          }
        }

        // 检查是否吃到了投放的灵感星
        const treat = activeTreatRef.current;
        if (treat) {
          const cx = res.next.x + spriteSize * 0.5;
          const cy = res.next.y + spriteSize * 0.6;
          if (Math.hypot(cx - treat.x, cy - treat.y) < 34 || res.events.includes('arrived')) {
            activeTreatRef.current = null;
            setActiveTreat(null);
            playGesture('eat', 1350);
            emitParticles('celebrate');
            triggerPokeBounce();
            showWhisper('啊呜~ 好好吃！灵感 +1 ★', 2400);
          }
        }

        // 计算生动次级形变（呼吸、迈步颠簸、起跳拉长、落地挤压、拎起钟摆、光标好奇微倾）
        const p = res.next;
        let scaleX = 1;
        let scaleY = 1;
        let bobY = 0;
        let tiltDeg = 0;
        let shadowScale = 1;
        let shadowOpacity = 0.24;

        if (p.mode === 'dragging') {
          tiltDeg = p.swingDeg;
          bobY = -4;
          shadowScale = 0.55;
          shadowOpacity = 0.1;
        } else if (p.mode === 'crouch_jump') {
          scaleX = 1.15;
          scaleY = 0.84;
          bobY = 3;
          shadowScale = 1.18;
        } else if (p.mode === 'airborne') {
          const stretch = Math.min(0.14, Math.abs(p.vy) / 2600);
          scaleX = 1 - stretch * 0.65;
          scaleY = 1 + stretch;
          tiltDeg = Math.max(-14, Math.min(14, p.vx * 0.032));
          const heightAboveFloor = Math.max(0, geo.bounds.floorY - spriteSize - p.y);
          shadowScale = Math.max(0.45, 1 - heightAboveFloor / 260);
          shadowOpacity = Math.max(0.08, 0.24 - heightAboveFloor / 520);
        } else if (p.mode === 'ground_move') {
          const hop = Math.abs(Math.sin(ts * 0.019));
          bobY = -hop * 4.5;
          tiltDeg = (p.vx >= 0 ? 1 : -1) * 4.5 + Math.sin(ts * 0.019) * 3.2;
          shadowScale = 1 - hop * 0.14;
        } else {
          // 静止待机时：光标凝视面向 + 极其柔和的呼吸起伏
          if (cursorInAsideRef.current.active && mood !== 'sleep' && mood !== 'paused') {
            const dx = cursorInAsideRef.current.x - (p.x + spriteSize * 0.5);
            const dy = cursorInAsideRef.current.y - (p.y + spriteSize * 0.45);
            if (Math.abs(dx) > 16) {
              p.facing = dx < 0 ? -1 : 1;
            }
            tiltDeg = Math.max(-5, Math.min(5, (dx / 140) * 4.5));
            bobY = Math.max(-1.8, Math.min(1.8, (dy / 260) * 1.6));
          }
        }

        if (p.squashTimer > 0 && p.mode !== 'crouch_jump') {
          const k = Math.sin((p.squashTimer / 0.28) * Math.PI);
          scaleX += k * p.squashStrength;
          scaleY -= k * p.squashStrength * 0.9;
          shadowScale += k * 0.14;
        }

        // 仅在走路（walk1/walk2 侧身图）时镜像水平翻转，正面动作保持自然围巾朝向
        const flipX = p.mode === 'ground_move' ? p.facing : 1;

        if (actorRef.current) {
          actorRef.current.style.transform = `translate3d(${p.x.toFixed(1)}px, ${p.y.toFixed(1)}px, 0)`;
          actorRef.current.dataset.companionX = String(Math.round(p.x));
          actorRef.current.dataset.companionY = String(Math.round(p.y));
        }
        if (bodyRef.current) {
          bodyRef.current.style.transform = `translate3d(0, ${bobY.toFixed(1)}px, 0) scaleX(${(flipX * scaleX).toFixed(3)}) scaleY(${scaleY.toFixed(3)}) rotate(${tiltDeg.toFixed(1)}deg)`;
        }
        if (shadowRef.current) {
          shadowRef.current.style.transform = `translateX(-50%) scaleX(${shadowScale.toFixed(3)})`;
          shadowRef.current.style.opacity = shadowOpacity.toFixed(2);
        }
      }

      rafId = window.requestAnimationFrame(tick);
    };

    rafId = window.requestAnimationFrame(tick);
    return () => window.cancelAnimationFrame(rafId);
  }, [
    tuckedAway,
    measureSidebarGeometry,
    spriteSize,
    emitDust,
    triggerPokeBounce,
    updateBubblePlacement,
    playGesture,
    emitParticles,
    showWhisper,
  ]);

  // 折叠侧栏或回窝休息时收起抽屉、菜单与追鼠标
  useEffect(() => {
    if (collapsed) {
      setDrawerOpen(false);
      setContextMenuOpen(false);
      chaseCursorRef.current = false;
      setChaseCursorMode(false);
    }
  }, [collapsed]);

  useEffect(() => {
    if (tuckedAway && chaseCursorMode) {
      chaseCursorRef.current = false;
      setChaseCursorMode(false);
    }
  }, [tuckedAway, chaseCursorMode]);

  // 追鼠标模式下按 Esc 随时立即退出，避免追着移动形象点不到开关
  useEffect(() => {
    if (!chaseCursorMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        stopChaseMode('已退出追鼠标模式~');
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [chaseCursorMode, stopChaseMode]);

  // 点击抽屉/菜单外部、切入右侧 WebContentsView（blur）或按 Esc 优雅关闭
  useEffect(() => {
    if (!drawerOpen && !contextMenuOpen) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (drawerOpen && drawerRootRef.current && !drawerRootRef.current.contains(target)) {
        setDrawerOpen(false);
      }
      if (contextMenuOpen && actorRef.current && !actorRef.current.contains(target)) {
        setContextMenuOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setDrawerOpen(false);
        setContextMenuOpen(false);
      }
    };
    const onBlur = () => {
      setDrawerOpen(false);
      setContextMenuOpen(false);
    };
    window.addEventListener('mousedown', onPointerDown);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('mousedown', onPointerDown);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [drawerOpen, contextMenuOpen]);

  useEffect(() => {
    return () => {
      if (whisperTimerRef.current !== null) window.clearTimeout(whisperTimerRef.current);
      if (pokeTimerRef.current !== null) window.clearTimeout(pokeTimerRef.current);
      if (gestureTimerRef.current !== null) window.clearTimeout(gestureTimerRef.current);
      if (hoverLeaveTimerRef.current !== null) window.clearTimeout(hoverLeaveTimerRef.current);
      if (clickDelayTimerRef.current !== null) window.clearTimeout(clickDelayTimerRef.current);
    };
  }, []);

  const handleOpenItem = useCallback(
    (item: CompanionAccountItem) => {
      const rowEl = itemRefs.current.get(`acc:${item.accountId}`);
      rowEl?.scrollIntoView({ behavior: 'smooth', block: 'nearest' });

      const acc = accounts.find((a) => a.id === item.accountId);
      if (item.kind === 'error' && item.needsNodeFix && acc) {
        onEditAccount(acc);
        setDrawerOpen(false);
        return;
      }
      onSelectAccount(item.accountId);
      setDrawerOpen(false);
    },
    [accounts, itemRefs, onEditAccount, onSelectAccount],
  );

  const handleMascotSingleClick = useCallback(() => {
    setContextMenuOpen(false);
    if (resolved.engineDown) {
      triggerPokeBounce();
      showWhisper('正在重启代理引擎...');
      onRestartEngine();
      return;
    }

    if (escortedItem) {
      let target = escortedItem;
      if (
        resolved.effectiveScope === 'all' &&
        target.accountId === activeAccountId &&
        resolved.urgentQueue.length > 1
      ) {
        const idx = resolved.urgentQueue.findIndex((q) => q.accountId === target.accountId);
        target = resolved.urgentQueue[(idx + 1) % resolved.urgentQueue.length]!;
      }
      triggerPokeBounce();
      emitParticles(activeMood === 'done' ? 'celebrate' : 'spark');
      setPatrolIndex((i) => i + 1);
      handleOpenItem(target);
      return;
    }

    if (activeMood === 'sleep') {
      if (accounts.length === 0) {
        triggerPokeBounce();
        showWhisper('先来建第一个隔离舱吧~');
        onAddAccount();
        return;
      }
      const line = SLEEP_WHISPERS[whisperCountRef.current++ % SLEEP_WHISPERS.length]!;
      triggerPokeBounce();
      emitParticles('spark');
      showWhisper(line);
      setIdleStep((s) => s + 1);
      return;
    }

    const line = IDLE_WHISPERS[whisperCountRef.current++ % IDLE_WHISPERS.length]!;
    triggerPokeBounce();
    playGesture('wave', 1400);
    emitParticles('spark');
    showWhisper(line);
  }, [
    resolved.engineDown,
    resolved.effectiveScope,
    resolved.urgentQueue,
    escortedItem,
    activeAccountId,
    activeMood,
    accounts.length,
    triggerPokeBounce,
    showWhisper,
    onRestartEngine,
    emitParticles,
    handleOpenItem,
    onAddAccount,
    playGesture,
  ]);

  const handleMascotDoubleClick = useCallback(
    (e: React.MouseEvent) => {
      e.stopPropagation();
      if (clickDelayTimerRef.current !== null) {
        window.clearTimeout(clickDelayTimerRef.current);
        clickDelayTimerRef.current = null;
      }
      playGesture('flip', 950);
      emitParticles('celebrate');
      showWhisper('嘿咻！原地空翻一周~ ★', 2200);
    },
    [playGesture, emitParticles, showWhisper],
  );

  // 悬停进入/离开防抖（给鼠标从猫本体滑向身旁 3 个快捷圆钮留出优雅过渡时间）
  const handleHoverEnter = () => {
    if (hoverLeaveTimerRef.current !== null) {
      window.clearTimeout(hoverLeaveTimerRef.current);
      hoverLeaveTimerRef.current = null;
    }
    petHoveredRef.current = true;
    setPetHovered(true);
    // 追鼠标模式中被光标指到时立刻乖乖停步，保证快捷关闭按钮稳定可点不逃跑
    if (
      chaseCursorRef.current &&
      (physRef.current.mode === 'ground_move' || physRef.current.mode === 'crouch_jump')
    ) {
      const p = physRef.current;
      p.mode = 'idle';
      p.vx = 0;
      p.vy = 0;
      p.crouchRemaining = 0;
      p.targetX = p.x;
      p.targetY = p.y;
      setPhysicsModeVisual('idle');
    }
  };

  const handleHoverLeave = () => {
    if (hoverLeaveTimerRef.current !== null) window.clearTimeout(hoverLeaveTimerRef.current);
    hoverLeaveTimerRef.current = window.setTimeout(() => {
      petHoveredRef.current = false;
      setPetHovered(false);
    }, 180);
  };

  // 拎起拖拽 + 摸头蹭蹭检测 + 松手真实重力抛掷
  const handlePetPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    setContextMenuOpen(false);
    const p = physRef.current;
    dragMetaRef.current = {
      active: true,
      moved: false,
      startPtrX: e.clientX,
      startPtrY: e.clientY,
      startX: p.x,
      startY: p.y,
      samples: [{ x: e.clientX, y: e.clientY, t: performance.now() }],
    };
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Synthetic pointer events may not hold an active pointer id
    }
  };

  const handlePetPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const dm = dragMetaRef.current;

    // 未按下鼠标时，检测「摸摸头」轻蹭交互（头顶上半区左右轻划 2 下触发害羞蹭蹭！）
    if (!dm.active) {
      if (collapsed || physRef.current.mode !== 'idle') return;
      const rect = e.currentTarget.getBoundingClientRect();
      const localX = e.clientX - rect.left;
      const localY = e.clientY - rect.top;
      if (localY >= 0 && localY <= rect.height * 0.62) {
        const res = updatePetStrokeTracker(petTrackerRef.current, localX, performance.now());
        petTrackerRef.current = res.next;
        if (res.triggered && gesture !== 'pet') {
          playGesture('pet', 2100);
          emitParticles('heart');
          triggerPokeBounce();
          const line = PET_WHISPERS[petCountRef.current++ % PET_WHISPERS.length]!;
          showWhisper(line, 2300);
        }
      }
      return;
    }

    const dx = e.clientX - dm.startPtrX;
    const dy = e.clientY - dm.startPtrY;
    if (!dm.moved && Math.hypot(dx, dy) > 5) {
      dm.moved = true;
      physRef.current.mode = 'dragging';
      physRef.current.vx = 0;
      physRef.current.vy = 0;
      setPhysicsModeVisual('dragging');
      showWhisper('哎呀！被拎起来啦~', 2200);
    }
    if (!dm.moved) return;

    const geo = measureSidebarGeometry();
    if (!geo) return;
    const now = performance.now();
    const prevSample = dm.samples[dm.samples.length - 1];
    dm.samples.push({ x: e.clientX, y: e.clientY, t: now });
    while (dm.samples.length > 6 && now - dm.samples[0]!.t > 90) {
      dm.samples.shift();
    }

    const clamped = clampCompanionPosition(
      { x: dm.startX + dx, y: dm.startY + dy },
      geo.bounds,
    );
    const instVx = prevSample ? e.clientX - prevSample.x : 0;
    physRef.current.swingVel += Math.max(-42, Math.min(42, instVx * 2.2));
    physRef.current.x = clamped.x;
    physRef.current.y = clamped.y;
    physRef.current.targetX = clamped.x;
    physRef.current.targetY = clamped.y;
  };

  const handlePetPointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    const dm = dragMetaRef.current;
    if (!dm.active) return;
    dm.active = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // Ignore already-released pointer capture
    }

    if (dm.moved) {
      // 从最近 80ms 采样估算甩手速度，让小猫真实重力下落 + 撞侧栏壁回弹！
      const first = dm.samples[0];
      const last = dm.samples[dm.samples.length - 1];
      let throwVx = 0;
      let throwVy = 0;
      if (first && last && last.t - first.t > 12) {
        const dtSec = (last.t - first.t) / 1000;
        throwVx = ((last.x - first.x) / dtSec) * 0.72;
        throwVy = ((last.y - first.y) / dtSec) * 0.58;
      }
      physRef.current = launchTossFromDrag(physRef.current, throwVx, throwVy);
      setPhysicsModeVisual('airborne');
      userParkedUntilRef.current = Date.now() + 7500;
      showWhisper(Math.hypot(throwVx, throwVy) > 260 ? '哇呀——起飞啦！' : '软乎乎落地~', 2200);
      return;
    }

    // 单击稍作 180ms 延迟以区分双击「原地空翻」
    if (clickDelayTimerRef.current !== null) window.clearTimeout(clickDelayTimerRef.current);
    clickDelayTimerRef.current = window.setTimeout(() => {
      clickDelayTimerRef.current = null;
      handleMascotSingleClick();
    }, 180);
  };

  const spriteKey = selectCompanionSpriteKey({
    mood: activeMood,
    physicsMode: physicsModeVisual,
    walkFrame: walkFrameVisual,
    isBlinking,
    gesture,
    gestureTick,
    workingTick,
    doneTick,
  });
  const currentSprite = SPRITE_MAP[spriteKey];
  const pillTone = MOOD_PILL_STYLE[activeMood];

  const offscreenArrow =
    offscreenDir === 'above' ? '↑ ' : offscreenDir === 'below' ? '↓ ' : '';

  const compactRowTag = escortedItem
    ? escortedItem.kind === 'done'
      ? '完工!'
      : escortedItem.kind === 'error'
        ? '需排查'
        : escortedItem.kind === 'working'
          ? '创作中'
          : '已暂停'
    : null;

  const fullBubbleText = whisper
    ? whisper
    : chaseCursorMode
      ? '追鼠标玩耍中~'
      : resolved.engineDown
        ? '代理引擎已停 · 点我重启'
        : escortedItem
          ? `${offscreenArrow}${escortedItem.name} ${
              escortedItem.kind === 'done'
                ? '完工啦!'
                : escortedItem.kind === 'error'
                  ? escortedItem.detail
                  : escortedItem.kind === 'working'
                    ? escortedItem.detail
                    : '已暂停'
            }`
          : null;

  const expandFullBubble =
    Boolean(whisper) ||
    chaseCursorMode ||
    resolved.engineDown ||
    offscreenDir !== 'visible' ||
    petHovered;
  const bubbleText = expandFullBubble ? fullBubbleText : compactRowTag;
  const showBubble = !collapsed && (Boolean(bubbleText) || petHovered);
  const effectiveBubbleText =
    bubbleText ||
    (activeMood === 'sleep' ? '摸摸头，或双击空白投喂~' : `${resolved.counts.online} 个通道待命中`);

  const hasDrawerItems =
    resolved.engineDown || resolved.urgentQueue.length > 0 || resolved.idleOnlineItems.length > 0;
  const urgentCount = resolved.urgentQueue.length;
  const urgentDotColor =
    resolved.engineDown || resolved.counts.error > 0
      ? '#E11D48'
      : resolved.counts.done > 0
        ? '#EC5278'
        : resolved.counts.working > 0
          ? '#F59E0B'
          : '#6E5FF2';

  const bubbleAlignClass =
    bubbleAlign === 'left'
      ? 'left-0'
      : bubbleAlign === 'right'
        ? 'right-0'
        : 'left-1/2 -translate-x-1/2';

  const showQuickRing =
    !collapsed && petHovered && physicsModeVisual === 'idle' && !contextMenuOpen;

  return (
    <>
      {/* 1. 全左侧栏自由漫游舞台（透明穿透绝不阻挡点击；左滑或批量关闭时自动退让避遮挡） */}
      {!tuckedAway && (
        <div
          aria-hidden={suppressRoaming ? 'true' : 'false'}
          className={`pointer-events-none absolute inset-0 z-30 overflow-visible transition-opacity duration-200 ${
            suppressRoaming ? 'opacity-0 [&_*]:!pointer-events-none' : 'opacity-100'
          }`}
        >
          {/* 走路小脚印 & 落地软尘 */}
          {dustPuffs.map((d) => (
            <span
              key={d.id}
              aria-hidden="true"
              className="companion-dust-puff pointer-events-none absolute rounded-full"
              style={{
                left: d.x,
                top: d.y,
                width: d.size,
                height: d.size,
              }}
            />
          ))}

          {/* 双击空白处或按钮投喂的「发光灵感星」 */}
          {activeTreat && (
            <div
              data-testid="companion-treat-star"
              aria-hidden="true"
              className="companion-treat-star pointer-events-none absolute z-30 flex items-center justify-center"
              style={{
                left: activeTreat.x - 12,
                top: activeTreat.y - 12,
                width: 24,
                height: 24,
              }}
            >
              <span className="text-[16px] leading-none drop-shadow-[0_0_8px_rgba(245,158,11,0.85)] text-[#F59E0B]">
                ★
              </span>
            </div>
          )}

          {/* 小猫运动实体 */}
          <div
            ref={actorRef}
            data-testid="roaming-companion"
            data-companion-mood={activeMood}
            data-companion-sprite={spriteKey}
            data-companion-mode={physicsModeVisual}
            data-companion-target={escortedItem?.accountId ?? ''}
            data-companion-chase={chaseCursorMode ? 'true' : 'false'}
            style={{ width: spriteSize, height: spriteSize }}
            onMouseEnter={handleHoverEnter}
            onMouseLeave={handleHoverLeave}
            className="pointer-events-none absolute left-0 top-0 select-none will-change-transform"
          >
            {/* 智能悬浮微气泡 + 悬停随身快捷动作环（垂直堆叠，绝不重叠，严格留在 216px 侧栏内） */}
            {(showBubble || showQuickRing) && (
              <div
                className={`app-no-drag pointer-events-auto absolute ${
                  bubbleBelow ? 'top-full pt-1 flex-col' : 'bottom-full pb-1 flex-col-reverse'
                } ${bubbleAlignClass} flex gap-1 z-40 ${
                  bubbleAlign === 'left'
                    ? 'items-start'
                    : bubbleAlign === 'right'
                      ? 'items-end'
                      : 'items-center'
                }`}
              >
                {showBubble && (
                  <div
                    className="companion-bubble-pop flex items-center gap-1 max-w-[186px] rounded-full px-2 py-[3px] shadow-[0_10px_24px_-8px_rgba(68,58,158,0.34)] backdrop-blur-xl whitespace-nowrap"
                    style={{
                      backgroundColor: pillTone.bg,
                      border: `1px solid ${pillTone.border}`,
                      color: pillTone.text,
                    }}
                  >
                    <button
                      type="button"
                      onClick={handleMascotSingleClick}
                      className="flex items-center gap-1 min-w-0 text-[10px] font-extrabold leading-tight truncate hover:opacity-80 transition"
                    >
                      <span
                        className={`w-[5px] h-[5px] rounded-full shrink-0 ${
                          activeMood === 'working' ? 'muse-work-dot' : ''
                        }`}
                        style={{ backgroundColor: pillTone.dot }}
                      />
                      <span className="truncate">{effectiveBubbleText}</span>
                    </button>

                    {expandFullBubble && urgentCount > 1 && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setDrawerOpen((v) => !v);
                        }}
                        title="展开全部多号战况"
                        className="shrink-0 pl-1 border-l border-current/20 text-[9.5px] font-extrabold opacity-85 hover:opacity-100 flex items-center gap-0.5 tabular-nums"
                      >
                        <span>+{urgentCount - 1}</span>
                        <ChevronUp className="w-2.5 h-2.5" />
                      </button>
                    )}
                  </div>
                )}

                {showQuickRing && (
                  <div
                    data-testid="companion-quick-ring"
                    className="companion-bubble-pop flex items-center gap-1 rounded-full bg-white/94 backdrop-blur-xl border border-white px-1.5 py-1 shadow-[0_12px_26px_-8px_rgba(68,58,158,0.34)]"
                  >
                    {escortedItem ? (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleOpenItem(escortedItem);
                        }}
                        title={
                          escortedItem.kind === 'error' && escortedItem.needsNodeFix
                            ? `排查 ${escortedItem.name} 节点`
                            : `立即查看 ${escortedItem.name}`
                        }
                        className="h-[22px] px-2 rounded-full bg-[#F3F2FE] hover:bg-[#6E5FF2] text-[#5142CF] hover:text-white text-[9.5px] font-extrabold inline-flex items-center gap-1 whitespace-nowrap transition"
                      >
                        {escortedItem.kind === 'error' && escortedItem.needsNodeFix ? (
                          <>
                            <Wrench className="w-2.5 h-2.5" /> 修节点
                          </>
                        ) : (
                          <>
                            <Eye className="w-2.5 h-2.5" /> 直达
                          </>
                        )}
                      </button>
                    ) : null}

                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        dropRandomTreat();
                      }}
                      title="给小猫丢一颗灵感星（也可以双击侧栏空白处投喂）"
                      className="w-[22px] h-[22px] rounded-full bg-[#FFF6E0] hover:bg-[#F59E0B] text-[#B86812] hover:text-white flex items-center justify-center transition"
                    >
                      <Sparkles className="w-3 h-3" />
                    </button>

                    <button
                      type="button"
                      data-testid="companion-chase-toggle"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (chaseCursorMode) {
                          stopChaseMode();
                        } else {
                          chaseCursorRef.current = true;
                          setChaseCursorMode(true);
                          showWhisper('来追你啦！底栏或 Esc 可停~', 2400);
                        }
                      }}
                      title={chaseCursorMode ? '关闭逗猫追鼠标' : '开启逗猫追鼠标模式'}
                      className={`w-[22px] h-[22px] rounded-full flex items-center justify-center transition ${
                        chaseCursorMode
                          ? 'bg-[#6E5FF2] text-white shadow-xs'
                          : 'bg-[#F3F2FE] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white'
                      }`}
                    >
                      <MousePointerClick className="w-3 h-3" />
                    </button>

                    {activeAccountId && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setScope((s) => (s === 'all' ? 'active' : 'all'));
                        }}
                        title={
                          scope === 'all'
                            ? '当前全站巡逻，点击改为只盯当前号'
                            : '当前只盯打开的号，点击恢复全站巡逻'
                        }
                        className="h-[22px] px-1.5 rounded-full bg-[#F3F2FE] hover:bg-[#6E5FF2] text-[#5142CF] hover:text-white text-[9px] font-extrabold transition"
                      >
                        {scope === 'all' ? '全' : '当'}
                      </button>
                    )}
                  </div>
                )}
              </div>
            )}

            {/* 右键轻量菜单 */}
            {contextMenuOpen && !collapsed && (
              <div
                role="menu"
                className={`companion-drawer-enter app-no-drag pointer-events-auto absolute ${
                  bubbleBelow ? 'top-full mt-2' : 'bottom-full mb-2'
                } ${bubbleAlignClass} w-[150px] rounded-[14px] bg-white/96 backdrop-blur-2xl border border-white shadow-[0_14px_32px_-10px_rgba(68,58,158,0.36)] p-1 space-y-0.5 z-50`}
              >
                <button
                  type="button"
                  onClick={() => {
                    setContextMenuOpen(false);
                    dropRandomTreat();
                  }}
                  className="w-full px-2 py-1.5 rounded-[10px] hover:bg-[#FFF6E0] text-left text-[10.5px] font-bold text-[#9A5609] flex items-center justify-between"
                >
                  <span>投喂一颗灵感星</span>
                  <span>★</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenuOpen(false);
                    if (chaseCursorMode) {
                      stopChaseMode();
                    } else {
                      chaseCursorRef.current = true;
                      setChaseCursorMode(true);
                      showWhisper('来追你啦！底栏或 Esc 可停~', 2400);
                    }
                  }}
                  className="w-full px-2 py-1.5 rounded-[10px] hover:bg-[#F3F2FE] text-left text-[10.5px] font-bold text-[#1A1B2E] flex items-center justify-between"
                >
                  <span>逗猫追鼠标</span>
                  <span className="text-[9.5px] font-extrabold text-[#6E5FF2]">
                    {chaseCursorMode ? '开' : '关'}
                  </span>
                </button>
                {activeAccountId && (
                  <button
                    type="button"
                    onClick={() => {
                      setScope((s) => (s === 'all' ? 'active' : 'all'));
                      setContextMenuOpen(false);
                    }}
                    className="w-full px-2 py-1.5 rounded-[10px] hover:bg-[#F3F2FE] text-left text-[10.5px] font-bold text-[#1A1B2E] flex items-center justify-between"
                  >
                    <span>{scope === 'all' ? '仅盯当前账号' : '切回全站巡逻'}</span>
                    <span className="text-[9.5px] text-[#6E5FF2] font-extrabold">
                      {scope === 'all' ? '全部' : '当前'}
                    </span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setContextMenuOpen(false);
                    setDrawerOpen(true);
                  }}
                  className="w-full px-2 py-1.5 rounded-[10px] hover:bg-[#F3F2FE] text-left text-[10.5px] font-bold text-[#1A1B2E] flex items-center justify-between"
                >
                  <span>多号实时战况</span>
                  <span className="text-[9.5px] text-[#6C7290] tabular-nums">
                    {resolved.counts.online}/{resolved.counts.total}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setContextMenuOpen(false);
                    setTuckedAway(true);
                  }}
                  className="w-full px-2 py-1.5 rounded-[10px] hover:bg-[#FFF0F4] text-left text-[10.5px] font-bold text-[#B8204B]"
                >
                  先让小猫回窝休息
                </button>
              </div>
            )}

            {/* 动态接触阴影 */}
            <div
              ref={shadowRef}
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 bottom-[1px] rounded-full"
              style={{
                width: Math.round(spriteSize * 0.62),
                height: 7,
                transform: 'translateX(-50%)',
                background:
                  'radial-gradient(ellipse at center, rgba(64, 52, 136, 0.42) 0%, transparent 72%)',
                opacity: 0.24,
              }}
            />

            {/* 可摸头 / 可双击空翻 / 可拎起甩抛的 15 帧透明 3D 毛绒小猫本体 */}
            <div
              role="button"
              tabIndex={0}
              aria-label="Muse 自由漫游陪伴小猫"
              onPointerDown={handlePetPointerDown}
              onPointerMove={handlePetPointerMove}
              onPointerUp={handlePetPointerUp}
              onPointerCancel={handlePetPointerUp}
              onDoubleClick={handleMascotDoubleClick}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
                if (physRef.current.mode === 'ground_move') {
                  const p = physRef.current;
                  p.mode = 'idle';
                  p.vx = 0;
                  p.vy = 0;
                  p.targetX = p.x;
                  p.targetY = p.y;
                  setPhysicsModeVisual('idle');
                }
                setContextMenuOpen((v) => !v);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                  e.preventDefault();
                  handleMascotSingleClick();
                }
              }}
              title={
                collapsed
                  ? `${resolved.headline} · ${resolved.subline}（点击直达，拖动可抛掷）`
                  : '摸头可蹭蹭 · 单击直达/招手 · 双击空翻 · 拎起可甩抛 · 右键菜单'
              }
              className={`app-no-drag pointer-events-auto relative w-full h-full ${
                physicsModeVisual === 'dragging' ? 'cursor-grabbing' : 'cursor-grab'
              } ${poked ? 'companion-poked-pop' : ''} ${
                gesture === 'flip' ? 'companion-flip-spin' : ''
              }`}
            >
              <div
                ref={bodyRef}
                className={`relative w-full h-full origin-bottom companion-plush-${
                  physicsModeVisual === 'ground_move'
                    ? 'walk'
                    : physicsModeVisual === 'airborne' || physicsModeVisual === 'dragging'
                      ? 'active'
                      : gesture === 'pet'
                        ? 'pet'
                        : activeMood
                }`}
              >
                <img
                  src={currentSprite}
                  alt=""
                  draggable={false}
                  className="w-full h-full object-contain pointer-events-none select-none companion-plush-shadow"
                />
              </div>

              {/* 实时态微特效 */}
              {physicsModeVisual === 'idle' && activeMood === 'working' && (
                <>
                  <span
                    aria-hidden="true"
                    className="companion-spark-a pointer-events-none absolute -top-1 left-0 text-[10px] text-[#F59E0B]"
                  >
                    ✦
                  </span>
                  <span
                    aria-hidden="true"
                    className="companion-spark-b pointer-events-none absolute top-1 -right-1 text-[9px] text-[#7C6BFF]"
                  >
                    ✧
                  </span>
                </>
              )}

              {physicsModeVisual === 'idle' && activeMood === 'done' && (
                <>
                  <span
                    aria-hidden="true"
                    className="companion-spark-a pointer-events-none absolute -top-1.5 -left-0.5 text-[10px] text-[#EC5278]"
                  >
                    ★
                  </span>
                  <span
                    aria-hidden="true"
                    className="companion-spark-b pointer-events-none absolute -top-1 -right-0.5 text-[10px] text-[#2EC9A7]"
                  >
                    ✦
                  </span>
                </>
              )}

              {physicsModeVisual === 'idle' && activeMood === 'error' && (
                <span
                  aria-hidden="true"
                  className="companion-alert-bob pointer-events-none absolute -top-1 -left-0.5 w-[16px] h-[16px] rounded-full bg-[#E11D48] text-white text-[10px] font-black flex items-center justify-center shadow-sm border border-white"
                >
                  !
                </span>
              )}

              {physicsModeVisual === 'idle' &&
                !gesture &&
                (activeMood === 'sleep' || activeMood === 'paused') && (
                  <span
                    aria-hidden="true"
                    className="companion-zzz pointer-events-none absolute -top-1 right-0 text-[10px] font-extrabold text-[#7E74E6]"
                  >
                    zZ
                  </span>
                )}

              {collapsed && urgentCount > 0 && (
                <span
                  aria-hidden="true"
                  className="pointer-events-none absolute -top-1 -right-1 min-w-[16px] h-[16px] px-1 rounded-full text-white text-[9px] font-extrabold flex items-center justify-center border-[1.5px] border-[#EFEBFD] tabular-nums shadow-sm"
                  style={{ backgroundColor: urgentDotColor }}
                >
                  {resolved.engineDown ? '!' : urgentCount}
                </span>
              )}

              {particles.map((pt) => (
                <span
                  key={pt.id}
                  aria-hidden="true"
                  className="companion-particle pointer-events-none absolute left-1/2 top-2 text-[11px] font-bold"
                  style={
                    {
                      color: pt.color,
                      '--pdx': `${pt.dx.toFixed(0)}px`,
                      '--pdy': `${pt.dy.toFixed(0)}px`,
                    } as React.CSSProperties
                  }
                >
                  {pt.glyph}
                </span>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* 2. 底部极简状态条（小猫自由落体与散步的地板）+ 上展多号战况抽屉 */}
      <div
        ref={(node) => {
          footerRef.current = node;
          drawerRootRef.current = node;
        }}
        className={`relative z-30 shrink-0 ${collapsed ? 'px-2 pb-3 pt-1' : 'px-3 pb-3 pt-1'}`}
      >
        {drawerOpen && !collapsed && (
          <div
            role="dialog"
            aria-label="多号实时战况"
            className="companion-drawer-enter app-no-drag absolute left-3 right-3 bottom-full mb-2 z-40 rounded-[20px] bg-white/95 backdrop-blur-2xl border-[1.5px] border-white shadow-[0_18px_40px_-14px_rgba(68,58,158,0.34)] overflow-hidden flex flex-col max-h-[300px]"
          >
            <div className="px-3 py-2 border-b border-[#6E5FF2]/[0.08] flex items-center justify-between gap-1.5 shrink-0">
              <span className="text-[11px] font-extrabold text-[#1A1B2E] flex items-center gap-1 whitespace-nowrap truncate">
                <Sparkles className="w-3 h-3 text-[#6E5FF2] shrink-0" />
                <span>
                  实时战况 ({resolved.counts.online}/{resolved.counts.total})
                </span>
              </span>
              <div className="flex items-center gap-1 shrink-0">
                {activeAccountId && (
                  <button
                    type="button"
                    onClick={() => setScope((s) => (s === 'all' ? 'active' : 'all'))}
                    className="px-1.5 py-[2px] rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white text-[9.5px] font-extrabold whitespace-nowrap shrink-0 transition"
                  >
                    {scope === 'all' ? '全部' : '当前'}
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setDrawerOpen(false)}
                  className="w-5 h-5 rounded-full hover:bg-[#F0EFFB] text-[#767B98] hover:text-[#1A1B2E] flex items-center justify-center shrink-0 transition"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>

            <div className="flex-1 min-h-0 overflow-y-auto p-2 space-y-2 no-scrollbar">
              {resolved.engineDown && (
                <div className="rounded-[13px] bg-[#FFE6EE] px-2.5 py-2 flex items-center justify-between gap-2">
                  <div className="min-w-0">
                    <div className="text-[11px] font-extrabold text-[#B8204B]">代理引擎已停止</div>
                    <div className="text-[9.5px] text-[#8F2848] truncate">已阻断直连防 IP 泄漏</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      onRestartEngine();
                      setDrawerOpen(false);
                    }}
                    className="px-2 py-1 rounded-full bg-[#E11D48] text-white text-[10px] font-extrabold flex items-center gap-1 shrink-0"
                  >
                    <RefreshCw className="w-2.5 h-2.5" /> 重启
                  </button>
                </div>
              )}

              {resolved.urgentQueue.length > 0 && (
                <div className="space-y-1">
                  {resolved.urgentQueue.map((item) => {
                    const rowTone =
                      item.kind === 'error'
                        ? 'bg-[#FFF0F4] hover:bg-[#FFE3EC] text-[#B8204B]'
                        : item.kind === 'done'
                          ? 'bg-[#FFF0F7] hover:bg-[#FFE2F0] text-[#B92A56]'
                          : item.kind === 'working'
                            ? 'bg-[#FFF8EB] hover:bg-[#FFEFD1] text-[#A65B08]'
                            : 'bg-[#F3F2FE] hover:bg-[#E8E5FD] text-[#4C3CC8]';
                    const dotColor =
                      item.kind === 'error'
                        ? '#E11D48'
                        : item.kind === 'done'
                          ? '#EC5278'
                          : item.kind === 'working'
                            ? '#F59E0B'
                            : '#6E5FF2';

                    return (
                      <button
                        key={item.accountId}
                        type="button"
                        onClick={() => handleOpenItem(item)}
                        className={`w-full px-2 py-1.5 rounded-[12px] text-left flex items-center justify-between gap-1.5 transition ${rowTone}`}
                      >
                        <span className="flex items-center gap-1.5 min-w-0 flex-1">
                          <span
                            className={`w-[18px] h-[18px] rounded-full text-white text-[9px] font-extrabold flex items-center justify-center shrink-0 tabular-nums ${
                              item.kind === 'working' ? 'muse-work-dot' : ''
                            }`}
                            style={{ backgroundColor: dotColor }}
                          >
                            {item.glyph}
                          </span>
                          <span className="min-w-0 flex-1 leading-tight">
                            <span className="block text-[11px] font-extrabold truncate">
                              {item.name}
                            </span>
                            <span className="block text-[9.5px] opacity-80 truncate">
                              {item.detail}
                            </span>
                          </span>
                        </span>

                        <span className="shrink-0">
                          {item.kind === 'error' && item.needsNodeFix ? (
                            <Wrench className="w-3 h-3" />
                          ) : item.kind === 'error' ? (
                            <AlertCircle className="w-3 h-3" />
                          ) : item.kind === 'done' ? (
                            <Check className="w-3 h-3 stroke-[2.8]" />
                          ) : item.kind === 'paused' ? (
                            <Pause className="w-3 h-3" />
                          ) : (
                            <span className="text-[9.5px] font-extrabold opacity-80">查看</span>
                          )}
                        </span>
                      </button>
                    );
                  })}
                </div>
              )}

              {resolved.idleOnlineItems.length > 0 && (() => {
                const idleBatchTargets = selectBatchCloseTargets(
                  accounts,
                  museTaskStates,
                  activeAccountId,
                  'idle_only',
                );
                return (
                  <div className="space-y-1">
                    <div className="px-1 flex items-center justify-between gap-1">
                      <span className="text-[9.5px] font-bold text-[#8A8FA9]">
                        其余在线 ({resolved.idleOnlineItems.length})
                      </span>
                      {onBatchHibernateAccounts && idleBatchTargets.length > 0 && (
                        <button
                          type="button"
                          onClick={() => {
                            onBatchHibernateAccounts(idleBatchTargets);
                            setDrawerOpen(false);
                          }}
                          title={`一键关闭 ${idleBatchTargets.length} 个闲置在线账号（跳过当前与生成中）`}
                          className="px-1.5 py-[1px] rounded-full bg-[#FFF0F4] hover:bg-[#E11D48] text-[#C92A4C] hover:text-white text-[9px] font-extrabold transition"
                        >
                          关闲置 ({idleBatchTargets.length})
                        </button>
                      )}
                    </div>
                    {resolved.idleOnlineItems.map((item) => (
                      <div
                        key={item.accountId}
                        className="group px-2 py-1 rounded-[11px] hover:bg-[#F4F3FC] flex items-center justify-between gap-1.5 transition"
                      >
                        <button
                          type="button"
                          onClick={() => handleOpenItem(item)}
                          className="flex items-center gap-1.5 min-w-0 flex-1 text-left"
                        >
                          <span className="w-[6px] h-[6px] rounded-full bg-[#17B897] shrink-0" />
                          <span className="text-[11px] font-bold text-[#1A1B2E] truncate">
                            {item.name}
                          </span>
                          <span className="text-[9.5px] text-[#767B98] truncate">{item.detail}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => onHibernateAccount(item.accountId)}
                          title={`休眠 ${item.name} 释放内存`}
                          className="opacity-0 group-hover:opacity-100 w-5 h-5 rounded-full hover:bg-[#FFE6EE] text-[#8A8FA9] hover:text-[#D1345B] flex items-center justify-center shrink-0 transition"
                        >
                          <Power className="w-2.5 h-2.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                );
              })()}

              {!hasDrawerItems && (
                <div className="py-4 text-center text-[11px] text-[#767B98]">
                  当前所有隔离通道都在休眠省电中
                </div>
              )}
            </div>
          </div>
        )}

        {collapsed ? (
          <div className="flex flex-col items-center gap-1.5">
            <button
              type="button"
              onClick={() => setTuckedAway((v) => !v)}
              title={tuckedAway ? '唤醒自由漫游小猫' : '让小猫先回窝休息'}
              className={`app-no-drag w-[46px] h-[24px] rounded-[9px] border flex items-center justify-center transition shadow-2xs ${
                tuckedAway
                  ? 'bg-white/60 border-white/80 text-[#8A8FA9] hover:text-[#594AE0]'
                  : 'bg-[#EFEBFD] border-white text-[#594AE0]'
              }`}
            >
              <Cat className="w-3.5 h-3.5" />
            </button>

            <button
              type="button"
              onClick={onAddAccount}
              title="新增隔离账号"
              className="app-no-drag w-[46px] h-[26px] rounded-[10px] bg-white/82 hover:bg-[#6E5FF2] border border-white text-[#594AE0] hover:text-white flex items-center justify-center transition shadow-2xs"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2.4]" />
            </button>

            <div
              className="w-[46px] py-[3px] rounded-[9px] bg-white/75 border border-white text-center text-[9.5px] font-bold tabular-nums flex items-center justify-center gap-1 shadow-2xs"
              title={`当前 ${resolved.counts.online} 个在线运行 / 共 ${resolved.counts.total} 个独立隔离账号`}
            >
              <span
                className="w-[5px] h-[5px] rounded-full shrink-0"
                style={{
                  backgroundColor: resolved.counts.online > 0 ? '#17B897' : '#9CA1BC',
                  boxShadow: resolved.counts.online > 0 ? '0 0 6px rgba(23,184,151,0.65)' : 'none',
                }}
              />
              <span className={resolved.counts.online > 0 ? 'text-[#1A1B2E]' : 'text-[#767B98]'}>
                {resolved.counts.online}/{resolved.counts.total}
              </span>
            </div>
          </div>
        ) : (
          <div className="app-no-drag rounded-[18px] bg-white/78 backdrop-blur-xl border border-white/95 px-2.5 py-2 space-y-1.5 shadow-[0_12px_26px_-14px_rgba(84,72,184,0.22)]">
            {chaseCursorMode && !tuckedAway && (
              <button
                type="button"
                data-testid="companion-stop-chase-btn"
                onClick={() => stopChaseMode()}
                title="点击或按 Esc 停止逗猫追鼠标"
                className="w-full h-[22px] px-2 rounded-full bg-[#6E5FF2] hover:bg-[#594AE0] text-white text-[10px] font-extrabold flex items-center justify-between gap-1 shadow-[0_6px_14px_-6px_rgba(98,84,235,0.65)] transition"
              >
                <span className="inline-flex items-center gap-1 truncate">
                  <MousePointerClick className="w-2.5 h-2.5 shrink-0" />
                  <span className="truncate">追鼠标玩耍中</span>
                </span>
                <span className="inline-flex items-center gap-0.5 text-white/90 shrink-0">
                  <span>停止</span>
                  <X className="w-2.5 h-2.5 stroke-[2.6]" />
                </span>
              </button>
            )}
            <div className="flex items-center justify-between gap-1.5">
              <button
                type="button"
                onClick={engineRunning ? onOpenNodePool : onRestartEngine}
                className="text-[10.5px] font-bold flex items-center gap-1 text-[#5D627E] hover:text-[#1A1B2E] transition tabular-nums shrink-0"
                title={engineRunning ? '前往节点池查看节点状态' : '点击重启内置代理引擎'}
              >
                <span
                  className={`w-[6px] h-[6px] rounded-full shrink-0 ${
                    engineRunning ? 'bg-[#17B897]' : 'bg-[#EC5278]'
                  }`}
                />
                <span>{engineRunning ? `节点 ${nodeCount}` : '点击重启'}</span>
              </button>

              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                title="展开多号实时战况抽屉"
                className="h-[20px] px-1.5 rounded-full bg-[#F2F0FE] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white text-[9.5px] font-extrabold inline-flex items-center gap-1 tabular-nums transition"
              >
                {urgentCount > 0 && (
                  <span
                    className="w-[5px] h-[5px] rounded-full shrink-0"
                    style={{ backgroundColor: urgentDotColor }}
                  />
                )}
                <span>{urgentCount > 0 ? `战况 ${urgentCount}` : '战况'}</span>
                {drawerOpen ? (
                  <ChevronDown className="w-2.5 h-2.5" />
                ) : (
                  <ChevronUp className="w-2.5 h-2.5" />
                )}
              </button>
            </div>

            <div className="flex items-center justify-between gap-1.5 pt-0.5 border-t border-[#6E5FF2]/[0.07]">
              <button
                type="button"
                onClick={() => setDrawerOpen((v) => !v)}
                className="text-[11px] font-extrabold text-[#1A1B2E] hover:text-[#594AE0] tabular-nums truncate transition"
              >
                {resolved.counts.online}/{resolved.counts.total} 在线
              </button>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  onClick={() => setTuckedAway((v) => !v)}
                  title={tuckedAway ? '唤醒自由漫游小猫' : '让小猫先回窝休息'}
                  className={`w-[24px] h-[24px] rounded-full flex items-center justify-center transition ${
                    tuckedAway
                      ? 'bg-[#F3F3FA] text-[#8E93AD] hover:text-[#594AE0]'
                      : 'bg-[#EFEBFD] text-[#594AE0] hover:bg-[#6E5FF2] hover:text-white'
                  }`}
                >
                  <Cat className="w-3 h-3" />
                </button>

                <button
                  type="button"
                  onClick={onAddAccount}
                  className="btn-ink-pill h-[24px] px-2.5 rounded-full text-[10.5px] font-extrabold flex items-center gap-0.5"
                >
                  <Plus className="w-2.5 h-2.5 stroke-[2.8]" />
                  <span>新建</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </>
  );
};
