import React, { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  CheckSquare,
  Clapperboard,
  Images,
  LayoutGrid,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Plus,
  Power,
  Server,
  SlidersHorizontal,
  Users,
  X,
} from 'lucide-react';
import type {
  AccountMuseTaskState,
  AccountRecord,
  ManualProxyRecord,
} from '../../../shared/types';
import { formatAccountNodeLabel } from '../../../shared/nodeDisplay';
import { getAccountShortGlyph } from '../utils/pastelPalette';
import {
  clampSwipeOffset,
  resolveSwipeRelease,
  selectBatchCloseTargets,
  SWIPE_COMMIT_THRESHOLD,
  SWIPE_REVEAL_WIDTH,
} from '../utils/sidebarSwipe';
import { resolveStudioArtwork, type StudioArtworkSpec } from '../utils/studioArtworks';
import { MuseMascot } from './MuseMascot';
import { SidebarCompanion } from './SidebarCompanion';

export type NavMode = 'workbench' | 'library' | 'projects' | 'account-pool' | 'nodes' | 'settings';

interface SidebarProps {
  navMode: NavMode;
  onChangeNavMode: (mode: NavMode) => void;
  onGoHome: () => void;
  accounts: AccountRecord[];
  manualProxies?: ManualProxyRecord[];
  museTaskStates?: Record<string, AccountMuseTaskState>;
  activeAccountId: string | null;
  focusedAccountId?: string | null;
  nodeCount: number;
  poolEnabledCount?: number;
  assetCount: number;
  pendingTasks: number;
  engineRunning: boolean;
  activeDownloadingCount?: number;
  collapsed: boolean;
  onToggleCollapsed: () => void;
  onSelectAccount: (accountId: string) => void;
  onEditAccount?: (account: AccountRecord) => void;
  onHibernateAccount?: (accountId: string) => void;
  onBatchHibernateAccounts?: (accountIds: string[]) => void;
  onAddAccount: () => void;
  onRestartEngine: () => void;
}

interface SidebarLensTokenProps {
  glyph: string;
  artwork: StudioArtworkSpec;
  isActive: boolean;
  isFocused: boolean;
  isOnline: boolean;
  isPoppedOut: boolean;
  isWorking: boolean;
  hasUnreadComplete: boolean;
  unreadCount: number;
  collapsed: boolean;
}

/**
 * 32×32 珠光镀膜光圈镜头徽章（空气琉璃版）：
 * - 默认呈通透珠白陶瓷镜筒 + 彩色光学镀膜弧；在线/激活时切换为深靛蓝宝石镀膜核心，视觉辨识极高
 * - 悬停/聚焦时外圈光圈环阻尼旋动；Muse 后台生成时暖琥珀光学弧持续平滑公转
 */
const SidebarLensToken: React.FC<SidebarLensTokenProps> = ({
  glyph,
  artwork,
  isActive,
  isFocused,
  isOnline,
  isPoppedOut,
  isWorking,
  hasUnreadComplete,
  unreadCount,
  collapsed,
}) => {
  const uid = useId().replace(/:/g, '');
  const gradId = `sl-grad-${uid}`;
  const coreGradId = `sl-core-${uid}`;

  const jewelDark = isActive || isOnline || isFocused || isWorking || hasUnreadComplete;
  const arcStart = isWorking
    ? '#F59E0B'
    : hasUnreadComplete
      ? '#EC5278'
      : artwork.orbitPrimary;
  const arcEnd = isWorking
    ? '#FBBF24'
    : hasUnreadComplete
      ? '#F472B6'
      : artwork.orbitSecondary;

  return (
    <span
      className={`sidebar-lens-token relative w-[32px] h-[32px] shrink-0 flex items-center justify-center ${
        isActive ? 'is-active-lens' : ''
      }`}
    >
      <svg
        viewBox="0 0 36 36"
        className="w-full h-full block overflow-visible"
        fill="none"
        aria-hidden="true"
      >
        <defs>
          <linearGradient id={gradId} x1="4" y1="4" x2="32" y2="32" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stopColor={arcStart} />
            <stop offset="52%" stopColor="#FFFFFF" stopOpacity={jewelDark ? '0.92' : '0.96'} />
            <stop offset="100%" stopColor={arcEnd} />
          </linearGradient>
          <radialGradient id={coreGradId} cx="32%" cy="28%" r="72%">
            <stop offset="0%" stopColor={jewelDark ? '#323456' : '#FFFFFF'} />
            <stop offset="100%" stopColor={jewelDark ? '#1A1B2E' : '#EFF1FA'} />
          </radialGradient>
        </defs>

        <circle
          cx="18"
          cy="18"
          r="16.5"
          fill={jewelDark ? 'rgba(255,255,255,0.92)' : 'rgba(255,255,255,0.72)'}
          stroke={isActive ? 'rgba(110,95,242,0.28)' : 'rgba(110,95,242,0.16)'}
          strokeWidth="0.95"
        />

        <g className={isWorking ? 'sidebar-lens-working-arc' : 'sidebar-lens-ring'}>
          <circle
            cx="18"
            cy="18"
            r="14.2"
            stroke={`url(#${gradId})`}
            strokeWidth={isActive || isWorking || hasUnreadComplete ? '2.15' : isOnline ? '1.85' : '1.45'}
            strokeLinecap="round"
            strokeDasharray={isWorking ? '38 52' : isActive || isOnline ? '58 32' : '42 48'}
            strokeDashoffset="6"
            opacity={jewelDark ? 1 : 0.85}
          />
          <line x1="18" y1="1.6" x2="18" y2="3.2" stroke={arcStart} strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.9" />
          <line x1="34.4" y1="18" x2="32.8" y2="18" stroke={arcEnd} strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.78" />
          <line x1="18" y1="34.4" x2="18" y2="32.8" stroke={arcStart} strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.64" />
          <line x1="1.6" y1="18" x2="3.2" y2="18" stroke={arcEnd} strokeWidth="1.15" strokeLinecap="round" strokeOpacity="0.78" />
        </g>

        <circle
          cx="18"
          cy="18"
          r="11.1"
          fill={`url(#${coreGradId})`}
          stroke={jewelDark ? 'rgba(255,255,255,0.24)' : 'rgba(110,95,242,0.12)'}
          strokeWidth="0.85"
        />

        <circle
          cx="18"
          cy="18"
          r="9.6"
          stroke={arcStart}
          strokeWidth="0.7"
          strokeOpacity={jewelDark ? '0.48' : '0.26'}
        />

        <ellipse
          cx="13.2"
          cy="12.2"
          rx="2.6"
          ry="1.15"
          transform="rotate(-32 13.2 12.2)"
          fill="#FFFFFF"
          fillOpacity={jewelDark ? '0.32' : '0.72'}
        />
      </svg>

      <span
        className={`pointer-events-none absolute inset-0 flex items-center justify-center text-[10.5px] font-extrabold tabular-nums tracking-[-0.03em] leading-none ${
          jewelDark ? 'text-white' : 'text-[#2F3352]'
        }`}
      >
        {glyph}
      </span>

      {collapsed && hasUnreadComplete && (
        <span
          aria-label={`已完成 ${unreadCount} 个任务`}
          className="pointer-events-none absolute -top-[3px] -right-[3px] z-20 min-w-[16px] h-[16px] px-[2px] rounded-full text-white text-[8.5px] font-extrabold leading-none flex items-center justify-center border-[1.6px] border-[#F6F7FC] tabular-nums"
          style={{
            background: 'linear-gradient(135deg, #FB7185 0%, #E11D48 100%)',
            boxShadow: '0 2px 8px rgba(244, 63, 94, 0.55)',
          }}
        >
          {unreadCount === 1 ? (
            <Check className="w-[8.5px] h-[8.5px] stroke-[3.2]" />
          ) : unreadCount > 9 ? (
            '9+'
          ) : (
            unreadCount
          )}
        </span>
      )}

      {collapsed && !hasUnreadComplete && (isWorking || isOnline) && (
        <span
          aria-hidden="true"
          className={`pointer-events-none absolute -bottom-[1px] -right-[1px] w-[8.5px] h-[8.5px] rounded-full border-[1.6px] border-[#F6F7FC] ${
            isWorking ? 'muse-work-dot' : ''
          }`}
          style={{
            backgroundColor: isWorking
              ? '#F59E0B'
              : isPoppedOut
                ? '#38BDF8'
                : '#10B981',
            boxShadow: isWorking
              ? undefined
              : isPoppedOut
                ? '0 0 6px rgba(56,189,248,0.65)'
                : '0 0 6px rgba(16,185,129,0.65)',
          }}
        />
      )}
    </span>
  );
};

/**
 * 左侧全高「空气琉璃」液态导航栏（展开 216px / 折叠 82px）：
 * - 淡紫薄荷柔和光感基底 + 单一连续 GPU 液态雾白桥接滑块（含上下 14px 反圆角无缝融合主舞台）
 * - 账号列表滚动时实时 120fps 锁位跟随并精准裁切；折叠态提供醒目展开胶囊（并支持 ⌘\ 快捷键）
 */
export const Sidebar: React.FC<SidebarProps> = ({
  navMode,
  onChangeNavMode,
  onGoHome,
  accounts,
  manualProxies,
  museTaskStates,
  activeAccountId,
  focusedAccountId,
  nodeCount,
  poolEnabledCount,
  assetCount,
  pendingTasks,
  engineRunning,
  activeDownloadingCount = 0,
  collapsed,
  onToggleCollapsed,
  onSelectAccount,
  onEditAccount,
  onHibernateAccount,
  onBatchHibernateAccounts,
  onAddAccount,
  onRestartEngine,
}) => {
  const asideRef = useRef<HTMLElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const dividerRef = useRef<HTMLDivElement | null>(null);
  const bridgeLayerRef = useRef<HTMLDivElement | null>(null);
  const bridgeRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<Map<string, HTMLElement>>(new Map());
  const hasInitializedRef = useRef(false);
  const prevZoneRef = useRef<'nav' | 'acc' | null>(null);
  const clipTimerRef = useRef<number | null>(null);
  const scrollIdleTimerRef = useRef<number | null>(null);
  const switchingUntilRef = useRef(0);
  const syncBridgeRef = useRef<(mode: 'snap' | 'animate' | 'scroll') => void>(() => {});

  // 单行左滑快捷关闭 + 零噪音批量关闭状态
  const [revealedAccountId, setRevealedAccountId] = useState<string | null>(null);
  const [activeSwipe, setActiveSwipe] = useState<{ accountId: string; offsetX: number } | null>(
    null,
  );
  const [batchMenuOpen, setBatchMenuOpen] = useState(false);
  const [batchSelectMode, setBatchSelectMode] = useState(false);
  const [selectedBatchIds, setSelectedBatchIds] = useState<string[]>([]);

  const batchMenuContainerRef = useRef<HTMLDivElement | null>(null);
  const suppressClickUntilRef = useRef(0);
  const swipeCooldownRef = useRef<Map<string, number>>(new Map());
  const pointerSwipeRef = useRef<{
    accountId: string;
    pointerId: number;
    startX: number;
    startY: number;
    baseOffset: number;
    lastX: number;
    lastTime: number;
    velocityX: number;
    currentOffset: number;
    axis: 'x' | 'y' | null;
  } | null>(null);
  const wheelSwipeRef = useRef<{
    accountId: string;
    offsetX: number;
    velocityX: number;
    lastTime: number;
    timer: number | null;
  } | null>(null);

  const onlineAccountIds = useMemo(
    () => accounts.filter((acc) => acc.runtimeState !== 'hibernated').map((acc) => acc.id),
    [accounts],
  );
  const onlineSet = useMemo(() => new Set(onlineAccountIds), [onlineAccountIds]);
  const onlineCount = onlineAccountIds.length;
  const activeIsOnline = activeAccountId !== null && onlineSet.has(activeAccountId);

  const idleTargets = useMemo(
    () => selectBatchCloseTargets(accounts, museTaskStates, activeAccountId, 'idle_only'),
    [accounts, museTaskStates, activeAccountId],
  );
  const exceptActiveTargets = useMemo(
    () => selectBatchCloseTargets(accounts, museTaskStates, activeAccountId, 'except_active'),
    [accounts, museTaskStates, activeAccountId],
  );
  const allOnlineTargets = useMemo(
    () => selectBatchCloseTargets(accounts, museTaskStates, activeAccountId, 'all_online'),
    [accounts, museTaskStates, activeAccountId],
  );
  const secondaryBatchTargets = activeIsOnline ? exceptActiveTargets : allOnlineTargets;

  const activeKey =
    navMode === 'workbench' && activeAccountId !== null
      ? `acc:${activeAccountId}`
      : `nav:${navMode}`;
  const activeZone: 'nav' | 'acc' = activeKey.startsWith('acc:') ? 'acc' : 'nav';

  const registerItemRef = useCallback(
    (key: string) => (el: HTMLElement | null) => {
      if (el) itemRefs.current.set(key, el);
      else itemRefs.current.delete(key);
    },
    [],
  );

  const applyClipForZone = useCallback((zone: 'nav' | 'acc') => {
    const layer = bridgeLayerRef.current;
    const aside = asideRef.current;
    const scrollEl = scrollRef.current;
    if (!layer || !aside) return;

    if (zone === 'nav' || !scrollEl) {
      layer.style.clipPath = 'none';
      return;
    }

    const asideRect = aside.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const topClip = Math.max(0, scrollRect.top - asideRect.top);
    const bottomClip = Math.max(0, asideRect.bottom - scrollRect.bottom);
    layer.style.clipPath = `inset(${topClip.toFixed(1)}px -4px ${bottomClip.toFixed(1)}px 0px)`;
  }, []);

  const syncBridgePosition = useCallback(
    (mode: 'snap' | 'animate' | 'scroll') => {
      const aside = asideRef.current;
      const bridge = bridgeRef.current;
      const btn = itemRefs.current.get(activeKey);
      if (!aside || !bridge) return;

      if (!btn) {
        bridge.style.opacity = '0';
        return;
      }

      const asideRect = aside.getBoundingClientRect();
      const btnRect = btn.getBoundingClientRect();
      const y = btnRect.top - asideRect.top;
      const h = btnRect.height;

      let visible = true;
      if (activeZone === 'acc' && scrollRef.current) {
        const sr = scrollRef.current.getBoundingClientRect();
        if (btnRect.bottom < sr.top - 14 || btnRect.top > sr.bottom + 14) {
          visible = false;
        }
      }

      if (mode === 'scroll') {
        bridge.classList.remove('is-animated');
        bridge.classList.add('is-scrolling');
        applyClipForZone('acc');
        if (scrollIdleTimerRef.current !== null) {
          window.clearTimeout(scrollIdleTimerRef.current);
        }
        scrollIdleTimerRef.current = window.setTimeout(() => {
          bridge.classList.remove('is-scrolling');
          bridge.classList.add('is-animated');
          scrollIdleTimerRef.current = null;
        }, 120);
      } else if (mode === 'snap') {
        bridge.classList.remove('is-animated', 'is-scrolling');
        applyClipForZone(activeZone);
      } else {
        if (scrollIdleTimerRef.current !== null) {
          window.clearTimeout(scrollIdleTimerRef.current);
          scrollIdleTimerRef.current = null;
        }
        bridge.classList.remove('is-scrolling');
        bridge.classList.add('is-animated');
      }

      bridge.style.left = collapsed ? '10px' : '12px';
      bridge.style.height = `${h.toFixed(1)}px`;
      bridge.style.transform = `translate3d(0, ${y.toFixed(1)}px, 0)`;
      bridge.style.opacity = visible ? '1' : '0';
    },
    [activeKey, activeZone, applyClipForZone, collapsed],
  );

  syncBridgeRef.current = syncBridgePosition;

  useLayoutEffect(() => {
    if (clipTimerRef.current !== null) {
      window.clearTimeout(clipTimerRef.current);
      clipTimerRef.current = null;
    }

    const btn = itemRefs.current.get(activeKey);
    const prevZone = prevZoneRef.current;
    const isCrossZone = prevZone !== null && prevZone !== activeZone;

    if (activeZone === 'acc' && btn && scrollRef.current) {
      const sr = scrollRef.current.getBoundingClientRect();
      const br = btn.getBoundingClientRect();
      if (br.top < sr.top + 16 || br.bottom > sr.bottom - 16) {
        btn.scrollIntoView({ block: 'nearest', behavior: hasInitializedRef.current ? 'smooth' : 'auto' });
      }
    }

    if (!hasInitializedRef.current) {
      hasInitializedRef.current = true;
      prevZoneRef.current = activeZone;
      syncBridgePosition('snap');
      window.requestAnimationFrame(() => {
        if (bridgeRef.current && !bridgeRef.current.classList.contains('is-scrolling')) {
          bridgeRef.current.classList.add('is-animated');
        }
      });
      return;
    }

    prevZoneRef.current = activeZone;
    switchingUntilRef.current = performance.now() + 360;

    if (isCrossZone) {
      if (bridgeLayerRef.current) {
        bridgeLayerRef.current.style.clipPath = 'none';
      }
      syncBridgePosition('animate');
      if (activeZone === 'acc') {
        clipTimerRef.current = window.setTimeout(() => {
          applyClipForZone('acc');
          clipTimerRef.current = null;
        }, 350);
      }
    } else {
      applyClipForZone(activeZone);
      syncBridgePosition('animate');
    }
  }, [activeKey, activeZone, collapsed, accounts.length, applyClipForZone, syncBridgePosition]);

  useEffect(() => {
    const aside = asideRef.current;
    if (!aside) return;
    let lastW = Math.round(aside.clientWidth);
    let lastH = Math.round(aside.clientHeight);
    const ro = new ResizeObserver(() => {
      const w = Math.round(aside.clientWidth);
      const h = Math.round(aside.clientHeight);
      if (w === lastW && h === lastH) return;
      lastW = w;
      lastH = h;
      syncBridgeRef.current(performance.now() < switchingUntilRef.current ? 'animate' : 'snap');
    });
    const onWinResize = () => syncBridgeRef.current('snap');
    ro.observe(aside);
    window.addEventListener('resize', onWinResize);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', onWinResize);
      if (clipTimerRef.current !== null) {
        window.clearTimeout(clipTimerRef.current);
      }
      if (scrollIdleTimerRef.current !== null) {
        window.clearTimeout(scrollIdleTimerRef.current);
      }
    };
  }, []);

  const handleAccountScroll = useCallback(() => {
    if (revealedAccountId !== null) {
      setRevealedAccountId(null);
    }
    if (activeZone === 'acc') {
      const stillSwitching = performance.now() < switchingUntilRef.current;
      syncBridgePosition(stillSwitching ? 'animate' : 'scroll');
    }
  }, [activeZone, revealedAccountId, syncBridgePosition]);

  // 折叠或无在线账号时自动复位批量模式与左滑状态
  useEffect(() => {
    if (collapsed || onlineCount === 0) {
      setBatchMenuOpen(false);
      setBatchSelectMode(false);
      setSelectedBatchIds([]);
      setRevealedAccountId(null);
      setActiveSwipe(null);
    }
  }, [collapsed, onlineCount]);

  // 在线账号变化时同步清理已离线项
  useEffect(() => {
    setRevealedAccountId((prev) => (prev && !onlineSet.has(prev) ? null : prev));
    setSelectedBatchIds((prev) => {
      const next = prev.filter((id) => onlineSet.has(id));
      return next.length === prev.length ? prev : next;
    });
  }, [onlineSet]);

  // 批量关闭气泡自动收起（外部点击 / Escape / 切入 WebContentsView 失焦）
  useEffect(() => {
    if (!batchMenuOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      if (batchMenuContainerRef.current && target && batchMenuContainerRef.current.contains(target)) {
        return;
      }
      setBatchMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setBatchMenuOpen(false);
    };
    const onBlur = () => setBatchMenuOpen(false);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [batchMenuOpen]);

  // 左滑停靠态点击外部或按 Escape 时自动回弹收起
  useEffect(() => {
    if (!revealedAccountId) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as Node | null;
      const revealedEl = itemRefs.current.get(`acc:${revealedAccountId}`);
      if (revealedEl && target && revealedEl.contains(target)) return;
      setRevealedAccountId(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setRevealedAccountId(null);
    };
    const onBlur = () => setRevealedAccountId(null);
    window.addEventListener('pointerdown', onPointerDown, true);
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('pointerdown', onPointerDown, true);
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('blur', onBlur);
    };
  }, [revealedAccountId]);

  // 多选模式按 Escape 退出
  useEffect(() => {
    if (!batchSelectMode) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        setBatchSelectMode(false);
        setSelectedBatchIds([]);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [batchSelectMode]);

  // 卸载时清理触控板手势定时器
  useEffect(() => {
    return () => {
      if (wheelSwipeRef.current?.timer) {
        window.clearTimeout(wheelSwipeRef.current.timer);
        wheelSwipeRef.current = null;
      }
    };
  }, []);

  const executeBatchHibernate = useCallback(
    (ids: string[]) => {
      if (ids.length === 0) return;
      setBatchMenuOpen(false);
      setBatchSelectMode(false);
      setSelectedBatchIds([]);
      setRevealedAccountId(null);
      if (onBatchHibernateAccounts) {
        onBatchHibernateAccounts(ids);
      } else {
        ids.forEach((id) => onHibernateAccount?.(id));
      }
    },
    [onBatchHibernateAccounts, onHibernateAccount],
  );

  const handleRowPointerDown = useCallback(
    (accountId: string, isOnline: boolean, e: React.PointerEvent<HTMLDivElement>) => {
      if (collapsed || !isOnline || batchSelectMode || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (target?.closest('[data-swipe-close-btn]')) return;
      const baseOffset = revealedAccountId === accountId ? -SWIPE_REVEAL_WIDTH : 0;
      pointerSwipeRef.current = {
        accountId,
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        baseOffset,
        lastX: e.clientX,
        lastTime: performance.now(),
        velocityX: 0,
        currentOffset: baseOffset,
        axis: null,
      };
    },
    [batchSelectMode, collapsed, revealedAccountId],
  );

  const handleRowPointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const st = pointerSwipeRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      const dx = e.clientX - st.startX;
      const dy = e.clientY - st.startY;

      if (st.axis === null) {
        if (Math.abs(dy) > 7 && Math.abs(dy) >= Math.abs(dx)) {
          st.axis = 'y';
          return;
        }
        if (Math.abs(dx) > 7 && Math.abs(dx) > Math.abs(dy) * 1.25) {
          if (st.baseOffset === 0 && dx > 0) return;
          st.axis = 'x';
          setBatchMenuOpen(false);
          setRevealedAccountId((prev) => (prev && prev !== st.accountId ? null : prev));
          try {
            e.currentTarget.setPointerCapture(e.pointerId);
          } catch {
            // 自动化合成事件可能不支持 pointer capture
          }
        } else {
          return;
        }
      }

      if (st.axis !== 'x') return;
      const now = performance.now();
      const dt = Math.max(4, now - st.lastTime);
      const instVel = (e.clientX - st.lastX) / dt;
      st.velocityX = st.velocityX * 0.4 + instVel * 0.6;
      st.lastX = e.clientX;
      st.lastTime = now;

      const nextOffset = clampSwipeOffset(st.baseOffset + dx);
      st.currentOffset = nextOffset;
      setActiveSwipe({ accountId: st.accountId, offsetX: nextOffset });
    },
    [],
  );

  const handleRowPointerEnd = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const st = pointerSwipeRef.current;
      if (!st || st.pointerId !== e.pointerId) return;
      pointerSwipeRef.current = null;
      try {
        if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
          e.currentTarget.releasePointerCapture(e.pointerId);
        }
      } catch {
        // 忽略合成事件释放异常
      }
      if (st.axis !== 'x') return;

      suppressClickUntilRef.current = performance.now() + 260;
      setActiveSwipe(null);
      const releaseVel = performance.now() - st.lastTime > 70 ? 0 : st.velocityX;
      const action = resolveSwipeRelease(st.currentOffset, releaseVel);
      if (action === 'close') {
        setRevealedAccountId(null);
        swipeCooldownRef.current.set(st.accountId, performance.now() + 650);
        onHibernateAccount?.(st.accountId);
      } else if (action === 'reveal') {
        setRevealedAccountId(st.accountId);
      } else {
        setRevealedAccountId((prev) => (prev === st.accountId ? null : prev));
      }
    },
    [onHibernateAccount],
  );

  const handleRowWheel = useCallback(
    (accountId: string, isOnline: boolean, e: React.WheelEvent<HTMLDivElement>) => {
      if (collapsed || !isOnline || batchSelectMode) return;
      const now = performance.now();
      if ((swipeCooldownRef.current.get(accountId) ?? 0) > now) return;

      const absX = Math.abs(e.deltaX);
      const absY = Math.abs(e.deltaY);
      const existing = wheelSwipeRef.current;
      const isSameRow = existing?.accountId === accountId;

      if (absX < 1.5) return;
      if (!isSameRow && absX <= absY * 1.25) return;
      if (isSameRow && absY > absX * 1.15) return;

      const baseOffset = isSameRow
        ? existing.offsetX
        : revealedAccountId === accountId
          ? -SWIPE_REVEAL_WIDTH
          : 0;

      // 闭合状态下向右滑不触发任何动作
      if (!isSameRow && baseOffset === 0 && e.deltaX < 0) return;

      e.stopPropagation();
      if (!isSameRow) {
        if (existing?.timer) window.clearTimeout(existing.timer);
        setBatchMenuOpen(false);
        setRevealedAccountId((prev) => (prev && prev !== accountId ? null : prev));
      } else if (existing.timer) {
        window.clearTimeout(existing.timer);
      }

      const dt = isSameRow ? Math.max(8, now - existing.lastTime) : 16;
      const deltaOffset = -e.deltaX * 0.9;
      const nextOffset = clampSwipeOffset(baseOffset + deltaOffset);
      const instVel = deltaOffset / dt;
      const velocityX = isSameRow ? existing.velocityX * 0.45 + instVel * 0.55 : instVel;

      setActiveSwipe({ accountId, offsetX: nextOffset });

      const timer = window.setTimeout(() => {
        const settled = wheelSwipeRef.current;
        if (!settled || settled.accountId !== accountId) return;
        wheelSwipeRef.current = null;
        setActiveSwipe(null);
        const action = resolveSwipeRelease(settled.offsetX, settled.velocityX);
        if (action === 'close') {
          setRevealedAccountId(null);
          swipeCooldownRef.current.set(accountId, performance.now() + 650);
          onHibernateAccount?.(accountId);
        } else if (action === 'reveal') {
          setRevealedAccountId(accountId);
        } else {
          setRevealedAccountId((prev) => (prev === accountId ? null : prev));
        }
      }, 135);

      wheelSwipeRef.current = {
        accountId,
        offsetX: nextOffset,
        velocityX,
        lastTime: now,
        timer,
      };
    },
    [batchSelectMode, collapsed, onHibernateAccount, revealedAccountId],
  );

  const handleRowPrimaryClick = useCallback(
    (accountId: string, isOnline: boolean) => {
      if (performance.now() < suppressClickUntilRef.current) return;
      if (batchSelectMode) {
        if (!isOnline) return;
        setSelectedBatchIds((prev) =>
          prev.includes(accountId) ? prev.filter((id) => id !== accountId) : [...prev, accountId],
        );
        return;
      }
      if (revealedAccountId === accountId) {
        setRevealedAccountId(null);
        return;
      }
      if (revealedAccountId !== null) {
        setRevealedAccountId(null);
      }
      onSelectAccount(accountId);
    },
    [batchSelectMode, onSelectAccount, revealedAccountId],
  );

  const navItems: Array<{
    id: NavMode;
    label: string;
    icon: React.ReactNode;
    activeIconBg: string;
    badge?: React.ReactNode;
    onClick: () => void;
  }> = [
    {
      id: 'workbench',
      label: '创作舞台',
      icon: <LayoutGrid className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #7566F8 0%, #5B4CE2 100%)',
      onClick: onGoHome,
    },
    {
      id: 'library',
      label: '素材画廊',
      icon: <Images className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #2EC9A7 0%, #179E84 100%)',
      badge:
        assetCount > 0 ? (
          <span className="text-[10.5px] font-extrabold px-1.5 py-[1px] rounded-full bg-[#2BBFA3]/16 text-[#128770] tabular-nums">
            {assetCount > 99 ? '99+' : assetCount}
          </span>
        ) : null,
      onClick: () => onChangeNavMode('library'),
    },
    {
      id: 'projects',
      label: '项目协作',
      icon: <Clapperboard className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #A28CFB, #6455DE 68%, #4BBBA6)',
      badge: pendingTasks > 0 ? (
        <span key={pendingTasks} className="inline-block modal-spring-enter text-[10.5px] font-extrabold px-1.5 rounded-full bg-[#6E5FF2]/14 text-[#594AE0] tabular-nums">
          {pendingTasks > 99 ? '99+' : pendingTasks}
        </span>
      ) : null,
      onClick: () => onChangeNavMode('projects'),
    },
    {
      id: 'account-pool',
      label: '账号池',
      icon: <Users className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #6E5FF2 0%, #2EC9A7 100%)',
      badge:
        accounts.length > 0 ? (
          <span className="text-[10.5px] font-bold px-1.5 py-[1px] rounded-full bg-[#6E5FF2]/12 text-[#4C3CC8] tabular-nums">
            {poolEnabledCount ?? accounts.length}/{accounts.length}
          </span>
        ) : null,
      onClick: () => onChangeNavMode('account-pool'),
    },
    {
      id: 'nodes',
      label: '节点池',
      icon: <Server className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #5C83FA 0%, #4C5EF5 100%)',
      badge: (
        <span className="inline-flex items-center gap-1 text-[10.5px] font-bold tabular-nums">
          <span
            className={`w-[5.5px] h-[5.5px] rounded-full ${
              engineRunning ? 'bg-[#179E84]' : 'bg-[#EC5278]'
            }`}
          />
          {nodeCount}
        </span>
      ),
      onClick: () => onChangeNavMode('nodes'),
    },
    {
      id: 'settings',
      label: '偏好设置',
      icon: <SlidersHorizontal className="w-[14px] h-[14px] stroke-[2.2]" />,
      activeIconBg: 'linear-gradient(135deg, #9C7CF8 0%, #6E5FF2 100%)',
      onClick: () => onChangeNavMode('settings'),
    },
  ];

  const isNavActive = (id: NavMode): boolean => activeKey === `nav:${id}`;

  return (
    <aside
      ref={asideRef}
      className={`liquid-sidebar relative shrink-0 h-full flex flex-col justify-between select-none z-20 text-[#1A1B2E] ${
        collapsed ? 'w-[82px]' : 'w-[216px]'
      }`}
    >
      {/* Subtle Havenly Ambient Refraction Orb at Bottom-Left of Sidebar */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute -left-10 bottom-20 w-[180px] h-[180px] rounded-full z-0"
        style={{
          background:
            'radial-gradient(circle, rgba(139, 122, 255, 0.22) 0%, rgba(72, 214, 188, 0.16) 52%, transparent 72%)',
        }}
      />

      {/* Single Continuous GPU-Accelerated Luminous Mist-Pearl Liquid Bridge + Concave Fillets */}
      <div
        ref={bridgeLayerRef}
        aria-hidden="true"
        className="pointer-events-none absolute inset-0 z-10 overflow-visible"
      >
        <div
          ref={bridgeRef}
          className="liquid-bridge-pill absolute right-[-2px] top-0 opacity-0"
        >
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            className="pointer-events-none absolute -top-[14px] right-[1px] block"
          >
            <path d="M14 0 L14 14 L0 14 C7.73 14 14 7.73 14 0 Z" fill="#F6F7FC" />
          </svg>
          <svg
            width="14"
            height="14"
            viewBox="0 0 14 14"
            fill="none"
            className="pointer-events-none absolute -bottom-[14px] right-[1px] block"
          >
            <path d="M0 0 L14 0 L14 14 C14 6.27 7.73 0 0 0 Z" fill="#F6F7FC" />
          </svg>
        </div>
      </div>

      {/* Top Drag Zone + Brand + Primary Navigation */}
      <div className={`relative shrink-0 ${batchMenuOpen ? 'z-40' : 'z-20'}`}>
        <div className="h-[42px] px-3 flex items-center justify-end app-drag">
          {!collapsed && (
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="收起导航栏 (⌘\)"
              className="app-no-drag w-7 h-7 rounded-[9px] text-[#666C8B] hover:text-[#1A1B2E] hover:bg-white/65 flex items-center justify-center transition"
            >
              <PanelLeftClose className="w-[15px] h-[15px] stroke-[2]" />
            </button>
          )}
        </div>

        {collapsed ? (
          <div className="px-2 pb-3 flex flex-col items-center gap-2 app-drag">
            <button
              type="button"
              onClick={onGoHome}
              title="Muse Workbench · 回到创作舞台"
              className="app-no-drag rounded-[11px] transition hover:scale-[1.04]"
            >
              <MuseMascot
                size={34}
                className="shadow-[0_10px_20px_-8px_rgba(92,78,220,0.42)] ring-2 ring-white/85"
                interactive
              />
            </button>
            <button
              type="button"
              onClick={onToggleCollapsed}
              title="展开完整导航栏 (⌘\)"
              className="app-no-drag h-6 px-2.5 rounded-full bg-white/85 hover:bg-white text-[#594AE0] border border-[#6E5FF2]/20 shadow-[0_4px_12px_-4px_rgba(98,84,235,0.28)] flex items-center justify-center gap-1 transition hover:scale-[1.04]"
            >
              <PanelLeftOpen className="w-3.5 h-3.5 stroke-[2.2]" />
            </button>
          </div>
        ) : (
          <div className="px-4 pb-3.5 flex items-center justify-between gap-2 app-drag">
            <button
              type="button"
              onClick={onGoHome}
              title="回到 Muse 创作舞台首页"
              className="app-no-drag group flex items-center gap-2.5 min-w-0 text-left"
            >
              <MuseMascot
                size={30}
                className="shadow-[0_10px_20px_-8px_rgba(92,78,220,0.42)] ring-2 ring-white/85"
                interactive
              />
              <div className="min-w-0 flex items-start gap-1">
                <span className="font-display text-[16px] font-extrabold tracking-[-0.025em] text-[#1A1B2E] truncate leading-tight">
                  Muse
                </span>
                <span className="text-[10px] font-extrabold text-[#6E5FF2] tabular-nums leading-none mt-[1px]">
                  {String(accounts.length).padStart(2, '0')}
                </span>
              </div>
            </button>
            <span className="text-[9.5px] font-extrabold px-2 py-[2px] rounded-full bg-white/75 border border-[#6E5FF2]/16 text-[#594AE0] shrink-0">
              AURA
            </span>
          </div>
        )}

        {/* Primary Workspace Navigation */}
        <nav aria-label="主功能导航" className="flex flex-col gap-[3px]">
          {navItems.map((item) => {
            const active = isNavActive(item.id);
            return (
              <div key={item.id} className={collapsed ? 'pl-2.5' : 'pl-3'}>
                <button
                  ref={registerItemRef(`nav:${item.id}`)}
                  type="button"
                  onClick={item.onClick}
                  title={collapsed ? item.label : undefined}
                  className={`liquid-nav-item app-no-drag group relative h-[40px] flex items-center ${
                    collapsed ? 'justify-center px-0' : 'justify-between pl-2 pr-3.5'
                  } ${
                    active
                      ? `w-full rounded-l-[15px] text-[#1A1B2E] ${collapsed ? 'pr-2.5' : 'pr-3.5'}`
                      : `rounded-[13px] ${collapsed ? 'w-[calc(100%-10px)]' : 'w-[calc(100%-12px)]'} text-[#4D5270] hover:text-[#1A1B2E] hover:bg-white/52`
                  }`}
                >
                  <span
                    className={`flex items-center min-w-0 ${collapsed ? 'justify-center' : 'gap-2.5'}`}
                  >
                    <span
                      className={`w-[28px] h-[28px] rounded-[9px] flex items-center justify-center shrink-0 transition-all duration-200 ${
                        active
                          ? 'text-white shadow-[0_8px_16px_-5px_rgba(98,84,235,0.52)]'
                          : 'bg-white/72 group-hover:bg-white text-[#5B6080] group-hover:text-[#594AE0] border border-white/80'
                      }`}
                      style={active ? { background: item.activeIconBg } : undefined}
                    >
                      {item.icon}
                    </span>
                    {!collapsed && (
                      <span
                        className={`text-[13px] truncate transition-colors duration-200 ${
                          active ? 'font-extrabold text-[#1A1B2E]' : 'font-semibold'
                        }`}
                      >
                        {item.label}
                      </span>
                    )}
                  </span>

                  {!collapsed && item.badge && (
                    <span className={`shrink-0 transition-colors duration-200 ${active ? 'text-[#594AE0]' : 'text-[#5D627E]'}`}>
                      {item.badge}
                    </span>
                  )}
                </button>
              </div>
            );
          })}
        </nav>

        {/* Architectural Section Divider + Unobtrusive Batch-Close Trigger */}
        <div
          ref={(el) => {
            dividerRef.current = el;
            batchMenuContainerRef.current = el;
          }}
          className="relative px-4 pt-4 pb-1 flex items-center justify-between"
        >
          {collapsed ? (
            <div className="w-full h-px bg-[#6E5FF2]/14" />
          ) : batchSelectMode ? (
            <>
              <span className="text-[11px] font-extrabold text-[#C92A4C] tracking-[0.01em] flex items-center gap-1.5">
                <span>勾选关闭</span>
                <span className="text-[10.5px] font-extrabold tabular-nums">
                  {selectedBatchIds.length}/{onlineCount}
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  setBatchSelectMode(false);
                  setSelectedBatchIds([]);
                }}
                className="app-no-drag px-2 py-[2px] rounded-full bg-white/85 hover:bg-white text-[#525773] hover:text-[#1A1B2E] border border-[#6E5FF2]/16 text-[10px] font-bold transition"
              >
                取消
              </button>
            </>
          ) : (
            <>
              <span className="text-[11px] font-bold text-[#6E7392] tracking-[0.02em] flex items-center gap-1.5">
                <span>隔离通道</span>
                <span className="text-[10.5px] font-extrabold text-[#594AE0] tabular-nums">
                  {accounts.length}
                </span>
              </span>
              <div className="flex items-center gap-1">
                {onlineCount > 0 && (
                  <button
                    type="button"
                    data-testid="sidebar-batch-close-trigger"
                    aria-label="批量关闭在线账号"
                    aria-expanded={batchMenuOpen}
                    onClick={() => {
                      setRevealedAccountId(null);
                      setBatchMenuOpen((v) => !v);
                    }}
                    title={`批量关闭在线账号（当前 ${onlineCount} 个运行中）`}
                    className={`app-no-drag w-5 h-5 rounded-full border flex items-center justify-center transition shadow-2xs ${
                      batchMenuOpen
                        ? 'bg-[#E11D48] text-white border-[#E11D48]'
                        : 'bg-white/80 hover:bg-[#FFE6EE] text-[#666C8B] hover:text-[#D1345B] border-[#6E5FF2]/18 hover:border-[#EC5278]/35'
                    }`}
                  >
                    <Power className="w-[10.5px] h-[10.5px] stroke-[2.4]" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={onAddAccount}
                  title="新增隔离账号"
                  className="app-no-drag w-5 h-5 rounded-full bg-white/80 hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white border border-[#6E5FF2]/18 flex items-center justify-center transition shadow-2xs"
                >
                  <Plus className="w-3 h-3 stroke-[2.5]" />
                </button>
              </div>
            </>
          )}

          {/* 严格限定在 216px 侧栏内部的批量休眠浮层（绝不越界遮挡右侧 WebContentsView） */}
          {batchMenuOpen && !collapsed && onlineCount > 0 && (
            <div
              role="menu"
              data-testid="sidebar-batch-close-popover"
              aria-label="批量关闭在线账号"
              className="sidebar-batch-popover-enter app-no-drag absolute left-3 right-3 top-full mt-1.5 z-50 rounded-[16px] bg-white/96 backdrop-blur-2xl border-[1.5px] border-white shadow-[0_18px_40px_-12px_rgba(68,58,158,0.34)] p-1.5 space-y-1"
            >
              <div className="px-2 pt-1 pb-0.5 flex items-center justify-between">
                <span className="text-[10px] font-extrabold text-[#7B809E]">
                  在线运行 · {onlineCount} 个
                </span>
                <button
                  type="button"
                  onClick={() => setBatchMenuOpen(false)}
                  aria-label="关闭批量菜单"
                  className="w-4 h-4 rounded-full hover:bg-[#F0EFFB] text-[#8A8FA9] hover:text-[#1A1B2E] flex items-center justify-center transition"
                >
                  <X className="w-2.5 h-2.5" />
                </button>
              </div>

              <button
                type="button"
                role="menuitem"
                data-testid="batch-close-idle"
                disabled={idleTargets.length === 0}
                onClick={() => executeBatchHibernate(idleTargets)}
                className="w-full px-2.5 py-2 rounded-[12px] text-left flex items-center justify-between gap-2 bg-[#F8F7FE] hover:bg-[#FFF0F4] disabled:opacity-45 disabled:hover:bg-[#F8F7FE] text-[#1A1B2E] hover:text-[#B8204B] transition"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Moon className="w-3.5 h-3.5 text-[#6E5FF2] shrink-0" />
                  <span className="min-w-0 leading-tight">
                    <span className="block text-[11.5px] font-extrabold truncate">
                      关闭全部闲置
                    </span>
                    <span className="block text-[9.5px] text-[#777C99] truncate">
                      跳过当前与生成中
                    </span>
                  </span>
                </span>
                <span className="px-1.5 py-[1px] rounded-full bg-white text-[#594AE0] text-[10px] font-extrabold tabular-nums shrink-0 shadow-2xs">
                  {idleTargets.length}
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="batch-close-others"
                disabled={secondaryBatchTargets.length === 0}
                onClick={() => executeBatchHibernate(secondaryBatchTargets)}
                className="w-full px-2.5 py-2 rounded-[12px] text-left flex items-center justify-between gap-2 bg-[#F8F7FE] hover:bg-[#FFF0F4] disabled:opacity-45 disabled:hover:bg-[#F8F7FE] text-[#1A1B2E] hover:text-[#B8204B] transition"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <Power className="w-3.5 h-3.5 text-[#E11D48] shrink-0" />
                  <span className="min-w-0 leading-tight">
                    <span className="block text-[11.5px] font-extrabold truncate">
                      {activeIsOnline ? '关闭其余全部' : '关闭全部在线'}
                    </span>
                    <span className="block text-[9.5px] text-[#777C99] truncate">
                      {activeIsOnline ? '仅保留当前窗口' : '释放全部网页内存'}
                    </span>
                  </span>
                </span>
                <span className="px-1.5 py-[1px] rounded-full bg-white text-[#C92A4C] text-[10px] font-extrabold tabular-nums shrink-0 shadow-2xs">
                  {secondaryBatchTargets.length}
                </span>
              </button>

              <button
                type="button"
                role="menuitem"
                data-testid="batch-close-select-mode"
                onClick={() => {
                  setBatchMenuOpen(false);
                  setBatchSelectMode(true);
                  setSelectedBatchIds([]);
                }}
                className="w-full px-2.5 py-2 rounded-[12px] text-left flex items-center justify-between gap-2 hover:bg-[#F2F0FE] text-[#3F4462] hover:text-[#4C3CC8] transition"
              >
                <span className="flex items-center gap-2 min-w-0">
                  <CheckSquare className="w-3.5 h-3.5 text-[#179E84] shrink-0" />
                  <span className="min-w-0 leading-tight">
                    <span className="block text-[11.5px] font-extrabold truncate">
                      勾选指定关闭
                    </span>
                    <span className="block text-[9.5px] text-[#777C99] truncate">
                      在列表中自由多选
                    </span>
                  </span>
                </span>
              </button>
            </div>
          )}
        </div>
      </div>

      {/* Scrollable Isolated Accounts List */}
      <div
        ref={scrollRef}
        onScroll={handleAccountScroll}
        className="no-scrollbar app-no-drag relative z-20 flex-1 min-h-0 overflow-y-auto pt-[16px] pb-[68px] flex flex-col gap-[3px]"
      >
        {accounts.map((acc, idx) => {
          const artwork = resolveStudioArtwork(acc.colorTag, idx);
          const glyph = getAccountShortGlyph(acc.name);
          const nodeLabel = formatAccountNodeLabel(acc, manualProxies);
          const isOpenActive = activeKey === `acc:${acc.id}`;
          const isStageFocused =
            navMode === 'workbench' && activeAccountId === null && focusedAccountId === acc.id;
          const isOnline = acc.runtimeState !== 'hibernated';
          const isPoppedOut = acc.runtimeState === 'popped_out';
          const taskState = museTaskStates?.[acc.id];
          const isWorking = taskState?.phase === 'working';
          const isPaused = taskState?.phase === 'paused';
          const isPageError = taskState?.phase === 'error';
          const hasHealthErr =
            acc.healthStatus === 'node_missing' ||
            acc.healthStatus === 'engine_down' ||
            acc.healthStatus === 'decrypt_failed' ||
            acc.healthStatus === 'error';
          const isErrored = isPageError || hasHealthErr;
          const unreadCount = taskState?.unreadCompletedCount ?? 0;
          const hasUnreadComplete = unreadCount > 0 && !isPaused;

          const statusTooltip = isErrored
            ? ` · 异常：${taskState?.statusText || acc.healthMessage || '请检查节点或页面'}`
            : hasUnreadComplete
              ? ` · 已完成：${taskState?.statusText || 'Muse 任务已完成'}（点击查看）`
              : isWorking
                ? ` · 正在进行：${taskState?.statusText || 'Muse 工作中'}`
                : isPaused
                  ? ` · ${taskState?.statusText || '任务已暂停'}`
                  : '';

          const isSwipingThis = activeSwipe?.accountId === acc.id;
          const isRevealedThis = !batchSelectMode && revealedAccountId === acc.id;
          const swipeOffset =
            collapsed || !isOnline || batchSelectMode
              ? 0
              : isSwipingThis
                ? activeSwipe.offsetX
                : isRevealedThis
                  ? -SWIPE_REVEAL_WIDTH
                  : 0;
          const showSwipeAction = !collapsed && isOnline && !batchSelectMode && swipeOffset < -1;
          const isCommitReady = swipeOffset <= -SWIPE_COMMIT_THRESHOLD;
          const actionWidth = Math.max(
            SWIPE_REVEAL_WIDTH - 4,
            Math.min(Math.abs(swipeOffset) - 2, 118),
          );
          const actionOpacity = Math.min(1, Math.max(0, (Math.abs(swipeOffset) - 6) / 34));
          const isBatchChecked = batchSelectMode && selectedBatchIds.includes(acc.id);
          const rowSlotClass = isOpenActive
            ? 'w-full rounded-l-[15px]'
            : `rounded-[13px] ${collapsed ? 'w-[calc(100%-10px)]' : 'w-[calc(100%-12px)]'}`;

          return (
            <div key={acc.id} className={collapsed ? 'pl-2.5' : 'pl-3'}>
              <div
                ref={registerItemRef(`acc:${acc.id}`)}
                data-testid={`sidebar-account-row-${acc.id}`}
                data-online={isOnline ? 'true' : 'false'}
                data-swipe-revealed={isRevealedThis ? 'true' : 'false'}
                onPointerDown={(e) => handleRowPointerDown(acc.id, isOnline, e)}
                onPointerMove={handleRowPointerMove}
                onPointerUp={handleRowPointerEnd}
                onPointerCancel={handleRowPointerEnd}
                onWheel={(e) => handleRowWheel(acc.id, isOnline, e)}
                className={`sidebar-swipe-slot relative h-[46px] overflow-hidden ${rowSlotClass} ${
                  batchSelectMode && !isOnline ? 'opacity-40' : ''
                }`}
              >
                {/* 底层右端左滑露出的红色「关闭 / 松手关闭」快捷胶囊 */}
                {showSwipeAction && (
                  <button
                    type="button"
                    data-swipe-close-btn="true"
                    data-testid={`sidebar-swipe-close-${acc.id}`}
                    aria-label={`关闭 ${acc.name} 释放内存`}
                    onClick={(e) => {
                      e.stopPropagation();
                      setRevealedAccountId(null);
                      setActiveSwipe(null);
                      onHibernateAccount?.(acc.id);
                    }}
                    style={{
                      width: `${actionWidth.toFixed(1)}px`,
                      opacity: actionOpacity,
                      background: isCommitReady
                        ? 'linear-gradient(135deg, #E11D48 0%, #BE123C 100%)'
                        : 'linear-gradient(135deg, #FB7185 0%, #E11D48 100%)',
                      boxShadow: isCommitReady
                        ? '0 8px 18px -6px rgba(225, 29, 72, 0.72)'
                        : '0 4px 12px -4px rgba(225, 29, 72, 0.42)',
                    }}
                    className={`absolute inset-y-[3px] ${
                      isOpenActive ? 'right-[8px]' : 'right-[3px]'
                    } z-0 rounded-[11px] text-white text-[10.5px] font-extrabold flex items-center justify-center gap-1 px-1.5 border border-white/35 transition-[background,box-shadow] duration-150 cursor-pointer`}
                  >
                    <Power className="w-3 h-3 stroke-[2.5] shrink-0" />
                    <span className="whitespace-nowrap">
                      {isCommitReady ? '松手关闭' : '关闭'}
                    </span>
                  </button>
                )}

                {/* 前景可滑行内容层（静止态 100% 沿用既有空气琉璃样式；左滑时随手势平移，不扰动底层液态桥接） */}
                <button
                  type="button"
                  disabled={batchSelectMode && !isOnline}
                  onClick={() => handleRowPrimaryClick(acc.id, isOnline)}
                  title={`${acc.name} · ${nodeLabel.withFlag}${
                    acc.lastExitIp ? ` · ${acc.lastExitIp}` : ''
                  }${statusTooltip}${isOnline && !collapsed ? '（左滑可快捷关闭）' : ''}`}
                  style={
                    swipeOffset !== 0
                      ? { transform: `translate3d(${swipeOffset.toFixed(1)}px, 0, 0)` }
                      : undefined
                  }
                  className={`sidebar-swipe-fg ${
                    isSwipingThis ? 'is-swiping' : ''
                  } liquid-nav-item liquid-account-item group relative z-10 w-full h-full flex items-center ${
                    collapsed
                      ? 'justify-center px-0'
                      : 'justify-between pl-2 pr-3'
                  } ${
                    isOpenActive
                      ? `rounded-l-[15px] text-[#1A1B2E] ${collapsed ? 'pr-2.5' : ''} ${
                          swipeOffset < -1 ? 'bg-[#F6F7FC]' : ''
                        }`
                      : `rounded-[13px] ${
                          isBatchChecked
                            ? 'bg-[#FFF0F4]/95 text-[#1A1B2E] ring-1 ring-[#EC5278]/40'
                            : swipeOffset < -1
                              ? 'bg-[#F3F2FC]/96 text-[#1A1B2E]'
                              : isStageFocused
                                ? 'bg-white/75 text-[#1A1B2E] shadow-[0_6px_16px_-8px_rgba(98,84,235,0.28)] ring-1 ring-[#6E5FF2]/22'
                                : 'text-[#4A4F6D] hover:bg-white/52 hover:text-[#1A1B2E]'
                        }`
                  }`}
                >
                  <span
                    className={`flex items-center min-w-0 ${collapsed ? 'justify-center' : 'gap-2.5 flex-1'}`}
                  >
                    <SidebarLensToken
                      glyph={glyph}
                      artwork={artwork}
                      isActive={isOpenActive}
                      isFocused={isStageFocused}
                      isOnline={isOnline}
                      isPoppedOut={isPoppedOut}
                      isWorking={isWorking}
                      hasUnreadComplete={hasUnreadComplete}
                      unreadCount={unreadCount}
                      collapsed={collapsed}
                    />

                    {!collapsed && (
                      <span className="min-w-0 flex-1 text-left leading-tight">
                        <span
                          className={`block text-[12.5px] truncate transition-colors duration-200 ${
                            isOpenActive
                              ? 'font-extrabold text-[#1A1B2E]'
                              : isStageFocused || isOnline
                                ? 'font-bold text-[#1A1B2E]'
                                : 'font-semibold text-[#3C415E]'
                          }`}
                        >
                          {acc.name}
                        </span>
                        <span
                          className={`block text-[10px] font-medium truncate mt-[1.5px] transition-colors duration-200 ${
                            isOpenActive ? 'text-[#594AE0]' : 'text-[#777C99]'
                          }`}
                        >
                          {nodeLabel.withFlag}
                        </span>
                      </span>
                    )}
                  </span>

                  {!collapsed && (
                    <span className="shrink-0 ml-1.5 flex items-center gap-1">
                      {batchSelectMode && isOnline ? (
                        <>
                          {isWorking && (
                            <span
                              title="正在生成任务，请谨慎关闭"
                              className="w-[6px] h-[6px] rounded-full bg-[#F59E0B] muse-work-dot shrink-0"
                            />
                          )}
                          <span
                            aria-hidden="true"
                            className={`w-[18px] h-[18px] rounded-full border flex items-center justify-center transition ${
                              isBatchChecked
                                ? 'bg-[#E11D48] border-[#E11D48] text-white shadow-[0_3px_10px_-2px_rgba(225,29,72,0.55)]'
                                : 'bg-white/90 border-[#6E5FF2]/28 text-transparent'
                            }`}
                          >
                            <Check className="w-[10.5px] h-[10.5px] stroke-[3]" />
                          </span>
                        </>
                      ) : isErrored ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-[2px] rounded-full text-[9.5px] font-extrabold bg-[#FFE6EE] text-[#C92A4C] border border-[#EC5278]/25">
                          异常
                        </span>
                      ) : hasUnreadComplete ? (
                        <span
                          aria-label={`已完成 ${unreadCount} 个任务`}
                          className="min-w-[18px] h-[18px] px-1 rounded-full text-white text-[9.5px] font-extrabold leading-none flex items-center justify-center tabular-nums"
                          style={{
                            background: 'linear-gradient(135deg, #FB7185 0%, #E11D48 100%)',
                            boxShadow: '0 3px 10px -1px rgba(244, 63, 94, 0.5)',
                          }}
                        >
                          {unreadCount === 1 ? (
                            <Check className="w-[10px] h-[10px] stroke-[3.2]" />
                          ) : unreadCount > 9 ? (
                            '9+'
                          ) : (
                            unreadCount
                          )}
                        </span>
                      ) : isWorking ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-[2px] rounded-full text-[9.5px] font-extrabold bg-[#FEF3C7] text-[#B45309] border border-[#F59E0B]/25">
                          <span className="muse-work-dot w-[5px] h-[5px] rounded-full bg-[#F59E0B]" />
                          生成中
                        </span>
                      ) : isPaused ? (
                        <span className="inline-flex items-center gap-1 px-1.5 py-[2px] rounded-full text-[9.5px] font-extrabold bg-[#ECE9FF] text-[#594AE0]">
                          {taskState?.statusText?.includes('待你授权') ? '待授权' : '暂停'}
                        </span>
                      ) : isOnline ? (
                        <span
                          aria-hidden="true"
                          className="w-[6.5px] h-[6.5px] rounded-full shrink-0"
                          style={{
                            backgroundColor: isPoppedOut ? '#38BDF8' : '#17B897',
                            boxShadow: isPoppedOut
                              ? '0 0 8px rgba(56,189,248,0.75)'
                              : '0 0 8px rgba(23,184,151,0.72)',
                          }}
                        />
                      ) : null}
                    </span>
                  )}
                </button>
              </div>
            </div>
          );
        })}
      </div>

      {/* Inline Multi-Select Compact Confirmation Bar (appears strictly in batch-select mode) */}
      {batchSelectMode && !collapsed && (
        <div
          data-testid="sidebar-batch-select-bar"
          className="sidebar-batch-bar-enter app-no-drag relative z-30 shrink-0 px-3 pb-1.5"
        >
          <div className="rounded-[16px] bg-white/94 backdrop-blur-xl border border-[#EC5278]/25 shadow-[0_12px_28px_-12px_rgba(225,29,72,0.3)] p-2 space-y-1.5">
            <div className="flex items-center justify-between text-[10px] px-0.5">
              <span className="font-bold text-[#525773] tabular-nums">
                已选 {selectedBatchIds.length} / {onlineCount} 在线
              </span>
              <button
                type="button"
                onClick={() =>
                  setSelectedBatchIds(
                    selectedBatchIds.length === onlineCount ? [] : [...onlineAccountIds],
                  )
                }
                className="font-extrabold text-[#594AE0] hover:text-[#1A1B2E] transition"
              >
                {selectedBatchIds.length === onlineCount ? '清空' : '全选在线'}
              </button>
            </div>
            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setBatchSelectMode(false);
                  setSelectedBatchIds([]);
                }}
                className="h-[26px] px-2.5 rounded-full bg-[#F1F0FA] hover:bg-[#E5E3F7] text-[#525773] text-[10.5px] font-bold transition"
              >
                取消
              </button>
              <button
                type="button"
                data-testid="sidebar-batch-confirm-close"
                disabled={selectedBatchIds.length === 0}
                onClick={() => executeBatchHibernate(selectedBatchIds)}
                className="flex-1 h-[26px] px-2.5 rounded-full text-white text-[10.5px] font-extrabold disabled:opacity-40 flex items-center justify-center gap-1 transition"
                style={{
                  background: 'linear-gradient(135deg, #F43F5E 0%, #E11D48 100%)',
                  boxShadow:
                    selectedBatchIds.length > 0
                      ? '0 6px 14px -4px rgba(225, 29, 72, 0.55)'
                      : 'none',
                }}
              >
                <Power className="w-3 h-3 stroke-[2.5]" />
                <span>关闭已选 ({selectedBatchIds.length})</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Full-Sidebar Free-Roaming 3D Plush Companion + Slim Footer + Upward Queue Drawer */}
      <SidebarCompanion
        accounts={accounts}
        museTaskStates={museTaskStates}
        activeAccountId={activeAccountId}
        activeKey={activeKey}
        nodeCount={nodeCount}
        engineRunning={engineRunning}
        activeDownloadingCount={activeDownloadingCount}
        collapsed={collapsed}
        suppressRoaming={
          batchMenuOpen ||
          batchSelectMode ||
          revealedAccountId !== null ||
          activeSwipe !== null
        }
        asideRef={asideRef}
        scrollRef={scrollRef}
        dividerRef={dividerRef}
        itemRefs={itemRefs}
        onSelectAccount={onSelectAccount}
        onEditAccount={(acc) => (onEditAccount ? onEditAccount(acc) : onSelectAccount(acc.id))}
        onHibernateAccount={(id) => onHibernateAccount?.(id)}
        onBatchHibernateAccounts={onBatchHibernateAccounts}
        onAddAccount={onAddAccount}
        onOpenNodePool={() => onChangeNavMode('nodes')}
        onRestartEngine={onRestartEngine}
      />
    </aside>
  );
};
