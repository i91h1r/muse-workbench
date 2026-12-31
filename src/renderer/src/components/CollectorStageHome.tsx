import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  ExternalLink,
  FolderOpen,
  LayoutGrid,
  List,
  MailPlus,
  Pencil,
  Plus,
  Server,
  Sparkles,
} from 'lucide-react';
import {
  formatQuotaLimitBadge,
  formatQuotaResetCountdown,
  summarizeMuseQuota,
  type AccountPoolMemberStatus,
  type MuseQuotaSnapshot,
} from '../../../shared/museQuota';
import type {
  AccountMuseTaskState,
  AccountRecord,
  ManualProxyRecord,
} from '../../../shared/types';
import { formatAccountNodeLabel, type FormattedNodeLabel } from '../../../shared/nodeDisplay';
import { getAccountShortGlyph } from '../utils/pastelPalette';
import {
  crystalWelcome,
  museSculptureHero,
  proxyPrism,
  resolveStudioArtwork,
} from '../utils/studioArtworks';
import { CakeTurntableHero } from './CakeTurntableHero';
import { ChannelToken } from './ChannelToken';
import { ElasticTabStrip } from './ElasticTabStrip';
import { KineticCard } from './KineticCard';

interface DuplicateEntry {
  nodeName: string;
  shortLabel: FormattedNodeLabel;
  accounts: AccountRecord[];
}

interface CollectorStageHomeProps {
  accounts: AccountRecord[];
  filteredAccounts: AccountRecord[];
  manualProxies?: ManualProxyRecord[];
  museTaskStates?: Record<string, AccountMuseTaskState>;
  museQuotas?: Record<string, MuseQuotaSnapshot>;
  globalPoolMembers?: Record<string, AccountPoolMemberStatus>;
  duplicateNodes: Record<string, string[]>;
  duplicateEntries: DuplicateEntry[];
  groups: string[];
  activeGroupTab: string;
  awakeCount: number;
  nodeCount: number;
  assetCount: number;
  activeDownloadingCount: number;
  engineRunning: boolean;
  probingIp: boolean;
  batchTestingIp: boolean;
  focusedAccountId: string | null;
  onFocusAccount: (accountId: string) => void;
  onChangeGroupTab: (tab: string) => void;
  onLaunchAccount: (accountId: string) => void;
  onPopOutAccount: (accountId: string) => void;
  onEditAccount: (account: AccountRecord) => void;
  onCreateAccount: () => void;
  onTestExitIp: (accountId: string) => void;
  onHibernateAccount: (accountId: string) => void;
  onOpenNodePool: () => void;
  onRestartEngine: () => void;
  onBatchTestIp: () => void;
  onOpenBatchAccounts: () => void;
  onOpenOtpImport?: () => void;
  onOpenAccountPool?: () => void;
  onOpenBatchDownloadDir: () => void;
  onOpenLibrary: () => void;
  onOpenDownloads: () => void;
  onHibernateIdle: () => void;
}

/**
 * 全新「空气琉璃 · 全宽双层建筑舞台」创作首页：
 * - 上半部：全宽 Cake Couch 3D 弧线旋转舞台（左大号滚轮身份 / 中三视窗旋转焦点 / 右 Biolinkrs 声波条与 2×2 控制魔方）
 * - 下半部：全宽 FINNOVA 淡紫薄荷下沉玻璃工作舱 + 居中雾白双凹反切标签坞 + 多列雕塑账号卡片墙（支持网格/轨道一键切换）
 */
export const CollectorStageHome: React.FC<CollectorStageHomeProps> = ({
  accounts,
  filteredAccounts,
  manualProxies,
  museTaskStates,
  museQuotas,
  globalPoolMembers,
  duplicateNodes,
  duplicateEntries,
  groups,
  activeGroupTab,
  awakeCount,
  nodeCount,
  assetCount,
  activeDownloadingCount,
  engineRunning,
  probingIp,
  batchTestingIp,
  focusedAccountId,
  onFocusAccount,
  onChangeGroupTab,
  onLaunchAccount,
  onPopOutAccount,
  onEditAccount,
  onCreateAccount,
  onTestExitIp,
  onHibernateAccount,
  onOpenNodePool,
  onRestartEngine,
  onBatchTestIp,
  onOpenBatchAccounts,
  onOpenOtpImport,
  onOpenAccountPool,
  onOpenBatchDownloadDir,
  onOpenLibrary,
  onOpenDownloads,
  onHibernateIdle,
}) => {
  const [deckLayout, setDeckLayout] = useState<'bento' | 'rows'>('bento');

  const focusedAccount = useMemo(() => {
    if (accounts.length === 0) return null;
    if (focusedAccountId) {
      const exact = accounts.find((a) => a.id === focusedAccountId);
      if (exact) return exact;
    }
    const firstOnline = accounts.find((a) => a.runtimeState !== 'hibernated');
    return firstOnline ?? accounts[0] ?? null;
  }, [accounts, focusedAccountId]);

  const focusedAccountIndex = useMemo(() => {
    if (!focusedAccount) return 0;
    const idx = accounts.findIndex((a) => a.id === focusedAccount.id);
    return idx >= 0 ? idx : 0;
  }, [accounts, focusedAccount]);

  const focusedArtwork = useMemo(
    () => resolveStudioArtwork(focusedAccount?.colorTag, focusedAccountIndex),
    [focusedAccount?.colorTag, focusedAccountIndex],
  );

  const groupTabItems = useMemo(
    () => [
      { id: 'ALL', label: `全部 ${accounts.length}` },
      { id: '__ONLINE__', label: `运行中 ${awakeCount}` },
      ...groups.map((grp) => ({ id: grp, label: grp })),
    ],
    [accounts.length, awakeCount, groups],
  );

  // Keyboard stage navigation (←/→/↑/↓ spins the Cake Couch turntable & moves focus, Enter launches)
  useEffect(() => {
    if (filteredAccounts.length === 0) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      if (e.metaKey || e.ctrlKey || e.altKey) return;

      if (
        e.key === 'ArrowRight' ||
        e.key === 'ArrowDown' ||
        e.key === 'ArrowLeft' ||
        e.key === 'ArrowUp'
      ) {
        e.preventDefault();
        const currIdx = focusedAccount
          ? filteredAccounts.findIndex((a) => a.id === focusedAccount.id)
          : -1;
        const delta = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : -1;
        const nextIdx =
          currIdx === -1
            ? 0
            : (currIdx + delta + filteredAccounts.length) % filteredAccounts.length;
        const nextAcc = filteredAccounts[nextIdx];
        if (nextAcc) onFocusAccount(nextAcc.id);
      } else if (e.key === 'Enter' && focusedAccount && tag !== 'BUTTON') {
        onLaunchAccount(focusedAccount.id);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [filteredAccounts, focusedAccount, onFocusAccount, onLaunchAccount]);

  const hasAnyAccounts = accounts.length > 0;

  return (
    <div className="relative flex-1 min-w-0 h-full overflow-hidden flex flex-col">
      {/* Whole-Stage Cake Couch Morphing Ambient Aura */}
      <div
        aria-hidden="true"
        className="aura-morph-backdrop"
        style={{
          background: focusedArtwork.morphPrimary,
          borderRadius: focusedArtwork.morphRadius,
          transform: `rotate(${focusedArtwork.morphRotation}deg) scale(1.08)`,
        }}
      />
      <div
        aria-hidden="true"
        className="aura-morph-backdrop-secondary"
        style={{
          background: focusedArtwork.morphSecondary,
          borderRadius: focusedArtwork.morphRadius,
          transform: `rotate(${-focusedArtwork.morphRotation * 0.72}deg) scale(1)`,
        }}
      />

      {/* Full-Width Stacked Architecture */}
      <div className="relative z-10 flex-1 min-h-0 px-6 pt-3.5 pb-5 flex flex-col gap-4 overflow-hidden">
        {!hasAnyAccounts ? (
          /* Sculpted Full-Width Horizontal Onboarding Stage */
          <div className="flex-1 flex flex-col justify-center gap-5 max-w-[920px] mx-auto w-full app-drag">
            <div className="space-y-1.5 text-center">
              <h1 className="font-display text-[28px] font-extrabold tracking-[-0.03em] text-[#1A1B2E]">
                欢迎来到 Muse 创作舞台
              </h1>
              <p className="text-[13px] text-[#5D627E]">
                两步开启多账号独立隔离舱，每个账号独享海外节点、时区语言与硬件指纹。
              </p>
            </div>

            <div className="grid grid-cols-2 gap-5">
              <button
                type="button"
                onClick={onOpenNodePool}
                className="holo-fan-card app-no-drag group relative h-[280px] rounded-[28px] overflow-hidden border-[3px] border-white p-6 text-left flex flex-col justify-between shadow-[0_22px_46px_-18px_rgba(92,78,220,0.28)]"
              >
                <img
                  src={proxyPrism}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover scale-105 group-hover:scale-110 transition-transform duration-500 ease-out"
                />
                <div
                  className="absolute inset-0"
                  style={{
                    background:
                      'linear-gradient(155deg, rgba(110,95,242,0.34) 0%, rgba(46,201,167,0.24) 48%, rgba(24,25,46,0.84) 100%)',
                  }}
                />
                <div className="relative z-10 flex items-center justify-between">
                  <span className="px-3 py-1 rounded-full bg-white/92 text-[#1A1B2E] text-[11px] font-extrabold">
                    第 1 步
                  </span>
                  <span className="px-3 py-1 rounded-full bg-[#1A1B2E]/72 backdrop-blur-md text-white text-[11px] font-bold tabular-nums">
                    {nodeCount} 个节点
                  </span>
                </div>
                <div className="relative z-10 space-y-1.5 text-white">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-white/82">
                    <Server className="w-3.5 h-3.5" /> 多订阅叠加节点池
                  </div>
                  <div className="font-display text-[21px] font-extrabold tracking-[-0.02em]">
                    导入代理订阅或 YAML
                  </div>
                  <p className="text-[12px] text-white/80 leading-relaxed">
                    支持多条 Clash / v2rayN 订阅链接叠加管理，按账号独立槽位热切换。
                  </p>
                </div>
              </button>

              <button
                type="button"
                onClick={onCreateAccount}
                className="holo-fan-card app-no-drag group relative h-[280px] rounded-[28px] overflow-hidden border-[3px] border-white p-6 text-left flex flex-col justify-between shadow-[0_22px_46px_-18px_rgba(43,191,163,0.26)]"
              >
                <img
                  src={crystalWelcome}
                  alt=""
                  className="absolute inset-0 w-full h-full object-cover scale-105 group-hover:scale-110 transition-transform duration-500 ease-out"
                />
                <div
                  className="absolute inset-0"
                  style={{
                    background:
                      'linear-gradient(155deg, rgba(43,191,163,0.34) 0%, rgba(110,95,242,0.24) 48%, rgba(24,25,46,0.84) 100%)',
                  }}
                />
                <div className="relative z-10 flex items-center justify-between">
                  <span className="px-3 py-1 rounded-full bg-white/92 text-[#1A1B2E] text-[11px] font-extrabold">
                    第 2 步
                  </span>
                  <span className="px-3 py-1 rounded-full bg-[#17B897]/90 text-white text-[11px] font-bold flex items-center gap-1">
                    <Sparkles className="w-3 h-3" /> 极致隔离
                  </span>
                </div>
                <div className="relative z-10 space-y-1.5 text-white">
                  <div className="flex items-center gap-1.5 text-[11.5px] font-semibold text-white/82">
                    <Plus className="w-3.5 h-3.5" /> 独立缓存 · 独立硬件指纹
                  </div>
                  <div className="font-display text-[21px] font-extrabold tracking-[-0.02em]">
                    创建首个隔离账号
                  </div>
                  <p className="text-[12px] text-white/80 leading-relaxed">
                    自动对齐出口 IP 时区与语言，彻底隔离 Cookie、Canvas 与 WebGL 指纹。
                  </p>
                </div>
              </button>
            </div>
          </div>
        ) : (
          <>
            {/* UPPER STAGE: Full-Width Cake Couch 3D Orbital Turntable Hero */}
            {focusedAccount && (
              <CakeTurntableHero
                accounts={accounts}
                focusedAccount={focusedAccount}
                focusedIndex={focusedAccountIndex}
                manualProxies={manualProxies}
                museTaskStates={museTaskStates}
                duplicateNodes={duplicateNodes}
                probingIp={probingIp}
                batchTestingIp={batchTestingIp}
                nodeCount={nodeCount}
                assetCount={assetCount}
                awakeCount={awakeCount}
                activeDownloadingCount={activeDownloadingCount}
                engineRunning={engineRunning}
                onFocusAccount={onFocusAccount}
                onLaunchAccount={onLaunchAccount}
                onPopOutAccount={onPopOutAccount}
                onEditAccount={onEditAccount}
                onTestExitIp={onTestExitIp}
                onHibernateAccount={onHibernateAccount}
                onOpenNodePool={onOpenNodePool}
                onRestartEngine={onRestartEngine}
                onBatchTestIp={onBatchTestIp}
                onOpenBatchAccounts={onOpenBatchAccounts}
                onOpenLibrary={onOpenLibrary}
                onOpenDownloads={onOpenDownloads}
                onHibernateIdle={onHibernateIdle}
              />
            )}

            {/* LOWER STAGE: Full-Width FINNOVA Sunken Lavender-Mint Deck + Centered Inverted Curved-Notch Tab Bay */}
            <section className="aura-sunken-deck app-no-drag flex-1 min-h-0 px-4 pb-3.5 pt-0 flex flex-col overflow-hidden">
              {/* Top Architectural Header with Centered Inverted Cutout Bay */}
              <div className="relative grid grid-cols-[minmax(0,1fr)_minmax(0,auto)_auto] items-start gap-2 shrink-0 min-h-[44px]">
                {/* Left: Title + Inline Conflict Alert Pill */}
                <div className="pt-2.5 pl-1 flex items-center gap-2 min-w-0">
                  <h2 className="text-[14px] font-extrabold tracking-[-0.02em] text-[#1A1B2E] shrink-0">
                    隔离账号矩阵 ({filteredAccounts.length})
                  </h2>
                  {duplicateEntries.length > 0 && (
                    <button
                      type="button"
                      onClick={() => {
                        const firstAcc = duplicateEntries[0]?.accounts[0];
                        if (firstAcc) onEditAccount(firstAcc);
                      }}
                      title={`点击为冲突账号更换独立节点（${duplicateEntries
                        .map((e) => `${e.shortLabel.shortName}: ${e.accounts.map((a) => a.name).join('/')}`)
                        .join('；')}）`}
                      className="inline-flex items-center gap-1 px-2.5 py-[3px] rounded-full bg-[#FFE6EE] hover:bg-[#EC5278] text-[#B8204B] hover:text-white text-[10.5px] font-extrabold transition truncate max-w-[230px]"
                    >
                      <AlertTriangle className="w-3 h-3 shrink-0" />
                      <span className="truncate">
                        {duplicateEntries[0]?.shortLabel.withFlag} 撞节点（点击错开）
                      </span>
                    </button>
                  )}
                </div>

                {/* Center: FINNOVA Symmetrical Inverted Curved-Shoulder Cutout Tab Bay */}
                <div className="aura-inverted-notch max-w-[540px] overflow-x-auto no-scrollbar">
                  <ElasticTabStrip
                    activeId={activeGroupTab}
                    onChange={onChangeGroupTab}
                    items={groupTabItems}
                    className="bg-transparent p-[2px]"
                  />
                </div>

                {/* Right: OTP Import + Batch Download Dir + View Layout Switch */}
                <div className="pt-2 pr-0.5 flex items-center justify-end gap-1.5 shrink-0">
                  {onOpenOtpImport && (
                    <button
                      type="button"
                      onClick={onOpenOtpImport}
                      title="邮箱 OTP 批量自动导入并登录 Muse 账号"
                      className="h-[29px] px-2.5 rounded-full bg-white/80 hover:bg-[#6E5FF2] text-[#4C3CC8] hover:text-white border border-white text-[11px] font-extrabold inline-flex items-center gap-1 shadow-2xs transition"
                    >
                      <MailPlus className="w-3 h-3 stroke-[2.3]" />
                      <span>OTP 导入</span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={onOpenBatchDownloadDir}
                    title="批量给多个账号指定专属下载目录"
                    className="h-[29px] px-2.5 rounded-full bg-white/80 hover:bg-[#6E5FF2] text-[#4C3CC8] hover:text-white border border-white text-[11px] font-extrabold inline-flex items-center gap-1 shadow-2xs transition"
                  >
                    <FolderOpen className="w-3 h-3 stroke-[2.3]" />
                    <span>批量目录</span>
                  </button>
                  <div className="inline-flex items-center bg-white/75 border border-white rounded-full p-[2.5px] shadow-2xs">
                    <button
                      type="button"
                      onClick={() => setDeckLayout('bento')}
                      title="雕塑卡片墙视图"
                      className={`w-6 h-6 rounded-full flex items-center justify-center transition ${
                        deckLayout === 'bento'
                          ? 'bg-[#6E5FF2] text-white shadow-2xs'
                          : 'text-[#6C7290] hover:text-[#1A1B2E]'
                      }`}
                    >
                      <LayoutGrid className="w-3.5 h-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setDeckLayout('rows')}
                      title="紧凑通道视图"
                      className={`w-6 h-6 rounded-full flex items-center justify-center transition ${
                        deckLayout === 'rows'
                          ? 'bg-[#6E5FF2] text-white shadow-2xs'
                          : 'text-[#6C7290] hover:text-[#1A1B2E]'
                      }`}
                    >
                      <List className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              </div>

              {/* Deck Content: Multi-Column Sculpted Glass Account Bento Cards OR Compact Rows */}
              <div className="flex-1 min-h-0 overflow-y-auto mt-2.5 pr-1">
                {filteredAccounts.length === 0 ? (
                  <div className="h-full flex flex-col items-center justify-center py-8 text-[#6C7290] text-[12.5px] gap-2">
                    <span>当前筛选条件下没有匹配的隔离账号</span>
                    <button
                      type="button"
                      onClick={() => onChangeGroupTab('ALL')}
                      className="btn-ink-pill px-3.5 py-1.5 rounded-full text-[11.5px] font-bold"
                    >
                      显示全部账号
                    </button>
                  </div>
                ) : deckLayout === 'bento' ? (
                  <div
                    key={`bento:${activeGroupTab}`}
                    className="grid grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-3 pb-1"
                  >
                    {filteredAccounts.map((acc, cardIdx) => {
                      const globalIdx = Math.max(
                        0,
                        accounts.findIndex((item) => item.id === acc.id),
                      );
                      const artwork = resolveStudioArtwork(acc.colorTag, globalIdx);
                      const glyph = getAccountShortGlyph(acc.name);
                      const nodeLabel = formatAccountNodeLabel(acc, manualProxies);
                      const isFocused = focusedAccount?.id === acc.id;
                      const isOnline = acc.runtimeState !== 'hibernated';
                      const isDupe = Boolean(
                        acc.proxyMode === 'node' &&
                          acc.boundNodeName &&
                          duplicateNodes[acc.boundNodeName],
                      );
                      const hasProblem =
                        acc.healthStatus === 'node_missing' ||
                        acc.healthStatus === 'engine_down' ||
                        acc.healthStatus === 'decrypt_failed' ||
                        acc.healthStatus === 'error';
                      const taskState = museTaskStates?.[acc.id];
                      const isWorking = taskState?.phase === 'working';
                      const unreadCount = taskState?.unreadCompletedCount ?? 0;
                      const hasUnreadComplete = unreadCount > 0;
                      const quotaSnap = museQuotas?.[acc.id];
                      const quotaSummary = summarizeMuseQuota(quotaSnap);
                      const quotaReset = formatQuotaResetCountdown(quotaSummary.resetAtMs);
                      const poolMember = globalPoolMembers?.[acc.id];
                      const videoQuotaBadge = poolMember ? formatQuotaLimitBadge(poolMember) : null;

                      return (
                        <KineticCard
                          key={acc.id}
                          maxTilt={5.2}
                          conicActive={isFocused}
                          staggerIndex={cardIdx}
                          onClick={() => onFocusAccount(acc.id)}
                          onDoubleClick={() => onLaunchAccount(acc.id)}
                          className={`account-bento-tile group p-3.5 flex flex-col justify-between gap-2.5 cursor-pointer select-none ${
                            isFocused ? 'is-active' : ''
                          }`}
                        >
                          {/* Top: Optical Lens Token + Name/Region + Hover Actions */}
                          <div className="flex items-start justify-between gap-2">
                            <div className="flex items-center gap-2.5 min-w-0">
                              <ChannelToken
                                glyph={glyph}
                                artwork={artwork}
                                isFocused={isFocused}
                                isOnline={isOnline}
                                isPoppedOut={acc.runtimeState === 'popped_out'}
                                isDupe={isDupe}
                                hasProblem={hasProblem}
                                musePhase={taskState?.phase}
                                unreadCompletedCount={unreadCount}
                              />
                              <div className="min-w-0">
                                <div className="text-[13.5px] font-extrabold text-[#1A1B2E] truncate leading-tight">
                                  {acc.name}
                                </div>
                                <span
                                  title={nodeLabel.rawName}
                                  className="inline-flex items-center mt-1 px-2 py-[1.5px] rounded-full bg-[#F1F0FF] text-[10.5px] font-bold text-[#3D367D] max-w-full truncate"
                                >
                                  {nodeLabel.withFlag}
                                </span>
                              </div>
                            </div>

                            <div
                              className="flex items-center gap-1 shrink-0"
                              onClick={(e) => e.stopPropagation()}
                            >
                              <button
                                type="button"
                                onClick={() => onEditAccount(acc)}
                                title="编辑节点与指纹"
                                className="opacity-0 group-hover:opacity-100 w-6 h-6 rounded-full bg-[#F1F0FF] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white flex items-center justify-center transition"
                              >
                                <Pencil className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => onPopOutAccount(acc.id)}
                                title="弹出独立窗口"
                                className="opacity-0 group-hover:opacity-100 w-6 h-6 rounded-full bg-[#F1F0FF] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white flex items-center justify-center transition"
                              >
                                <ExternalLink className="w-3 h-3" />
                              </button>
                              <button
                                type="button"
                                onClick={() => onLaunchAccount(acc.id)}
                                title="进入独立创作窗口"
                                className={`w-7 h-7 rounded-full flex items-center justify-center transition shrink-0 ${
                                  isFocused
                                    ? 'bg-[#6E5FF2] text-white shadow-[0_6px_14px_-4px_rgba(110,95,242,0.6)]'
                                    : 'bg-[#F1F0FF] text-[#4C3CC8] group-hover:bg-[#6E5FF2] group-hover:text-white'
                                }`}
                              >
                                <ArrowUpRight className="w-3.5 h-3.5 stroke-[2.5]" />
                              </button>
                            </div>
                          </div>

                          {/* Quota Mini Bar (when queried, signed-out, or in video quota cooldown) */}
                          {(quotaSummary.remainingPercent !== undefined || quotaSummary.signedOut || videoQuotaBadge) && (
                            <div
                              onClick={(e) => {
                                if (onOpenAccountPool) {
                                  e.stopPropagation();
                                  onOpenAccountPool();
                                }
                              }}
                              title={
                                [videoQuotaBadge, quotaReset ? `总周额度：${quotaReset}` : null, '点击进入账号池管理']
                                  .filter(Boolean)
                                  .join(' · ')
                              }
                              className="space-y-1"
                            >
                              <div className="flex items-center justify-between gap-1 text-[10px] font-bold tabular-nums">
                                <span
                                  className={
                                    videoQuotaBadge || quotaSummary.signedOut || quotaSummary.level === 'exhausted'
                                      ? 'text-[#C93352] truncate'
                                      : quotaSummary.level === 'low'
                                        ? 'text-[#B86812]'
                                        : 'text-[#0E7D67]'
                                  }
                                >
                                  {videoQuotaBadge
                                    ? '视频限额受限'
                                    : quotaSummary.signedOut
                                      ? '未登录 Muse'
                                      : quotaSummary.level === 'unlimited'
                                        ? '无限额度'
                                        : `周余 ${quotaSummary.remainingPercent}%`}
                                </span>
                                {videoQuotaBadge ? (
                                  <span className="text-[#C93352]/80 truncate max-w-[112px]">
                                    {videoQuotaBadge.replace(/^视频限额受限 · /, '')}
                                  </span>
                                ) : quotaReset ? (
                                  <span className="text-[#7A809C] truncate max-w-[92px]">{quotaReset}</span>
                                ) : null}
                              </div>
                              {quotaSummary.remainingPercent !== undefined && (
                                <div className="h-1 rounded-full bg-[#ECEBF8] overflow-hidden">
                                  <div
                                    className={`h-full rounded-full ${
                                      quotaSummary.level === 'exhausted'
                                        ? 'bg-[#EC5278]'
                                        : quotaSummary.level === 'low'
                                          ? 'bg-[#F59E0B]'
                                          : 'bg-[#2EC9A7]'
                                    }`}
                                    style={{ width: `${Math.max(quotaSummary.remainingPercent, 4)}%` }}
                                  />
                                </div>
                              )}
                            </div>
                          )}

                          {/* Bottom: IP Telemetry + Live Status Pill */}
                          <div className="flex items-center justify-between gap-2 pt-2 border-t border-[#6E5FF2]/[0.07]">
                            <span className="font-mono text-[10.5px] text-[#6C7290] truncate tabular-nums">
                              {acc.lastExitIp ||
                                (acc.proxyMode === 'system' ? '本机直连' : '待测出口 IP')}
                            </span>
                            <span
                              className={`text-[10.5px] font-extrabold shrink-0 tabular-nums ${
                                hasProblem
                                  ? 'text-[#C93352]'
                                  : hasUnreadComplete
                                    ? 'px-2 py-[1.5px] rounded-full bg-[#FFE6EE] text-[#C93352]'
                                    : isWorking
                                      ? 'inline-flex items-center gap-1 px-2 py-[1.5px] rounded-full bg-[#FFF4DF] text-[#B86812]'
                                      : isDupe
                                        ? 'px-2 py-[1.5px] rounded-full bg-[#FFE6EE] text-[#C93352]'
                                        : isOnline
                                          ? 'px-2 py-[1.5px] rounded-full bg-[#DEF6F0] text-[#0E7D67]'
                                          : 'text-[#8A8FA9]'
                              }`}
                            >
                              {hasProblem ? (
                                '异常'
                              ) : hasUnreadComplete ? (
                                '✓ 已完成'
                              ) : isWorking ? (
                                <>
                                  <span className="muse-work-dot w-[5px] h-[5px] rounded-full bg-[#E5932A]" />
                                  生成中
                                </>
                              ) : isDupe ? (
                                '撞节点'
                              ) : acc.runtimeState === 'popped_out' ? (
                                '独立窗'
                              ) : isOnline ? (
                                acc.lastLatencyMs ? `${acc.lastLatencyMs}ms` : '在线'
                              ) : acc.lastLatencyMs ? (
                                `${acc.lastLatencyMs}ms`
                              ) : (
                                '待唤醒'
                              )}
                            </span>
                          </div>
                        </KineticCard>
                      );
                    })}

                    {/* Hi Thomas-Inspired Dashed Quick-Create Isolation Pod Tile */}
                    <button
                      type="button"
                      onClick={onCreateAccount}
                      className="group rounded-[22px] border-2 border-dashed border-[#6E5FF2]/24 hover:border-[#6E5FF2]/55 bg-white/44 hover:bg-white/80 p-3.5 flex flex-col items-center justify-center gap-1.5 min-h-[108px] transition-all duration-300 hover:-translate-y-1 cursor-pointer"
                    >
                      <span className="w-8 h-8 rounded-full bg-gradient-to-br from-[#2EC9A7] to-[#6E5FF2] text-white flex items-center justify-center shadow-sm transition-transform duration-300 group-hover:rotate-90 group-hover:scale-110">
                        <Plus className="w-4 h-4 stroke-[2.6]" />
                      </span>
                      <span className="text-[12px] font-extrabold text-[#1A1B2E]">新建隔离舱</span>
                    </button>
                  </div>
                ) : (
                  <div key={`rows:${activeGroupTab}`} className="flex flex-col gap-1.5 pb-1">
                    {filteredAccounts.map((acc, rowIdx) => {
                      const globalIdx = Math.max(
                        0,
                        accounts.findIndex((item) => item.id === acc.id),
                      );
                      const artwork = resolveStudioArtwork(acc.colorTag, globalIdx);
                      const glyph = getAccountShortGlyph(acc.name);
                      const nodeLabel = formatAccountNodeLabel(acc, manualProxies);
                      const isFocused = focusedAccount?.id === acc.id;
                      const isOnline = acc.runtimeState !== 'hibernated';
                      const isDupe = Boolean(
                        acc.proxyMode === 'node' &&
                          acc.boundNodeName &&
                          duplicateNodes[acc.boundNodeName],
                      );
                      const taskState = museTaskStates?.[acc.id];
                      const isWorking = taskState?.phase === 'working';
                      const unreadCount = taskState?.unreadCompletedCount ?? 0;
                      const hasProblem =
                        acc.healthStatus === 'node_missing' ||
                        acc.healthStatus === 'engine_down' ||
                        acc.healthStatus === 'decrypt_failed' ||
                        acc.healthStatus === 'error';
                      const rowQuota = summarizeMuseQuota(museQuotas?.[acc.id]);
                      const rowMember = globalPoolMembers?.[acc.id];
                      const rowVideoBadge = rowMember ? formatQuotaLimitBadge(rowMember) : null;

                      return (
                        <KineticCard
                          key={acc.id}
                          maxTilt={1.5}
                          conicActive={isFocused}
                          staggerIndex={rowIdx}
                          liftOnHover={false}
                          onClick={() => onFocusAccount(acc.id)}
                          onDoubleClick={() => onLaunchAccount(acc.id)}
                          className={`group rounded-[16px] text-[12px] cursor-pointer transition-all ${
                            isFocused
                              ? 'bg-white shadow-[0_8px_20px_-10px_rgba(98,84,235,0.32)]'
                              : 'bg-white/76 hover:bg-white/95 border border-white/85'
                          }`}
                        >
                          <div className="relative z-10 grid grid-cols-[38px_110px_116px_1fr_84px_92px_84px] items-center gap-3 px-3 py-2">
                          <ChannelToken
                            glyph={glyph}
                            artwork={artwork}
                            isFocused={isFocused}
                            isOnline={isOnline}
                            isPoppedOut={acc.runtimeState === 'popped_out'}
                            isDupe={isDupe}
                            hasProblem={hasProblem || rowQuota.signedOut}
                            musePhase={taskState?.phase}
                            unreadCompletedCount={unreadCount}
                          />
                          <div className="font-extrabold text-[#1A1B2E] truncate">{acc.name}</div>
                          <span className="inline-flex w-fit px-2.5 py-[2.5px] rounded-full bg-[#F1F0FF] text-[11px] font-bold text-[#3D367D] truncate">
                            {nodeLabel.withFlag}
                          </span>
                          <div className="font-mono text-[11.5px] text-[#5D627E] truncate tabular-nums">
                            {acc.lastExitIp || '待测出口 IP'}
                            {acc.lastExitTimezone ? ` · ${acc.lastExitTimezone}` : ''}
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              if (onOpenAccountPool) {
                                e.stopPropagation();
                                onOpenAccountPool();
                              }
                            }}
                            title={rowVideoBadge || '前往全局账号池查看与刷新额度'}
                            className="text-right text-[10.5px] font-extrabold tabular-nums hover:underline"
                          >
                            {rowVideoBadge ? (
                              <span className="text-[#C93352]">视频受限</span>
                            ) : rowQuota.signedOut ? (
                              <span className="text-[#C93352]">未登录</span>
                            ) : rowQuota.level === 'unlimited' ? (
                              <span className="text-[#594AE0]">无限</span>
                            ) : rowQuota.remainingPercent !== undefined ? (
                              <span
                                className={
                                  rowQuota.level === 'exhausted'
                                    ? 'text-[#C93352]'
                                    : rowQuota.level === 'low'
                                      ? 'text-[#B86812]'
                                      : 'text-[#0E7D67]'
                                }
                              >
                                余 {rowQuota.remainingPercent}%
                              </span>
                            ) : (
                              <span className="text-[#9EA3BA]">—</span>
                            )}
                          </button>
                          <div className="text-right text-[11px] font-extrabold tabular-nums">
                            {unreadCount > 0 ? (
                              <span className="px-2 py-[2px] rounded-full bg-[#FFE6EE] text-[#C93352]">
                                ✓ 已完成
                              </span>
                            ) : isWorking ? (
                              <span className="px-2 py-[2px] rounded-full bg-[#FFF4DF] text-[#B86812]">
                                生成中
                              </span>
                            ) : isOnline ? (
                              <span className="px-2 py-[2px] rounded-full bg-[#DEF6F0] text-[#0E7D67]">
                                {acc.lastLatencyMs ? `${acc.lastLatencyMs}ms` : '在线'}
                              </span>
                            ) : (
                              <span className="text-[#8A8FA9]">待唤醒</span>
                            )}
                          </div>
                          <div
                            className="flex items-center justify-end gap-1"
                            onClick={(e) => e.stopPropagation()}
                          >
                            <button
                              type="button"
                              onClick={() => onLaunchAccount(acc.id)}
                              className={`h-7 px-3 rounded-full text-[11px] font-bold inline-flex items-center gap-0.5 transition ${
                                isFocused
                                  ? 'btn-ink-pill'
                                  : 'bg-[#F0EFFB] text-[#37336D] hover:bg-[#6E5FF2] hover:text-white'
                              }`}
                            >
                              进入 <ArrowUpRight className="w-3 h-3" />
                            </button>
                          </div>
                          </div>
                        </KineticCard>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          </>
        )}
      </div>

      <img src={museSculptureHero} alt="" className="hidden" aria-hidden="true" />
    </div>
  );
};
