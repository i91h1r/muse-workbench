import React, { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Download,
  ExternalLink,
  Globe,
  Images,
  Layers,
  Loader2,
  Moon,
  Pencil,
  Power,
  Server,
} from 'lucide-react';
import type {
  AccountMuseTaskState,
  AccountRecord,
  ManualProxyRecord,
} from '../../../shared/types';
import { formatAccountNodeLabel } from '../../../shared/nodeDisplay';
import { getAccountShortGlyph } from '../utils/pastelPalette';
import { resolveStudioArtwork } from '../utils/studioArtworks';
import { KineticCard } from './KineticCard';
import { MagneticButton } from './MagneticButton';
import { OdometerNumber } from './OdometerNumber';

interface CakeTurntableHeroProps {
  accounts: AccountRecord[];
  focusedAccount: AccountRecord;
  focusedIndex: number;
  manualProxies?: ManualProxyRecord[];
  museTaskStates?: Record<string, AccountMuseTaskState>;
  duplicateNodes: Record<string, string[]>;
  probingIp: boolean;
  batchTestingIp: boolean;
  nodeCount: number;
  assetCount: number;
  awakeCount: number;
  activeDownloadingCount: number;
  engineRunning: boolean;
  onFocusAccount: (accountId: string) => void;
  onLaunchAccount: (accountId: string) => void;
  onPopOutAccount: (accountId: string) => void;
  onEditAccount: (account: AccountRecord) => void;
  onTestExitIp: (accountId: string) => void;
  onHibernateAccount: (accountId: string) => void;
  onOpenNodePool: () => void;
  onRestartEngine: () => void;
  onBatchTestIp: () => void;
  onOpenBatchAccounts: () => void;
  onOpenLibrary: () => void;
  onOpenDownloads: () => void;
  onHibernateIdle: () => void;
}

const WAVEFORM_HEIGHTS = [36, 82, 48, 96, 60, 42, 88, 56, 78, 40, 90, 52, 68, 44];

/**
 * 全宽「Cake Couch 旋转光学舞台 × JAZZLYN 雕塑切口 × Biolinkrs 声波操控舱」：
 * 彻底告别旧版「左上四张斜卡 + 右侧竖条猫卡 + 底部悬浮条」骨架：
 * - 左区：大号 Odometer 机械滚轮编号、账号状态与主进入胶囊 + 快捷物理圆钮
 * - 中区：三视窗 3D 弧线旋转舞台（左右相邻账号缩略透镜环伺，点击/滚轮/方向键沿弧线弹簧切入，背景色晕同步形变旋转）
 * - 右区：Biolinkrs 深靛蓝动态声波遥测条 + 2×2 精致控制魔方（节点池 / 全号测 IP / 批量建号 / 素材画廊 + 快捷休眠）
 */
export const CakeTurntableHero: React.FC<CakeTurntableHeroProps> = ({
  accounts,
  focusedAccount,
  focusedIndex,
  manualProxies,
  museTaskStates,
  duplicateNodes,
  probingIp,
  batchTestingIp,
  nodeCount,
  assetCount,
  awakeCount,
  activeDownloadingCount,
  engineRunning,
  onFocusAccount,
  onLaunchAccount,
  onPopOutAccount,
  onEditAccount,
  onTestExitIp,
  onHibernateAccount,
  onOpenNodePool,
  onRestartEngine,
  onBatchTestIp,
  onOpenBatchAccounts,
  onOpenLibrary,
  onOpenDownloads,
  onHibernateIdle,
}) => {
  const stageRef = useRef<HTMLDivElement | null>(null);
  const [copiedSeed, setCopiedSeed] = useState(false);
  const [slideDir, setSlideDir] = useState<'next' | 'prev' | null>(null);
  const prevIdxRef = useRef(focusedIndex);
  const wheelLockRef = useRef(0);

  // Parallax for center portal
  const portalRef = useRef<HTMLDivElement | null>(null);
  const pRef = useRef({ tx: 0, ty: 0, cx: 0, cy: 0, raf: 0, hovering: false });

  useEffect(() => {
    if (prevIdxRef.current !== focusedIndex) {
      const len = accounts.length;
      const forwardDist = (focusedIndex - prevIdxRef.current + len) % len;
      setSlideDir(forwardDist <= len / 2 ? 'next' : 'prev');
      prevIdxRef.current = focusedIndex;
    }
  }, [focusedIndex, accounts.length]);

  useEffect(() => {
    setCopiedSeed(false);
  }, [focusedAccount.id]);

  useEffect(() => {
    const p = pRef.current;
    return () => {
      if (p.raf) window.cancelAnimationFrame(p.raf);
    };
  }, []);

  const startParallax = () => {
    const p = pRef.current;
    if (p.raf) return;
    const tick = () => {
      const el = portalRef.current;
      if (!el) {
        p.raf = 0;
        return;
      }
      p.cx += (p.tx - p.cx) * 0.12;
      p.cy += (p.ty - p.cy) * 0.12;
      el.style.setProperty('--px', `${p.cx.toFixed(2)}px`);
      el.style.setProperty('--py', `${p.cy.toFixed(2)}px`);
      el.style.setProperty('--rx', `${(-p.cy * 0.55).toFixed(2)}deg`);
      el.style.setProperty('--ry', `${(p.cx * 0.65).toFixed(2)}deg`);
      if (Math.abs(p.tx - p.cx) > 0.05 || Math.abs(p.ty - p.cy) > 0.05 || p.hovering) {
        p.raf = window.requestAnimationFrame(tick);
      } else {
        p.raf = 0;
      }
    };
    p.raf = window.requestAnimationFrame(tick);
  };

  const handlePortalMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / rect.width - 0.5;
    const ny = (e.clientY - rect.top) / rect.height - 0.5;
    pRef.current.hovering = true;
    pRef.current.tx = nx * 18;
    pRef.current.ty = ny * 14;
    startParallax();
  };

  const handlePortalLeave = () => {
    pRef.current.hovering = false;
    pRef.current.tx = 0;
    pRef.current.ty = 0;
    startParallax();
  };

  const total = accounts.length;
  const prevIdx = total > 1 ? (focusedIndex - 1 + total) % total : -1;
  const nextIdx = total > 1 ? (focusedIndex + 1) % total : -1;
  const prevAcc = prevIdx >= 0 ? accounts[prevIdx] : null;
  const nextAcc = nextIdx >= 0 && nextIdx !== prevIdx ? accounts[nextIdx] : null;

  const artwork = resolveStudioArtwork(focusedAccount.colorTag, focusedIndex);
  const prevArt = prevAcc ? resolveStudioArtwork(prevAcc.colorTag, prevIdx) : null;
  const nextArt = nextAcc ? resolveStudioArtwork(nextAcc.colorTag, nextIdx) : null;

  const glyph = getAccountShortGlyph(focusedAccount.name);
  const nodeLabel = formatAccountNodeLabel(focusedAccount, manualProxies);
  const isOnline = focusedAccount.runtimeState !== 'hibernated';
  const taskState = museTaskStates?.[focusedAccount.id];
  const isWorking = taskState?.phase === 'working';
  const hasUnreadComplete = (taskState?.unreadCompletedCount ?? 0) > 0;
  const isDupe = Boolean(
    focusedAccount.proxyMode === 'node' &&
      focusedAccount.boundNodeName &&
      duplicateNodes[focusedAccount.boundNodeName],
  );
  const chipLabel =
    focusedAccount.fingerprint.webglRenderer.match(/Apple M[^,)]+/)?.[0] ?? 'Apple Metal';

  const orbitPrimary = isDupe
    ? '#EC5278'
    : isWorking
      ? '#F59E0B'
      : hasUnreadComplete
        ? '#EC5278'
        : isOnline
          ? '#2BBFA3'
          : artwork.orbitPrimary;

  const stepFocus = (delta: number) => {
    if (total <= 1) return;
    const target = accounts[(focusedIndex + delta + total) % total];
    if (target) onFocusAccount(target.id);
  };

  const handleTurntableWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (total <= 1) return;
    const now = performance.now();
    if (now - wheelLockRef.current < 260) return;
    const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
    if (Math.abs(delta) < 16) return;
    wheelLockRef.current = now;
    stepFocus(delta > 0 ? 1 : -1);
  };

  const handleCopySeed = () => {
    const text = `#${focusedAccount.fingerprint.seed.slice(0, 8)}`;
    void navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedSeed(true);
    window.setTimeout(() => setCopiedSeed(false), 1500);
  };

  return (
    <section
      ref={stageRef}
      className="turntable-hero-shell app-no-drag shrink-0 overflow-hidden px-5 py-4 grid grid-cols-[minmax(250px,1.05fr)_minmax(310px,1.25fr)_minmax(260px,1fr)] gap-4 items-stretch"
    >
      {/* Dynamic Cake Couch Sculptural Rotating Blob Inside Hero Stage */}
      <div
        aria-hidden="true"
        className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 w-[360px] h-[360px] z-0 transition-all duration-700 ease-[cubic-bezier(0.22,1.1,0.36,1)]"
        style={{
          background: artwork.morphPrimary,
          borderRadius: artwork.morphRadius,
          transform: `translate(-50%, -50%) rotate(${artwork.morphRotation}deg) scale(1.12)`,
        }}
      />

      {/* ==================== ZONE 1 (LEFT): EDITORIAL IDENTITY + ACTIONS ==================== */}
      <div className="relative z-10 flex flex-col justify-between gap-3 min-w-0">
        {/* Top Row: Oversized Odometer Index + Live Status Cutout Pill */}
        <div className="flex items-start justify-between gap-2">
          <div className="flex items-baseline gap-2.5 min-w-0">
            <OdometerNumber
              value={glyph}
              className="font-display text-[46px] font-extrabold tracking-[-0.05em] text-[#1A1B2E] leading-none"
            />
            <div className="min-w-0">
              <div className="font-display text-[20px] font-extrabold tracking-[-0.025em] text-[#1A1B2E] truncate leading-tight">
                {focusedAccount.name}
              </div>
              <div className="flex items-center gap-1.5 mt-1 flex-wrap">
                <span className="inline-flex items-center gap-1 px-2.5 py-[2.5px] rounded-full bg-white/92 border border-white text-[#1A1B2E] text-[11px] font-extrabold shadow-2xs">
                  {nodeLabel.withFlag}
                </span>
                <span
                  className={`inline-flex items-center gap-1 px-2.5 py-[2.5px] rounded-full text-[10.5px] font-extrabold ${
                    probingIp
                      ? 'bg-[#ECE9FF] text-[#594AE0]'
                      : hasUnreadComplete
                        ? 'bg-[#FFE6EE] text-[#C93352]'
                        : isWorking
                          ? 'bg-[#FFF4DF] text-[#B86812]'
                          : isDupe
                            ? 'bg-[#FFE6EE] text-[#C93352]'
                            : isOnline
                              ? 'bg-[#DEF6F0] text-[#0E7D67]'
                              : 'bg-white/80 text-[#6C7290]'
                  }`}
                >
                  <span
                    className={`w-1.5 h-1.5 rounded-full ${
                      probingIp
                        ? 'bg-[#6E5FF2]'
                        : hasUnreadComplete
                          ? 'bg-[#EC5278]'
                          : isWorking
                            ? 'bg-[#E5932A] muse-work-dot'
                            : isDupe
                              ? 'bg-[#EC5278]'
                              : isOnline
                                ? 'bg-[#17B897]'
                                : 'bg-[#9CA1BC]'
                    }`}
                  />
                  {probingIp
                    ? '探测出口中'
                    : hasUnreadComplete
                      ? '新成片已完成'
                      : isWorking
                        ? taskState?.statusText || 'Muse 生成中'
                        : isDupe
                          ? '节点冲突'
                          : focusedAccount.runtimeState === 'popped_out'
                            ? '独立窗口'
                            : isOnline
                              ? '在线运行'
                              : '隔离待唤醒'}
                </span>
              </div>
            </div>
          </div>
        </div>

        {/* Middle: Clean Hardware & Exit IP Spec Strip */}
        <div className="rounded-[18px] bg-white/74 backdrop-blur-md border border-white/95 px-3.5 py-2.5 space-y-1 shadow-2xs">
          <div className="flex items-center justify-between gap-2 text-[11.5px]">
            <span className="font-mono font-bold text-[#1A1B2E] truncate tabular-nums">
              {focusedAccount.lastExitIp ||
                (focusedAccount.proxyMode === 'system' ? '本机直连' : '尚未探测出口 IP')}
            </span>
            <span className="text-[10.5px] font-semibold text-[#6C7290] shrink-0">
              {focusedAccount.lastExitTimezone || '自动对齐时区'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 text-[10.5px] text-[#6C7290] font-medium">
            <span className="truncate">
              {chipLabel} · {focusedAccount.fingerprint.hardwareConcurrency} 核独立指纹
            </span>
            <button
              type="button"
              onClick={handleCopySeed}
              title="点击复制该账号硬件指纹种子"
              className="font-mono font-bold text-[#594AE0] hover:underline shrink-0 tabular-nums"
            >
              {copiedSeed ? '✓ 已复制' : `#${focusedAccount.fingerprint.seed.slice(0, 6)}`}
            </button>
          </div>
        </div>

        {/* Bottom: Groceria-Inspired Primary Iris Launch Pill + Tactile Circular Action Orbs */}
        <div className="flex items-center gap-2">
          <MagneticButton
            type="button"
            pull={5}
            specular
            onClick={() => onLaunchAccount(focusedAccount.id)}
            className="spotlight-launch-btn btn-iris-pill group flex-1 h-[42px] pl-4 pr-1.5 rounded-full text-[13px] font-extrabold flex items-center justify-between gap-2 min-w-0"
          >
            <span className="truncate">进入创作窗口</span>
            <span className="w-7 h-7 rounded-full bg-white/95 text-[#594AE0] flex items-center justify-center shrink-0 transition-transform duration-300 group-hover:translate-x-0.5 group-hover:-translate-y-0.5">
              <ArrowUpRight className="w-4 h-4 stroke-[2.6]" />
            </span>
          </MagneticButton>

          <button
            type="button"
            onClick={() => onPopOutAccount(focusedAccount.id)}
            title="无刷新弹出独立窗口"
            className="spotlight-orb-btn w-9 h-9 rounded-full bg-white/90 hover:bg-[#6E5FF2] text-[#37336D] hover:text-white border border-white shadow-xs flex items-center justify-center shrink-0"
          >
            <ExternalLink className="w-3.5 h-3.5 stroke-[2.2]" />
          </button>
          <button
            type="button"
            onClick={() => onEditAccount(focusedAccount)}
            title="编辑节点与硬件指纹"
            className="spotlight-orb-btn w-9 h-9 rounded-full bg-white/90 hover:bg-[#6E5FF2] text-[#37336D] hover:text-white border border-white shadow-xs flex items-center justify-center shrink-0"
          >
            <Pencil className="w-3.5 h-3.5 stroke-[2.2]" />
          </button>
          {focusedAccount.proxyMode !== 'system' && (
            <button
              type="button"
              disabled={probingIp}
              onClick={() => onTestExitIp(focusedAccount.id)}
              title="探测出口 IP 并同步时区"
              className="spotlight-orb-btn w-9 h-9 rounded-full bg-white/90 hover:bg-[#17B897] text-[#128A72] hover:text-white border border-white shadow-xs flex items-center justify-center shrink-0 disabled:opacity-50"
            >
              {probingIp ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Globe className="w-3.5 h-3.5 stroke-[2.2]" />
              )}
            </button>
          )}
          {isOnline && (
            <button
              type="button"
              onClick={() => onHibernateAccount(focusedAccount.id)}
              title="休眠释放内存（保留登录态）"
              className="spotlight-orb-btn w-9 h-9 rounded-full bg-white/90 hover:bg-[#EC5278] text-[#6C7290] hover:text-white border border-white shadow-xs flex items-center justify-center shrink-0"
            >
              <Power className="w-3.5 h-3.5 stroke-[2.2]" />
            </button>
          )}
        </div>
      </div>

      {/* ==================== ZONE 2 (CENTER): CAKE COUCH 3-PORTAL 3D TURNTABLE ==================== */}
      <div
        onWheel={handleTurntableWheel}
        className="relative z-10 flex items-center justify-center min-h-[218px] select-none"
      >
        {/* Left Neighbor Portal (Click to spin turntable backward!) */}
        {prevAcc && prevArt && (
          <button
            type="button"
            onClick={() => onFocusAccount(prevAcc.id)}
            title={`切换到 ${prevAcc.name}`}
            className="turntable-portal-side group absolute left-0 xl:left-2 top-1/2 -translate-y-1/2 z-[2] w-[96px] h-[116px] rounded-[28px] overflow-hidden border-[2.5px] border-white/90 shadow-[0_14px_28px_-14px_rgba(72,62,148,0.28)] opacity-76 -rotate-6 hover:-rotate-2 hover:scale-[1.06] cursor-pointer"
          >
            <img
              src={prevArt.spotlightImage}
              alt=""
              draggable={false}
              className="w-full h-full object-cover scale-105"
              style={{ objectPosition: prevArt.spotlightObjectPosition }}
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#1A1B2E]/65 via-transparent to-white/15" />
            <span className="absolute top-1.5 left-1.5 w-6 h-6 rounded-full bg-white/90 text-[#1A1B2E] text-[10px] font-extrabold flex items-center justify-center tabular-nums">
              {getAccountShortGlyph(prevAcc.name)}
            </span>
            <span className="absolute bottom-1.5 inset-x-1.5 text-[10px] font-bold text-white truncate text-center">
              {prevAcc.name}
            </span>
          </button>
        )}

        {/* Right Neighbor Portal (Click to spin turntable forward!) */}
        {nextAcc && nextArt && (
          <button
            type="button"
            onClick={() => onFocusAccount(nextAcc.id)}
            title={`切换到 ${nextAcc.name}`}
            className="turntable-portal-side group absolute right-0 xl:right-2 top-1/2 -translate-y-1/2 z-[2] w-[96px] h-[116px] rounded-[28px] overflow-hidden border-[2.5px] border-white/90 shadow-[0_14px_28px_-14px_rgba(72,62,148,0.28)] opacity-76 rotate-6 hover:rotate-2 hover:scale-[1.06] cursor-pointer"
          >
            <img
              src={nextArt.spotlightImage}
              alt=""
              draggable={false}
              className="w-full h-full object-cover scale-105"
              style={{ objectPosition: nextArt.spotlightObjectPosition }}
            />
            <div className="absolute inset-0 bg-gradient-to-t from-[#1A1B2E]/65 via-transparent to-white/15" />
            <span className="absolute top-1.5 right-1.5 w-6 h-6 rounded-full bg-white/90 text-[#1A1B2E] text-[10px] font-extrabold flex items-center justify-center tabular-nums">
              {getAccountShortGlyph(nextAcc.name)}
            </span>
            <span className="absolute bottom-1.5 inset-x-1.5 text-[10px] font-bold text-white truncate text-center">
              {nextAcc.name}
            </span>
          </button>
        )}

        {/* Center Main Sculpted Portal (3D Magnetic Tilt + Biolinkrs Iridescent Orbit Ring + Arc Transition!) */}
        <div
          ref={portalRef}
          key={focusedAccount.id}
          role="button"
          tabIndex={0}
          onClick={() => onLaunchAccount(focusedAccount.id)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onLaunchAccount(focusedAccount.id);
          }}
          onPointerMove={handlePortalMove}
          onPointerLeave={handlePortalLeave}
          title={`双击或点击进入 ${focusedAccount.name} 独立创作窗口`}
          className={`turntable-portal-center ${
            slideDir === 'next'
              ? 'turntable-slide-next'
              : slideDir === 'prev'
                ? 'turntable-slide-prev'
                : ''
          } relative z-[5] w-[198px] h-[198px] rounded-[54px] p-[5px] cursor-pointer ${
            probingIp ? 'orbit-mode-scan' : isWorking ? 'orbit-mode-work' : 'orbit-mode-live'
          }`}
          style={{
            background: `linear-gradient(135deg, ${orbitPrimary}, rgba(255,255,255,0.95) 48%, ${artwork.orbitSecondary})`,
            boxShadow: `0 26px 52px -18px ${artwork.focusGlow}, 0 0 0 4px rgba(255,255,255,0.85)`,
            transform:
              'perspective(900px) rotateX(var(--rx, 0deg)) rotateY(var(--ry, 0deg))',
          }}
        >
          <div className="relative w-full h-full rounded-[49px] overflow-hidden bg-[#1D1E32]">
            <img
              src={artwork.spotlightImage}
              alt=""
              draggable={false}
              className="absolute inset-[-7%] w-[114%] h-[114%] object-cover pointer-events-none select-none"
              style={{
                objectPosition: artwork.spotlightObjectPosition,
                transform: 'translate3d(var(--px, 0px), var(--py, 0px), 0) scale(1.06)',
              }}
            />
            <div
              className="absolute inset-0 pointer-events-none"
              style={{ background: artwork.spotlightGrade }}
            />

            {/* Precision Optical Orbital Ring */}
            <svg
              viewBox="0 0 220 220"
              className="absolute inset-0 w-full h-full pointer-events-none opacity-90"
              fill="none"
              aria-hidden="true"
            >
              <g className="orbit-dial-spin" style={{ transformOrigin: '110px 110px' }}>
                <circle
                  cx="110"
                  cy="110"
                  r="88"
                  stroke="rgba(255,255,255,0.28)"
                  strokeWidth="1"
                  strokeDasharray="3 8"
                />
              </g>
              <g transform="translate(110 110) rotate(-22)">
                <ellipse cx="0" cy="0" rx="84" ry="28" stroke="rgba(255,255,255,0.24)" strokeWidth="1" />
                <ellipse
                  cx="0"
                  cy="0"
                  rx="84"
                  ry="28"
                  stroke={orbitPrimary}
                  strokeWidth="2.2"
                  strokeLinecap="round"
                  strokeDasharray="76 320"
                  className="orbit-stream-a"
                />
              </g>
            </svg>

            {/* Optical Radar Sonar Cone + Concentric Pulse Rings When Probing IP */}
            {(probingIp || batchTestingIp) && (
              <div aria-hidden="true" className="pointer-events-none absolute inset-0 z-[4]">
                <span className="radar-sweep-cone absolute inset-[-20%] rounded-full opacity-80" />
                <span className="radar-pulse-ring" />
                <span className="radar-pulse-ring radar-pulse-ring-b" />
              </div>
            )}

            {/* Unread Completion Checkmark Orb */}
            {hasUnreadComplete && (
              <span
                className="absolute top-3 right-3 z-10 min-w-[24px] h-[24px] px-1.5 rounded-full text-white text-[10.5px] font-extrabold flex items-center justify-center border-2 border-white shadow-md tabular-nums"
                style={{ background: 'linear-gradient(135deg, #FB7185 0%, #E11D48 100%)' }}
              >
                {(taskState?.unreadCompletedCount ?? 1) === 1 ? (
                  <Check className="w-3 h-3 stroke-[3.2]" />
                ) : (
                  taskState?.unreadCompletedCount
                )}
              </span>
            )}
          </div>
        </div>

        {/* Crisp Turntable Step Controls Floating Bottom-Center */}
        {total > 1 && (
          <div className="absolute -bottom-0.5 left-1/2 -translate-x-1/2 z-[8] inline-flex items-center gap-1.5 px-2 py-1 rounded-full bg-white/92 backdrop-blur-xl border border-white shadow-[0_8px_20px_-8px_rgba(72,62,148,0.28)]">
            <button
              type="button"
              onClick={() => stepFocus(-1)}
              title="上一个账号 (←)"
              className="w-6 h-6 rounded-full hover:bg-[#ECE9FF] text-[#37336D] flex items-center justify-center transition"
            >
              <ChevronLeft className="w-3.5 h-3.5 stroke-[2.4]" />
            </button>
            <span className="text-[10.5px] font-extrabold text-[#594AE0] tabular-nums px-1">
              {focusedIndex + 1} / {total}
            </span>
            <button
              type="button"
              onClick={() => stepFocus(1)}
              title="下一个账号 (→)"
              className="w-6 h-6 rounded-full hover:bg-[#ECE9FF] text-[#37336D] flex items-center justify-center transition"
            >
              <ChevronRight className="w-3.5 h-3.5 stroke-[2.4]" />
            </button>
          </div>
        )}
      </div>

      {/* ==================== ZONE 3 (RIGHT): BIOLINKRS WAVEFORM + SCULPTED COMMAND BENTO ==================== */}
      <div className="relative z-10 flex flex-col justify-between gap-2.5 min-w-0">
        {/* Biolinkrs Dark-Indigo Live Telemetry & Waveform Bar */}
        <div className="rounded-[20px] px-3.5 py-2.5 bg-[#1B1C33] text-white flex items-center justify-between gap-2.5 shadow-[0_14px_28px_-14px_rgba(26,27,46,0.55)]">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="flex items-center gap-[2.5px] h-5 shrink-0" aria-hidden="true">
              {WAVEFORM_HEIGHTS.map((h, i) => (
                <span
                  key={i}
                  className={`aura-eq-bar ${probingIp || batchTestingIp || isWorking ? 'is-fast' : ''}`}
                  style={{
                    height: `${Math.max(5, Math.round(h * 0.2))}px`,
                    background: i % 3 === 0 ? '#8B7BFF' : '#2EC9A7',
                    animationDelay: `${(i * 0.075).toFixed(2)}s`,
                  }}
                />
              ))}
            </div>
            <div className="flex items-baseline gap-1 font-mono text-[13px] font-extrabold shrink-0">
              {focusedAccount.lastLatencyMs ? (
                <>
                  <OdometerNumber value={focusedAccount.lastLatencyMs} className="text-[#6EE7B7]" />
                  <span className="text-[10px] text-white/60">ms</span>
                </>
              ) : (
                <span className="text-[11px] text-white/70">待测速</span>
              )}
            </div>
          </div>

          <MagneticButton
            type="button"
            pull={3.5}
            specular
            disabled={batchTestingIp}
            onClick={onBatchTestIp}
            className="h-7 px-2.5 rounded-full bg-white/12 hover:bg-[#6E5FF2] border border-white/15 text-[10.5px] font-bold text-white flex items-center gap-1 transition shrink-0 disabled:opacity-50"
            title="一键并发核验全部账号出口 IP 与时区"
          >
            {batchTestingIp ? (
              <Loader2 className="w-3 h-3 animate-spin text-[#6EE7B7]" />
            ) : (
              <Globe className="w-3 h-3 text-[#6EE7B7]" />
            )}
            <span>{batchTestingIp ? '探测中' : '全号测 IP'}</span>
          </MagneticButton>
        </div>

        {/* 2×2 Sculpted Studio Command Bento (Replaces Old Bottom Floating Dock!) */}
        <div className="grid grid-cols-2 gap-2 flex-1">
          <KineticCard maxTilt={5.5} className="studio-cmd-tile">
            <button
              type="button"
              onClick={engineRunning ? onOpenNodePool : onRestartEngine}
              className="relative z-10 w-full h-full px-3 py-2.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div className="flex items-center justify-between">
                <span className="w-7 h-7 rounded-[10px] bg-[#ECE9FF] text-[#594AE0] flex items-center justify-center">
                  <Server className="w-3.5 h-3.5 stroke-[2.2]" />
                </span>
                <span
                  className="w-2 h-2 rounded-full"
                  style={{
                    backgroundColor: engineRunning ? '#17B897' : '#EC5278',
                    boxShadow: engineRunning
                      ? '0 0 7px rgba(23,184,151,0.65)'
                      : '0 0 7px rgba(236,82,120,0.7)',
                  }}
                />
              </div>
              <div className="mt-1.5">
                <div className="text-[12px] font-extrabold text-[#1A1B2E] tabular-nums">
                  {engineRunning ? `节点池 · ${nodeCount}` : '重启引擎'}
                </div>
                <div className="text-[10px] text-[#767B98] truncate">多订阅热切换</div>
              </div>
            </button>
          </KineticCard>

          <KineticCard maxTilt={5.5} className="studio-cmd-tile">
            <button
              type="button"
              onClick={onOpenBatchAccounts}
              className="relative z-10 w-full h-full px-3 py-2.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div className="flex items-center justify-between">
                <span className="w-7 h-7 rounded-[10px] bg-[#DEF6F0] text-[#0E7D67] flex items-center justify-center">
                  <Layers className="w-3.5 h-3.5 stroke-[2.2]" />
                </span>
                <span className="text-[10px] font-extrabold text-[#128A72]">AUTO</span>
              </div>
              <div className="mt-1.5">
                <div className="text-[12px] font-extrabold text-[#1A1B2E]">批量建号</div>
                <div className="text-[10px] text-[#767B98] truncate">自动错开节点</div>
              </div>
            </button>
          </KineticCard>

          <KineticCard maxTilt={5.5} className="studio-cmd-tile">
            <button
              type="button"
              onClick={onOpenLibrary}
              className="relative z-10 w-full h-full px-3 py-2.5 text-left flex flex-col justify-between cursor-pointer"
            >
              <div className="flex items-center justify-between">
                <span className="w-7 h-7 rounded-[10px] bg-[#FFF4DF] text-[#C26D10] flex items-center justify-center">
                  <Images className="w-3.5 h-3.5 stroke-[2.2]" />
                </span>
                <span className="text-[11px] font-extrabold text-[#1A1B2E] tabular-nums">
                  {assetCount}
                </span>
              </div>
              <div className="mt-1.5">
                <div className="text-[12px] font-extrabold text-[#1A1B2E]">素材画廊</div>
                <div className="text-[10px] text-[#767B98] truncate">成片归档导出</div>
              </div>
            </button>
          </KineticCard>

          <div className="flex flex-col gap-1.5">
            <KineticCard maxTilt={4} className="studio-cmd-tile flex-1">
              <button
                type="button"
                onClick={onOpenDownloads}
                className="relative z-10 w-full h-full px-3 py-1.5 flex items-center justify-between gap-1.5 cursor-pointer"
              >
                <span className="flex items-center gap-1.5 text-[11.5px] font-extrabold text-[#1A1B2E]">
                  <Download className="w-3.5 h-3.5 text-[#594AE0]" />
                  下载队列
                </span>
                {activeDownloadingCount > 0 ? (
                  <span className="px-1.5 py-[1px] rounded-full bg-[#6E5FF2] text-white text-[10px] font-extrabold tabular-nums">
                    {activeDownloadingCount}
                  </span>
                ) : (
                  <span className="text-[10px] text-[#8A8FA9]">空闲</span>
                )}
              </button>
            </KineticCard>

            <KineticCard maxTilt={4} className="studio-cmd-tile flex-1">
              <button
                type="button"
                disabled={awakeCount === 0}
                onClick={onHibernateIdle}
                className="relative z-10 w-full h-full px-3 py-1.5 flex items-center justify-between gap-1.5 disabled:opacity-45 cursor-pointer"
                title="一键休眠当前闲置账号释放内存（保留登录态）"
              >
                <span className="flex items-center gap-1.5 text-[11.5px] font-extrabold text-[#494E69]">
                  <Moon className="w-3.5 h-3.5 text-[#767B98]" />
                  休眠闲置
                </span>
                <span className="text-[10px] font-bold text-[#128A72] tabular-nums">
                  {awakeCount} 在线
                </span>
              </button>
            </KineticCard>
          </div>
        </div>
      </div>
    </section>
  );
};
