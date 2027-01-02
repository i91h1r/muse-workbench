import React, { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  CheckCircle2,
  CheckSquare,
  Clock,
  Copy,
  FolderKanban,
  Gauge,
  KeyRound,
  Mail,
  MailPlus,
  Pencil,
  Plus,
  Radar,
  RefreshCw,
  RotateCcw,
  Search,
  ShieldAlert,
  Sparkles,
  Square,
  Trash2,
  Users,
} from 'lucide-react';
import type { DeskState } from '../../../shared/collaboration';
import {
  describeMuseQuotaError,
  formatCompactDateTime,
  formatQuotaLimitBadge,
  formatQuotaResetCountdown,
  formatRegionBlockBadge,
  isAccountInGlobalPool,
  QUOTA_SOURCE_LABELS,
  quotaScheduleScore,
  summarizeMuseQuota,
  type AccountPoolMemberStatus,
  type GlobalAccountPoolConfig,
  type MuseQuotaSnapshot,
  type QuotaBatchRefreshState,
} from '../../../shared/museQuota';
import { formatAccountNodeLabel } from '../../../shared/nodeDisplay';
import type {
  AccountMuseTaskState,
  AccountRecord,
  ManualProxyRecord,
} from '../../../shared/types';
import { getAccountShortGlyph } from '../utils/pastelPalette';
import { resolveStudioArtwork } from '../utils/studioArtworks';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { ChannelToken } from './ChannelToken';
import { ElasticTabStrip } from './ElasticTabStrip';
import { KineticCard } from './KineticCard';
import { MagneticButton } from './MagneticButton';
import { OdometerNumber } from './OdometerNumber';

type PoolFilter = 'all' | 'in_pool' | 'healthy' | 'low_or_empty' | 'attention';
type PoolSort = 'quota_desc' | 'name' | 'status';

interface AccountPoolViewProps {
  accounts: AccountRecord[];
  manualProxies: ManualProxyRecord[];
  duplicateNodes: Record<string, string[]>;
  museTaskStates?: Record<string, AccountMuseTaskState>;
  museQuotas: Record<string, MuseQuotaSnapshot>;
  quotaBatchState?: QuotaBatchRefreshState;
  globalAccountPool: GlobalAccountPoolConfig;
  globalPoolMembers: Record<string, AccountPoolMemberStatus>;
  desk: DeskState;
  engineRunning: boolean;
  batchTestingIp: boolean;
  onLaunchAccount: (accountId: string) => void;
  onEditAccount: (account: AccountRecord) => void;
  onCreateAccount: () => void;
  onOpenBatchAccounts: () => void;
  onOpenOtpImport: () => void;
  onOtpReloginAccount: (account: AccountRecord) => void;
  onOpenProjects: () => void;
  onBatchTestIp: () => void;
  onRefreshBootstrap: () => void;
}

const POOL_STATE_LABELS: Record<AccountPoolMemberStatus['state'], string> = {
  ready: '可接单',
  loading: '检查中',
  busy: '后台制作中',
  login: '需重新授权',
  quota: '视频额度冷却',
  offline: '连接中断',
  blocked: '需要核对',
  rate: '请求频繁冷却',
};

function formatCooldownUntil(epochMs: number, now: number): string {
  const diffMs = epochMs - now;
  if (diffMs <= 0) return '即将解除';
  if (diffMs > 18 * 3_600_000) {
    return new Date(epochMs).toLocaleString('zh-CN', {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    });
  }
  return new Date(epochMs).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
}

export const AccountPoolView: React.FC<AccountPoolViewProps> = ({
  accounts,
  manualProxies,
  duplicateNodes,
  museTaskStates,
  museQuotas,
  quotaBatchState,
  globalAccountPool,
  globalPoolMembers,
  desk,
  engineRunning,
  batchTestingIp,
  onLaunchAccount,
  onEditAccount,
  onCreateAccount,
  onOpenBatchAccounts,
  onOpenOtpImport,
  onOtpReloginAccount,
  onOpenProjects,
  onBatchTestIp,
  onRefreshBootstrap,
}) => {
  const [filter, setFilter] = useState<PoolFilter>('all');
  const [sortBy, setSortBy] = useState<PoolSort>('name');
  const [search, setSearch] = useState('');
  const [localRefreshingAll, setLocalRefreshingAll] = useState(false);
  const [liveProgress, setLiveProgress] = useState<{ completed: number; total: number } | null>(null);
  const [refreshingIds, setRefreshingIds] = useState<Set<string>>(() => new Set());
  const [bulkSaving, setBulkSaving] = useState(false);
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [clearSessionOnBatchDelete, setClearSessionOnBatchDelete] = useState(true);
  const [batchDeleting, setBatchDeleting] = useState(false);
  const [copiedEmailAccountId, setCopiedEmailAccountId] = useState<string | null>(null);
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [now, setNow] = useState(() => Date.now());

  const refreshingAll = localRefreshingAll || Boolean(quotaBatchState?.running);
  const refreshProgress =
    liveProgress ??
    (quotaBatchState?.running
      ? { completed: quotaBatchState.completed, total: quotaBatchState.total }
      : null);

  const bannerHoverHandlers = useAutoDismiss(
    Boolean(banner),
    () => setBanner(null),
    banner?.kind === 'err' ? 7000 : 4000,
    banner ? `${banner.kind}:${banner.text}` : null,
  );

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);

  useEffect(() => {
    const valid = new Set(accounts.map((a) => a.id));
    setSelectedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [accounts]);

  useEffect(() => {
    return window.museApi.onQuotaProgress((payload) => {
      setLiveProgress(
        payload.completed >= payload.total
          ? null
          : { completed: payload.completed, total: payload.total },
      );
    });
  }, []);

  const enriched = useMemo(() => {
    return accounts.map((account, index) => {
      const snap = museQuotas[account.id];
      const summary = summarizeMuseQuota(snap, now);
      const scheduleScore = quotaScheduleScore(snap, now);
      const errorText = snap && !snap.success ? describeMuseQuotaError(snap) : null;
      const member = globalPoolMembers[account.id];
      const inPool = isAccountInGlobalPool(globalAccountPool, account.id);
      const inCooldown = Boolean(member?.retryAt && member.retryAt > now);
      const isVideoQuotaLimited = Boolean(inCooldown && member?.state === 'quota');
      const isNonQuotaCooldown = Boolean(inCooldown && member?.state !== 'quota');
      const isBusy = member?.state === 'busy' || member?.state === 'loading';
      const hasProxyProblem =
        account.healthStatus === 'node_missing' ||
        account.healthStatus === 'engine_down' ||
        account.healthStatus === 'decrypt_failed' ||
        account.healthStatus === 'error' ||
        (!engineRunning && account.proxyMode !== 'system');
      // 额度接口报错或暂未查询到不算「需处理」；仅登录失效、安全验证、代理故障或活跃封禁/中断冷却归入「需处理」
      const hasQuotaQueryError = Boolean(
        snap &&
          !snap.success &&
          !summary.signedOut &&
          !summary.challenge &&
          !summary.proxyBlocked &&
          snap.errorCode !== 'aborted',
      );
      const isAttention =
        summary.signedOut ||
        summary.challenge ||
        summary.proxyBlocked ||
        hasProxyProblem ||
        isNonQuotaCooldown ||
        member?.state === 'login' ||
        member?.state === 'blocked';
      const isLowOrEmpty =
        !isAttention && (isVideoQuotaLimited || summary.level === 'low' || summary.level === 'exhausted');
      const isHealthyQuota =
        !isAttention && !isVideoQuotaLimited && (summary.level === 'unlimited' || summary.level === 'ok');

      return {
        account,
        index,
        snap,
        summary,
        scheduleScore,
        errorText,
        member,
        inPool,
        inCooldown,
        isVideoQuotaLimited,
        hasQuotaQueryError,
        isBusy,
        hasProxyProblem,
        isAttention,
        isHealthyQuota,
        isLowOrEmpty,
      };
    });
  }, [accounts, museQuotas, globalPoolMembers, globalAccountPool, engineRunning, now]);

  const telemetry = useMemo(() => {
    let inPoolCount = 0;
    let healthyCount = 0;
    let lowOrEmptyCount = 0;
    let attentionCount = 0;
    let busyCount = 0;
    let queriedCount = 0;
    let remainingSum = 0;
    let earliestResetMs: number | undefined;

    for (const item of enriched) {
      if (item.inPool) inPoolCount += 1;
      if (item.isBusy) busyCount += 1;
      if (item.isAttention) attentionCount += 1;
      if (item.isLowOrEmpty) lowOrEmptyCount += 1;
      if (item.isHealthyQuota) healthyCount += 1;
      if (item.summary.remainingPercent !== undefined) {
        queriedCount += 1;
        remainingSum += item.summary.remainingPercent;
      }
      if (
        item.summary.resetAtMs &&
        item.summary.resetAtMs > now &&
        (earliestResetMs === undefined || item.summary.resetAtMs < earliestResetMs)
      ) {
        earliestResetMs = item.summary.resetAtMs;
      }
    }

    const avgRemaining = queriedCount > 0 ? Math.round(remainingSum / queriedCount) : null;
    return {
      total: enriched.length,
      inPoolCount,
      healthyCount,
      lowOrEmptyCount,
      attentionCount,
      busyCount,
      queriedCount,
      avgRemaining,
      earliestResetMs,
    };
  }, [enriched, now]);

  const filterItems = useMemo(
    () => [
      { id: 'all' as const, label: `全部 ${telemetry.total}` },
      { id: 'in_pool' as const, label: `已入池 ${telemetry.inPoolCount}` },
      { id: 'healthy' as const, label: `充足 ${telemetry.healthyCount}` },
      { id: 'low_or_empty' as const, label: `低额/耗尽 ${telemetry.lowOrEmptyCount}` },
      { id: 'attention' as const, label: `需处理 ${telemetry.attentionCount}` },
    ],
    [telemetry],
  );

  const visibleItems = useMemo(() => {
    const q = search.trim().toLowerCase();
    const list = enriched.filter((item) => {
      if (filter === 'in_pool' && !item.inPool) return false;
      if (filter === 'healthy' && !item.isHealthyQuota) return false;
      if (filter === 'low_or_empty' && !item.isLowOrEmpty) return false;
      if (filter === 'attention' && !item.isAttention) return false;
      if (!q) return true;
      const nodeLabel = formatAccountNodeLabel(item.account, manualProxies);
      return (
        item.account.name.toLowerCase().includes(q) ||
        (item.account.museEmail ?? '').toLowerCase().includes(q) ||
        item.account.groupName.toLowerCase().includes(q) ||
        nodeLabel.shortName.toLowerCase().includes(q) ||
        (item.account.lastExitIp ?? '').toLowerCase().includes(q) ||
        (item.summary.tierName ?? '').toLowerCase().includes(q)
      );
    });

    if (sortBy === 'name') {
      return [...list].sort((a, b) => {
        const cmp = a.account.name.localeCompare(b.account.name, 'zh-CN', {
          numeric: true,
          sensitivity: 'base',
        });
        return cmp !== 0 ? cmp : a.index - b.index;
      });
    }

    return [...list].sort((a, b) => {
      if (sortBy === 'status') {
        const rank = (x: (typeof enriched)[number]) =>
          x.isBusy ? 0 : x.isAttention ? 1 : x.isLowOrEmpty ? 2 : x.inPool ? 3 : 4;
        const diff = rank(a) - rank(b);
        if (diff !== 0) return diff;
      }
      // 与后端 ProductionPool.available() 完全一致的调度优先级排序（冷却中账号下沉）
      const tierA = a.inCooldown ? 4 : a.scheduleScore.tier;
      const tierB = b.inCooldown ? 4 : b.scheduleScore.tier;
      if (tierA !== tierB) return tierA - tierB;
      if (a.scheduleScore.sortRemaining !== b.scheduleScore.sortRemaining) {
        return b.scheduleScore.sortRemaining - a.scheduleScore.sortRemaining;
      }
      return a.index - b.index;
    });
  }, [enriched, filter, search, sortBy, manualProxies]);

  const handleRefreshOne = async (accountId: string) => {
    setRefreshingIds((prev) => new Set(prev).add(accountId));
    try {
      const snap = await window.museApi.refreshAccountQuota(accountId);
      setNow(Date.now());
      if (!snap.success) {
        const msg = describeMuseQuotaError(snap);
        if (msg) setBanner({ kind: 'err', text: msg });
      }
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '刷新额度失败',
      });
    } finally {
      setRefreshingIds((prev) => {
        const next = new Set(prev);
        next.delete(accountId);
        return next;
      });
    }
  };

  const handleRefreshAll = async () => {
    if (refreshingAll || accounts.length === 0) return;
    setLocalRefreshingAll(true);
    setLiveProgress({ completed: 0, total: accounts.length });
    setBanner(null);
    try {
      const res = await window.museApi.refreshAllAccountsQuota(accounts.map((a) => a.id));
      setNow(Date.now());
      const okCount = Object.values(res.snapshots).filter((s) => s.success).length;
      setBanner({
        kind: okCount > 0 ? 'ok' : 'err',
        text: `已刷新 ${res.completed} 个账号额度，成功获取 ${okCount} 个账号实时用量`,
      });
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '批量刷新额度失败',
      });
    } finally {
      setLocalRefreshingAll(false);
      setLiveProgress(null);
    }
  };

  // 原子增量更新单个账号开关，杜绝快速连续勾选时的过期闭包覆盖
  const handleToggleGlobalPool = async (accountId: string, nextInPool: boolean) => {
    try {
      await window.museApi.updateGlobalAccountPool(
        nextInPool ? { addAccountIds: [accountId] } : { removeAccountIds: [accountId] },
      );
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '更新账号池状态失败',
      });
    }
  };

  const handleBulkPoolUpdate = async (mode: 'all' | 'healthy_only' | 'none') => {
    setBulkSaving(true);
    try {
      if (mode === 'all') {
        await window.museApi.updateGlobalAccountPool({ enabledAccountIds: null });
        setBanner({ kind: 'ok', text: `已将全部 ${accounts.length} 个账号纳入全局账号池` });
      } else if (mode === 'none') {
        await window.museApi.updateGlobalAccountPool({ enabledAccountIds: [] });
        setBanner({ kind: 'ok', text: '已暂停全局默认账号池' });
      } else {
        const keep = enriched
          .filter((item) => !item.isAttention && !item.isVideoQuotaLimited && item.summary.level !== 'exhausted')
          .map((item) => item.account.id);
        await window.museApi.updateGlobalAccountPool({ enabledAccountIds: keep });
        setBanner({ kind: 'ok', text: `已筛选保留 ${keep.length} 个健康可用账号在全局账号池` });
      }
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '批量更新账号池失败',
      });
    } finally {
      setBulkSaving(false);
    }
  };

  const handleParallelChange = async (parallel: number) => {
    try {
      await window.museApi.updateGlobalAccountPool({ defaultParallel: parallel });
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '更新默认并发数失败',
      });
    }
  };

  const handleClearCooldown = async (accountId: string, accountName: string) => {
    try {
      const res = await window.museApi.clearAccountPoolCooldown(accountId);
      if (res.ok) {
        setBanner({ kind: 'ok', text: `已解除 ${accountName} 的冷却限制，可重新参与调度` });
        onRefreshBootstrap();
      } else {
        setBanner({ kind: 'err', text: `${accountName} 当前不在冷却队列中` });
      }
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '解除冷却失败',
      });
    }
  };

  const handleToggleSelectMode = () => {
    setSelectMode((prev) => {
      if (prev) setSelectedIds(new Set());
      return !prev;
    });
  };

  const handleToggleSelectAccount = (accountId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(accountId)) next.delete(accountId);
      else next.add(accountId);
      return next;
    });
  };

  const allVisibleSelected =
    visibleItems.length > 0 && visibleItems.every((item) => selectedIds.has(item.account.id));

  const handleToggleSelectAllVisible = () => {
    if (allVisibleSelected) {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const item of visibleItems) next.delete(item.account.id);
        return next;
      });
    } else {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        for (const item of visibleItems) next.add(item.account.id);
        return next;
      });
    }
  };

  const handleBatchDeleteSelected = async () => {
    const ids = [...selectedIds];
    if (ids.length === 0 || batchDeleting) return;
    const names = accounts
      .filter((a) => selectedIds.has(a.id))
      .map((a) => a.name);
    const previewNames =
      names.length <= 5 ? names.join('、') : `${names.slice(0, 5).join('、')} 等 ${names.length} 个账号`;
    const confirmText = clearSessionOnBatchDelete
      ? `确定批量删除 ${previewNames}？\n\n将同时彻底清除这些账号的网页端登录 Cookie、本地缓存与磁盘隔离环境目录，删除后无法恢复。`
      : `确定批量删除 ${previewNames}？\n\n仅删除账号池记录，磁盘上的浏览器隔离数据将暂留。`;
    if (!window.confirm(confirmText)) return;

    setBatchDeleting(true);
    try {
      const res = await window.museApi.batchDeleteAccounts(ids, clearSessionOnBatchDelete);
      setSelectedIds(new Set());
      setSelectMode(false);
      setBanner({
        kind: 'ok',
        text: clearSessionOnBatchDelete
          ? `已批量删除 ${res.deleted} 个账号，并同步彻底清除网页端登录数据`
          : `已批量删除 ${res.deleted} 个账号`,
      });
      onRefreshBootstrap();
    } catch (err) {
      setBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '批量删除账号失败',
      });
    } finally {
      setBatchDeleting(false);
    }
  };

  const handleCopyEmail = (accountId: string, email: string) => {
    void navigator.clipboard?.writeText(email).catch(() => undefined);
    setCopiedEmailAccountId(accountId);
    setTimeout(() => {
      setCopiedEmailAccountId((prev) => (prev === accountId ? null : prev));
    }, 1500);
  };

  return (
    <div className="flex-1 min-w-0 h-full overflow-hidden flex gap-4 px-5 xl:px-6 py-4">
      {/* Left Main Global Account Pool Matrix */}
      <div className="flex-1 min-w-0 flex flex-col gap-3 overflow-hidden">
        {banner && (
          <div
            {...bannerHoverHandlers}
            className={`px-4 py-2.5 rounded-2xl text-[12px] font-semibold flex items-center justify-between gap-3 shrink-0 shadow-xs ${
              banner.kind === 'ok'
                ? 'bg-[#D2F6E1] text-[#0A5C38]'
                : 'bg-[#FBDCE4] text-[#9E1C44]'
            }`}
          >
            <span className="truncate">{banner.text}</span>
            <button
              type="button"
              onClick={() => setBanner(null)}
              className="text-[11px] opacity-75 hover:opacity-100 shrink-0"
            >
              关闭
            </button>
          </div>
        )}

        {/* Toolbar: Filters + Search + Primary Actions */}
        <div className="flex flex-wrap items-center justify-between gap-2 shrink-0">
          <ElasticTabStrip<PoolFilter>
            activeId={filter}
            onChange={setFilter}
            items={filterItems}
            className="bg-white/80 border border-[#6E5FF2]/12 shadow-2xs"
          />

          <div className="flex items-center gap-2 flex-wrap">
            <div className="relative w-44">
              <Search className="w-3.5 h-3.5 text-[#8A8FA9] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜账号 / 邮箱 / 节点..."
                className="w-full h-8 pl-8 pr-3 rounded-full bg-white/85 border border-[#6E5FF2]/14 text-[12px] text-[#1A1B2E] placeholder:text-[#969BB3] focus:outline-none focus:border-[#6E5FF2]/45"
              />
            </div>

            <select
              aria-label="排序方式"
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as PoolSort)}
              className="h-8 px-2.5 rounded-full bg-white/85 border border-[#6E5FF2]/14 text-[12px] font-semibold text-[#3B3E58] focus:outline-none cursor-pointer"
            >
              <option value="name">按账号顺序</option>
              <option value="quota_desc">按余量优先</option>
              <option value="status">按状态优先</option>
            </select>

            <MagneticButton
              type="button"
              disabled={refreshingAll || accounts.length === 0}
              onClick={() => void handleRefreshAll()}
              className="h-8 px-3.5 rounded-full btn-iris-pill text-[12px] font-bold inline-flex items-center gap-1.5 disabled:opacity-50"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${refreshingAll ? 'animate-spin' : ''}`} />
              {refreshingAll && refreshProgress
                ? `刷新中 ${refreshProgress.completed}/${refreshProgress.total}`
                : '批量刷新额度'}
            </MagneticButton>

            <button
              type="button"
              onClick={onOpenOtpImport}
              className="h-8 px-3 rounded-full bg-white/90 hover:bg-white border border-[#6E5FF2]/18 text-[#4C3CC8] text-[12px] font-bold inline-flex items-center gap-1.5 transition shadow-2xs"
            >
              <MailPlus className="w-3.5 h-3.5" />
              OTP 导入
            </button>

            {accounts.length > 0 && (
              <button
                type="button"
                onClick={handleToggleSelectMode}
                className={`h-8 px-3 rounded-full border text-[12px] font-bold inline-flex items-center gap-1.5 transition shadow-2xs ${
                  selectMode
                    ? 'bg-[#FFE6EE] border-[#EC5278]/40 text-[#C93352]'
                    : 'bg-white/90 hover:bg-[#FFF5F8] border-[#6E5FF2]/16 hover:border-[#EC5278]/35 text-[#4B4F6B] hover:text-[#C93352]'
                }`}
              >
                <Trash2 className="w-3.5 h-3.5" />
                {selectMode ? '退出多选' : '批量删除'}
              </button>
            )}
          </div>
        </div>

        {/* Batch Delete Selection Bar */}
        {selectMode && accounts.length > 0 && (
          <div className="shrink-0 rounded-2xl bg-[#FFF6F8]/95 border border-[#EC5278]/25 px-3.5 py-2 flex flex-wrap items-center justify-between gap-2 shadow-2xs">
            <div className="flex items-center gap-2.5 flex-wrap">
              <span className="text-[12px] font-extrabold text-[#9E1C44] tabular-nums">
                已选 {selectedIds.size} 个账号
              </span>
              <button
                type="button"
                onClick={handleToggleSelectAllVisible}
                disabled={visibleItems.length === 0}
                className="px-2.5 py-1 rounded-full bg-white border border-[#EC5278]/22 text-[11px] font-bold text-[#9E1C44] hover:bg-[#FFEBF0] transition disabled:opacity-40"
              >
                {allVisibleSelected ? '取消全选当前' : `全选当前 (${visibleItems.length})`}
              </button>
              {selectedIds.size > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedIds(new Set())}
                  className="text-[11px] font-semibold text-[#7A809C] hover:text-[#1A1B2E]"
                >
                  清空
                </button>
              )}
            </div>

            <div className="flex items-center gap-2.5 flex-wrap">
              <label
                title="删除账号时同步清空该账号独立浏览器的 Cookie、本地存储与磁盘环境目录"
                className="inline-flex items-center gap-1.5 text-[11.5px] font-semibold text-[#4B4F6B] cursor-pointer select-none"
              >
                <input
                  type="checkbox"
                  checked={clearSessionOnBatchDelete}
                  onChange={(e) => setClearSessionOnBatchDelete(e.target.checked)}
                  className="accent-[#EC5278] w-3.5 h-3.5 rounded cursor-pointer"
                />
                同时清除网页登录信息
              </label>

              <button
                type="button"
                disabled={selectedIds.size === 0 || batchDeleting}
                onClick={() => void handleBatchDeleteSelected()}
                className="h-7 px-3.5 rounded-full bg-[#EC5278] hover:bg-[#D63D64] text-white text-[11.5px] font-bold inline-flex items-center gap-1.5 transition disabled:opacity-45 shadow-xs"
              >
                <Trash2 className="w-3.5 h-3.5" />
                {batchDeleting ? '正在删除...' : `删除已选 (${selectedIds.size})`}
              </button>

              <button
                type="button"
                onClick={handleToggleSelectMode}
                className="h-7 px-2.5 rounded-full bg-white border border-[#6E5FF2]/16 text-[11px] font-bold text-[#5D627E] hover:text-[#1A1B2E]"
              >
                取消
              </button>
            </div>
          </div>
        )}

        {/* Scrollable Account Matrix (Responsive two-tier card layout — zero overflow at 1120px+) */}
        <div className="flex-1 min-h-0 overflow-y-auto pr-1 space-y-2.5 pb-4">
          {accounts.length === 0 ? (
            <div className="h-full min-h-[340px] rounded-[26px] bg-white/72 border border-white flex flex-col items-center justify-center text-center px-8 gap-3.5">
              <div className="w-14 h-14 rounded-2xl bg-gradient-to-br from-[#6E5FF2] to-[#2EC9A7] text-white flex items-center justify-center shadow-md">
                <Users className="w-7 h-7" />
              </div>
              <div className="space-y-1">
                <h2 className="font-display text-[18px] font-extrabold text-[#1A1B2E]">
                  账号池还没有 Muse 账号
                </h2>
                <p className="text-[12.5px] text-[#646A87] max-w-md">
                  支持单号新建、按序号批量建号，或直接粘贴「邮箱 | 收件箱链接」一键自动验证码登录并分配独立节点。
                </p>
              </div>
              <div className="flex items-center gap-2.5 pt-1">
                <MagneticButton
                  type="button"
                  onClick={onOpenOtpImport}
                  className="px-5 py-2 rounded-full btn-iris-pill text-[12.5px] font-bold inline-flex items-center gap-1.5"
                >
                  <MailPlus className="w-4 h-4" />
                  邮箱 OTP 批量导入
                </MagneticButton>
                <button
                  type="button"
                  onClick={onOpenBatchAccounts}
                  className="px-4 py-2 rounded-full bg-white border border-[#6E5FF2]/18 text-[#37336D] text-[12.5px] font-bold inline-flex items-center gap-1.5 hover:bg-[#F5F4FF]"
                >
                  <Plus className="w-4 h-4" />
                  普通批量建号
                </button>
              </div>
            </div>
          ) : visibleItems.length === 0 ? (
            <div className="rounded-[24px] bg-white/75 border border-white p-10 text-center text-[13px] text-[#6C7290]">
              当前筛选条件下没有匹配的账号
            </div>
          ) : (
            visibleItems.map((item, idx) => {
              const { account, summary, errorText, member, inPool, inCooldown, isBusy, hasProxyProblem } = item;
              const artwork = resolveStudioArtwork(account.colorTag, item.index);
              const glyph = getAccountShortGlyph(account.name);
              const nodeLabel = formatAccountNodeLabel(account, manualProxies);
              const isOnline = account.runtimeState !== 'hibernated';
              const isDupe = Boolean(
                account.proxyMode === 'node' &&
                  account.boundNodeName &&
                  duplicateNodes[account.boundNodeName],
              );
              const taskState = museTaskStates?.[account.id];
              const isRefreshing = refreshingIds.has(account.id);
              const resetText = formatQuotaResetCountdown(summary.resetAtMs, now);
              const hasTopupOnly =
                summary.remainingPercent === 0 &&
                typeof summary.topupBalance === 'number' &&
                summary.topupBalance > 0;

              const barColor =
                summary.level === 'exhausted'
                  ? 'bg-[#EC5278]'
                  : hasTopupOnly
                    ? 'bg-gradient-to-r from-[#6E5FF2] to-[#38BDF8]'
                    : summary.level === 'low'
                      ? 'bg-[#F59E0B]'
                      : summary.level === 'unlimited'
                        ? 'bg-gradient-to-r from-[#6E5FF2] to-[#2EC9A7]'
                        : 'bg-gradient-to-r from-[#2EC9A7] to-[#179E84]';

              const isSelected = selectedIds.has(account.id);

              return (
                <KineticCard
                  key={account.id}
                  maxTilt={0.8}
                  liftOnHover={false}
                  staggerIndex={Math.min(idx, 12)}
                  onClick={selectMode ? () => handleToggleSelectAccount(account.id) : undefined}
                  className={`rounded-[20px] px-4 py-3 border transition-all ${
                    selectMode ? 'cursor-pointer select-none ' : ''
                  }${
                    selectMode && isSelected
                      ? 'bg-[#FFF5F8]/95 border-[#EC5278]/55 shadow-[0_8px_22px_-16px_rgba(236,82,120,0.35)]'
                      : inPool
                        ? 'bg-white/88 border-white shadow-[0_8px_22px_-16px_rgba(92,78,220,0.3)]'
                        : 'bg-white/56 border-white/70 opacity-82'
                  }`}
                >
                  <div className="relative z-10 flex flex-col gap-2.5">
                    {/* Row 1: Identity + Proxy + Right Controls */}
                    <div className="flex items-center justify-between gap-2.5 min-w-0">
                      <div className="flex items-center gap-2.5 min-w-0 flex-1">
                        {selectMode && (
                          <button
                            type="button"
                            aria-label={isSelected ? `取消勾选 ${account.name}` : `勾选 ${account.name}`}
                            onClick={(e) => {
                              e.stopPropagation();
                              handleToggleSelectAccount(account.id);
                            }}
                            className={`w-5 h-5 rounded-md flex items-center justify-center shrink-0 transition ${
                              isSelected
                                ? 'text-[#EC5278]'
                                : 'text-[#A0A5BE] hover:text-[#6E5FF2]'
                            }`}
                          >
                            {isSelected ? (
                              <CheckSquare className="w-4.5 h-4.5" />
                            ) : (
                              <Square className="w-4.5 h-4.5" />
                            )}
                          </button>
                        )}

                        <ChannelToken
                          glyph={glyph}
                          artwork={artwork}
                          isFocused={isBusy}
                          isOnline={isOnline}
                          isPoppedOut={account.runtimeState === 'popped_out'}
                          isDupe={isDupe}
                          hasProblem={item.isAttention}
                          musePhase={isBusy ? 'working' : taskState?.phase}
                          unreadCompletedCount={taskState?.unreadCompletedCount ?? 0}
                        />

                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
                            <span className="text-[13.5px] font-extrabold text-[#1A1B2E] truncate">
                              {account.name}
                            </span>
                            {summary.tierName && (
                              <span className="px-1.5 py-[1px] rounded-md bg-[#F1F0FF] text-[10px] font-bold text-[#594AE0] shrink-0">
                                {summary.tierName}
                              </span>
                            )}
                            <span
                              title={nodeLabel.rawName}
                              className="px-2 py-[1px] rounded-full bg-[#F5F4FD] text-[#3D367D] text-[10.5px] font-semibold truncate max-w-[116px]"
                            >
                              {nodeLabel.withFlag}
                            </span>
                            <span className="font-mono text-[10.5px] text-[#7A809C] truncate tabular-nums">
                              {account.lastExitIp || (account.proxyMode === 'system' ? '系统网络' : '未测 IP')}
                            </span>
                          </div>
                          <div className="mt-0.5 flex items-center gap-1 min-w-0">
                            {account.museEmail ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleCopyEmail(account.id, account.museEmail!);
                                }}
                                title={`当前登录账号：${account.museEmail}（点击复制）`}
                                className="inline-flex items-center gap-1 text-[11px] font-mono text-[#5B607D] hover:text-[#4C3CC8] transition truncate max-w-full"
                              >
                                <Mail className="w-3 h-3 text-[#7D71EE] shrink-0" />
                                <span className="truncate">{account.museEmail}</span>
                                {copiedEmailAccountId === account.id ? (
                                  <Check className="w-3 h-3 text-[#0E7D67] shrink-0" />
                                ) : (
                                  <Copy className="w-2.5 h-2.5 opacity-45 shrink-0" />
                                )}
                              </button>
                            ) : summary.signedOut && (!item.snap || !item.snap.stale) ? (
                              <span className="inline-flex items-center gap-1 text-[10.5px] text-[#9A9FB5] truncate">
                                <Mail className="w-3 h-3 opacity-55 shrink-0" />
                                未记录登录账号（OTP 重登或网页登录后自动显示）
                              </span>
                            ) : item.snap && !item.snap.stale ? (
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  onEditAccount(account);
                                }}
                                title="该历史登录态未返回邮箱信息，点击可手动填写登录账号备注（新 OTP/网页登录均会自动识别）"
                                className="inline-flex items-center gap-1 text-[10.5px] text-[#9297B0] hover:text-[#594AE0] transition truncate"
                              >
                                <Mail className="w-3 h-3 opacity-60 shrink-0" />
                                <span>历史会话未返回邮箱 · 点此补充</span>
                              </button>
                            ) : (
                              <button
                                type="button"
                                disabled={isRefreshing}
                                onClick={(e) => {
                                  e.stopPropagation();
                                  void handleRefreshOne(account.id);
                                }}
                                title="点击刷新该账号额度并自动读取当前登录的 Muse 账号信息"
                                className="inline-flex items-center gap-1 text-[10.5px] text-[#8489A4] hover:text-[#594AE0] transition truncate disabled:opacity-60"
                              >
                                <Mail className="w-3 h-3 opacity-65 shrink-0" />
                                <span>
                                  {isRefreshing ? '正在识别登录账号...' : '未识别登录账号 · 点此刷新读取'}
                                </span>
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      <div
                        className="flex items-center gap-1.5 shrink-0"
                        onClick={(e) => {
                          if (selectMode) e.stopPropagation();
                        }}
                      >
                        <label
                          title={inPool ? '当前已加入全局账号池，点击移出' : '当前未参与全局账号池，点击加入'}
                          className="inline-flex items-center gap-1.5 cursor-pointer select-none px-2 py-1 rounded-full bg-[#F5F4FD] hover:bg-[#ECEAFE] transition"
                        >
                          <input
                            type="checkbox"
                            className="project-switch"
                            checked={inPool}
                            onChange={(e) => void handleToggleGlobalPool(account.id, e.target.checked)}
                          />
                          <span className="text-[10.5px] font-bold text-[#45426B]">
                            {inPool ? '池内' : '停用'}
                          </span>
                        </label>

                        <button
                          type="button"
                          disabled={isRefreshing}
                          onClick={() => void handleRefreshOne(account.id)}
                          title="刷新该账号 Muse 额度"
                          className="w-7 h-7 rounded-full bg-[#F3F2FC] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white flex items-center justify-center transition disabled:opacity-50"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${isRefreshing ? 'animate-spin' : ''}`} />
                        </button>

                        <button
                          type="button"
                          onClick={() => onOtpReloginAccount(account)}
                          title={
                            summary.signedOut || member?.state === 'login'
                              ? '登录已失效，点击使用邮箱 OTP 原地重登或换号'
                              : '使用邮箱 OTP 原地重登或换号（保留原编号、节点与项目绑定）'
                          }
                          className={`w-7 h-7 rounded-full flex items-center justify-center transition ${
                            summary.signedOut || member?.state === 'login'
                              ? 'bg-[#FFE6EE] hover:bg-[#EC5278] text-[#C93352] hover:text-white'
                              : 'bg-[#F3F2FC] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white'
                          }`}
                        >
                          <KeyRound className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => onEditAccount(account)}
                          title="编辑节点与指纹"
                          className="w-7 h-7 rounded-full bg-[#F3F2FC] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white flex items-center justify-center transition"
                        >
                          <Pencil className="w-3.5 h-3.5" />
                        </button>

                        <button
                          type="button"
                          onClick={() => onLaunchAccount(account.id)}
                          title="打开该账号 Muse 窗口"
                          className="w-7 h-7 rounded-full bg-[#6E5FF2] hover:bg-[#594AE0] text-white flex items-center justify-center transition shadow-xs"
                        >
                          <ArrowUpRight className="w-3.5 h-3.5 stroke-[2.5]" />
                        </button>
                      </div>
                    </div>

                    {/* Row 2: Quota Gauge + Production Pool Status (responsive flex-wrap, never clips) */}
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-2 pl-[46px]">
                      <div className="flex-1 min-w-[210px]">
                        {summary.remainingPercent !== undefined ? (
                          <div className="space-y-1">
                            <div className="flex items-baseline justify-between gap-2 text-[11.5px]">
                              <span className="font-extrabold text-[#1A1B2E] tabular-nums flex items-center gap-1.5 min-w-0">
                                {summary.level === 'unlimited' ? (
                                  <span className="text-[#594AE0]">无限额度</span>
                                ) : hasTopupOnly ? (
                                  <span className="text-[#594AE0]">周额已满 · 额外包可用</span>
                                ) : (
                                  <>
                                    <span>剩余 {summary.remainingPercent}%</span>
                                    <span className="text-[10.5px] font-semibold text-[#7A809C]">
                                      (已用 {summary.percentUsed}%)
                                    </span>
                                  </>
                                )}
                                {summary.stale && (
                                  <span className="px-1.5 py-[0.5px] rounded-full bg-[#FFF4DF] text-[#B86812] text-[10px] font-bold shrink-0">
                                    缓存
                                  </span>
                                )}
                              </span>
                              <span
                                title={
                                  summary.resetAtMs
                                    ? `账户总周额度重置时间：${formatCompactDateTime(summary.resetAtMs, now)}`
                                    : undefined
                                }
                                className="text-[10.5px] font-semibold text-[#6C7290] truncate tabular-nums"
                              >
                                {resetText ? (
                                  <>
                                    {resetText}
                                    {summary.resetAtMs && (
                                      <span className="hidden xl:inline text-[#8A8FA9]">
                                        {' '}
                                        · {formatCompactDateTime(summary.resetAtMs, now)}
                                      </span>
                                    )}
                                  </>
                                ) : (
                                  summary.statusLabel || ''
                                )}
                              </span>
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-[#ECEBF8] overflow-hidden">
                              <div
                                className={`h-full rounded-full transition-all duration-500 ${barColor}`}
                                style={{
                                  width: `${
                                    hasTopupOnly
                                      ? 100
                                      : Math.max(summary.remainingPercent, summary.level === 'exhausted' ? 4 : 3)
                                  }%`,
                                }}
                              />
                            </div>
                            {(summary.topupLabel || errorText) && (
                              <div className="flex items-center justify-between gap-2 text-[10.5px]">
                                {summary.topupLabel && (
                                  <span className="text-[#128770] font-semibold truncate">
                                    额外余额：{summary.topupLabel}
                                  </span>
                                )}
                                {errorText && (
                                  <span className="text-[#C93352] font-medium truncate">{errorText}</span>
                                )}
                              </div>
                            )}
                          </div>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex items-center gap-1.5 text-[11.5px] font-bold">
                              {summary.signedOut ? (
                                <span className="inline-flex items-center gap-1 text-[#C93352]">
                                  <ShieldAlert className="w-3.5 h-3.5 shrink-0" />
                                  未登录 Muse
                                </span>
                              ) : summary.challenge ? (
                                <span className="inline-flex items-center gap-1 text-[#B86812]">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  需完成安全验证
                                </span>
                              ) : summary.proxyBlocked || hasProxyProblem ? (
                                <span className="inline-flex items-center gap-1 text-[#C93352]">
                                  <AlertTriangle className="w-3.5 h-3.5 shrink-0" />
                                  节点未就绪
                                </span>
                              ) : errorText ? (
                                <span className="text-[#B86812] truncate">{errorText}</span>
                              ) : (
                                <span className="text-[#7E849F]">尚未查询额度，点右侧刷新</span>
                              )}
                            </div>
                            <div className="h-1.5 w-full rounded-full bg-[#ECEBF8]/80 overflow-hidden" />
                          </div>
                        )}
                      </div>

                      <div
                        className="flex items-center gap-2 shrink-0 ml-auto"
                        onClick={(e) => {
                          if (selectMode) e.stopPropagation();
                        }}
                      >
                        {isBusy ? (
                          <span className="px-2.5 py-0.5 rounded-full bg-[#FFF4DF] text-[#B86812] text-[11px] font-extrabold inline-flex items-center gap-1 max-w-[200px] truncate">
                            <span className="muse-work-dot w-1.5 h-1.5 rounded-full bg-[#E5932A] shrink-0" />
                            {member?.projectName ? `${member.projectName} · ` : ''}
                            {member?.task ? member.task : '后台制作中'}
                          </span>
                        ) : inCooldown && member?.retryAt ? (
                          <div className="flex items-center gap-2 flex-wrap justify-end">
                            <span
                              title={
                                member.state === 'blocked' && member.blockedKind === 'region'
                                  ? [
                                      member.blockedReason || '当前账号所在国家/地区受限',
                                      member.blockedScope === 'video'
                                        ? '已自动隔离视频接单，生图与配音仍可正常使用'
                                        : '已自动暂停该账号后台接单',
                                      '更换该账号的代理节点、重新登录或点击右侧「解除限制」后自动恢复',
                                    ].join('\n')
                                  : member.state === 'quota'
                                  ? [
                                      member.quotaTriggeredAt
                                        ? `触发时间：${formatCompactDateTime(member.quotaTriggeredAt, now)}`
                                        : null,
                                      member.quotaSource
                                        ? `触发来源：${QUOTA_SOURCE_LABELS[member.quotaSource]}`
                                        : null,
                                      member.retryAtKind === 'exact'
                                        ? `官方预计恢复：${formatCompactDateTime(member.retryAt, now)}`
                                        : `Muse 视频工具未返回精确解封时间，自动复检时间：${formatCompactDateTime(member.retryAt, now)}（第 ${member.quotaHits ?? 1} 次）`,
                                      summary.resetAtMs
                                        ? `账户总周额度将于 ${formatCompactDateTime(summary.resetAtMs, now)} 重置（滚动 7 天视频上限不一定同步恢复）`
                                        : null,
                                      member.quotaScope === 'video'
                                        ? '仅暂停接视频单，生图与配音仍可正常使用'
                                        : null,
                                      '到时间自动降为兜底复检；成功出片或原地换号后自动转正',
                                    ]
                                      .filter(Boolean)
                                      .join('\n')
                                  : undefined
                              }
                              className="px-2 py-0.5 rounded-full bg-[#FFE6EE] text-[#C93352] text-[10.5px] font-extrabold inline-flex items-center gap-1"
                            >
                              <Clock className="w-3 h-3 shrink-0" />
                              {formatRegionBlockBadge(member, now) ??
                                formatQuotaLimitBadge(member, now) ??
                                `${POOL_STATE_LABELS[member.state]}至 ${formatCooldownUntil(member.retryAt, now)}`}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleClearCooldown(account.id, account.name)}
                              className="text-[10.5px] font-bold text-[#594AE0] hover:underline inline-flex items-center gap-0.5 shrink-0"
                            >
                              <RotateCcw className="w-2.5 h-2.5" />
                              {member.state === 'blocked' && member.blockedKind === 'region' ? '解除限制' : '解除冷却'}
                            </button>
                          </div>
                        ) : member?.quotaProbationAt ? (
                          <div className="flex items-center gap-2 flex-wrap justify-end">
                            <span
                              title={[
                                member.quotaTriggeredAt
                                  ? `上次限额触发：${formatCompactDateTime(member.quotaTriggeredAt, now)}（第 ${member.quotaHits ?? 1} 次）`
                                  : null,
                                member.quotaScope === 'video'
                                  ? '视频任务将自动排在所有健康账号之后（仅全池无健康号时轻探复检）；生图与配音不受影响'
                                  : '任务将自动排在所有健康账号之后（仅全池无健康号时轻探复检）',
                                '成功交付新成品或点击「恢复优先」即可立即转正',
                              ]
                                .filter(Boolean)
                                .join('\n')}
                              className="px-2 py-0.5 rounded-full bg-[#FFF4DF] text-[#B86812] text-[10.5px] font-extrabold inline-flex items-center gap-1"
                            >
                              <Clock className="w-3 h-3 shrink-0" />
                              {member.quotaScope === 'video' ? '视频限额观察中 · 仅兜底' : '限额观察中 · 仅兜底'}
                            </span>
                            <button
                              type="button"
                              onClick={() => void handleClearCooldown(account.id, account.name)}
                              className="text-[10.5px] font-bold text-[#594AE0] hover:underline inline-flex items-center gap-0.5 shrink-0"
                            >
                              <RotateCcw className="w-2.5 h-2.5" />
                              恢复优先
                            </button>
                          </div>
                        ) : member && member.state !== 'ready' ? (
                          <span className="px-2 py-0.5 rounded-full bg-[#FFF4DF] text-[#B86812] text-[10.5px] font-bold">
                            {POOL_STATE_LABELS[member.state]}
                          </span>
                        ) : summary.signedOut ? (
                          <button
                            type="button"
                            onClick={() => onOtpReloginAccount(account)}
                            className="px-2.5 py-0.5 rounded-full bg-[#FFE6EE] hover:bg-[#EC5278] text-[#C93352] hover:text-white text-[10.5px] font-extrabold inline-flex items-center gap-1 transition"
                          >
                            <KeyRound className="w-3 h-3 shrink-0" />
                            OTP 原地重登
                          </button>
                        ) : summary.challenge ? (
                          <button
                            type="button"
                            onClick={() => onLaunchAccount(account.id)}
                            className="px-2.5 py-0.5 rounded-full bg-[#FFF4DF] hover:bg-[#F59E0B] text-[#B86812] hover:text-white text-[10.5px] font-extrabold inline-flex items-center gap-1 transition"
                          >
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            开窗验证
                          </button>
                        ) : hasProxyProblem || summary.proxyBlocked ? (
                          <button
                            type="button"
                            onClick={() => onEditAccount(account)}
                            className="px-2.5 py-0.5 rounded-full bg-[#FFE6EE] hover:bg-[#EC5278] text-[#C93352] hover:text-white text-[10.5px] font-extrabold inline-flex items-center gap-1 transition"
                          >
                            <AlertTriangle className="w-3 h-3 shrink-0" />
                            检查节点
                          </button>
                        ) : item.hasQuotaQueryError ? (
                          <button
                            type="button"
                            disabled={isRefreshing}
                            onClick={() => void handleRefreshOne(account.id)}
                            className="px-2.5 py-0.5 rounded-full bg-[#F1F0FA] hover:bg-[#6E5FF2] text-[#5D627E] hover:text-white text-[10.5px] font-bold inline-flex items-center gap-1 transition disabled:opacity-50"
                          >
                            <RefreshCw className={`w-3 h-3 shrink-0 ${isRefreshing ? 'animate-spin' : ''}`} />
                            重试查额
                          </button>
                        ) : isOnline ? (
                          <span className="px-2 py-0.5 rounded-full bg-[#DEF6F0] text-[#0E7D67] text-[10.5px] font-bold">
                            网页在线 · 可接单
                          </span>
                        ) : (
                          <span className="px-2 py-0.5 rounded-full bg-[#F1F0FA] text-[#5D627E] text-[10.5px] font-bold">
                            {inPool ? '就绪待命' : '已移出池'}
                          </span>
                        )}
                      </div>
                    </div>
                  </div>
                </KineticCard>
              );
            })
          )}
        </div>
      </div>

      {/* Right Telemetry & Controls Observatory Column (responsive width 268px -> 304px) */}
      <aside className="w-[268px] xl:w-[304px] shrink-0 flex flex-col gap-3.5 overflow-y-auto pb-4">
        {/* Fleet Quota Summary Card */}
        <section className="rounded-[24px] bg-white/86 border border-white p-4 shadow-[0_14px_34px_-20px_rgba(92,78,220,0.3)] space-y-3.5">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-xl bg-gradient-to-br from-[#6E5FF2] to-[#2EC9A7] text-white flex items-center justify-center shrink-0">
              <Gauge className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-[13.5px] font-extrabold text-[#1A1B2E]">全局弹药总览</h3>
              <p className="text-[10.5px] text-[#6C7290] truncate">无需建项目即可掌控全池状态</p>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-2">
            <div className="rounded-2xl bg-[#F5F4FD] px-3 py-2.5">
              <div className="text-[10.5px] font-semibold text-[#646A87]">已入池账号</div>
              <div className="mt-0.5 font-display text-[19px] font-extrabold text-[#1A1B2E] tabular-nums flex items-baseline gap-1">
                <OdometerNumber value={telemetry.inPoolCount} />
                <span className="text-[11.5px] font-bold text-[#8A8FA9]">/ {telemetry.total}</span>
              </div>
            </div>

            <div className="rounded-2xl bg-[#ECFBF6] px-3 py-2.5">
              <div className="text-[10.5px] font-semibold text-[#128770]">额度充足</div>
              <div className="mt-0.5 font-display text-[19px] font-extrabold text-[#0E7D67] tabular-nums flex items-baseline gap-1">
                <OdometerNumber value={telemetry.healthyCount} />
                <span className="text-[10.5px] font-bold text-[#128770]/75">
                  {telemetry.busyCount > 0 ? `· ${telemetry.busyCount} 制作` : '个'}
                </span>
              </div>
            </div>

            <div className="rounded-2xl bg-[#FFF6E6] px-3 py-2.5">
              <div className="text-[10.5px] font-semibold text-[#B86812]">低额 / 耗尽</div>
              <div className="mt-0.5 font-display text-[18px] font-extrabold text-[#B86812] tabular-nums">
                <OdometerNumber value={telemetry.lowOrEmptyCount} />
              </div>
            </div>

            <div className="rounded-2xl bg-[#FFEBF0] px-3 py-2.5">
              <div className="text-[10.5px] font-semibold text-[#C93352]">需处理</div>
              <div className="mt-0.5 font-display text-[18px] font-extrabold text-[#C93352] tabular-nums">
                <OdometerNumber value={telemetry.attentionCount} />
              </div>
            </div>
          </div>

          <div className="rounded-2xl bg-[#F8F7FE] p-3 space-y-1.5">
            <div className="flex items-center justify-between text-[11.5px]">
              <span className="font-bold text-[#3B3E58]">平均周剩余额度</span>
              <span className="font-extrabold text-[#594AE0] tabular-nums">
                {telemetry.avgRemaining !== null ? `${telemetry.avgRemaining}%` : '待刷新'}
              </span>
            </div>
            <div className="h-2 rounded-full bg-[#E7E5F8] overflow-hidden">
              <div
                className="h-full rounded-full bg-gradient-to-r from-[#6E5FF2] to-[#2EC9A7] transition-all duration-500"
                style={{ width: `${telemetry.avgRemaining ?? 0}%` }}
              />
            </div>
            <div className="flex items-center justify-between text-[10.5px] text-[#7A809C]">
              <span>已查 {telemetry.queriedCount} / {telemetry.total}</span>
              <span className="truncate ml-2">
                {telemetry.earliestResetMs
                  ? formatQuotaResetCountdown(telemetry.earliestResetMs, now)
                  : '点「批量刷新额度」查询'}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-2 gap-1.5">
            <button
              type="button"
              disabled={bulkSaving || accounts.length === 0}
              onClick={() => void handleBulkPoolUpdate('all')}
              className="py-1.5 px-2 rounded-xl bg-[#F2F0FD] hover:bg-[#E7E3FC] text-[#4C3CC8] text-[11.5px] font-bold transition disabled:opacity-45"
            >
              全部加入池
            </button>
            <button
              type="button"
              disabled={bulkSaving || accounts.length === 0}
              onClick={() => void handleBulkPoolUpdate('healthy_only')}
              className="py-1.5 px-2 rounded-xl bg-[#E7F8F3] hover:bg-[#D5F2E9] text-[#0E7D67] text-[11.5px] font-bold transition disabled:opacity-45"
            >
              仅保留可用号
            </button>
          </div>

          <button
            type="button"
            disabled={batchTestingIp || accounts.length === 0}
            onClick={onBatchTestIp}
            className="w-full py-2 px-3 rounded-xl bg-white border border-[#6E5FF2]/16 hover:border-[#6E5FF2]/40 text-[#37336D] text-[11.5px] font-bold inline-flex items-center justify-center gap-1.5 transition disabled:opacity-45"
          >
            <Radar className={`w-3.5 h-3.5 ${batchTestingIp ? 'animate-spin' : ''}`} />
            {batchTestingIp ? '正在批量测速出口 IP...' : '批量检测全部账号出口 IP'}
          </button>
        </section>

        {/* Smart Quota Scheduling & Default Parallel Card */}
        <section className="rounded-[24px] bg-white/84 border border-white p-4 space-y-2.5 shadow-xs">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-[12.5px] font-extrabold text-[#1A1B2E]">
              <Sparkles className="w-4 h-4 text-[#6E5FF2] shrink-0" />
              智能余量调度
            </div>
            <label className="flex items-center gap-1.5 text-[11px] font-semibold text-[#5D627E] shrink-0">
              默认并发
              <select
                value={globalAccountPool.defaultParallel}
                onChange={(e) => void handleParallelChange(Number(e.target.value))}
                className="px-2 py-0.5 rounded-lg bg-[#F1F0FF] text-[#4C3CC8] font-bold focus:outline-none cursor-pointer"
              >
                {[1, 2, 3, 4].map((n) => (
                  <option key={n} value={n}>
                    {n} 段
                  </option>
                ))}
              </select>
            </label>
          </div>
          <p className="text-[11px] leading-relaxed text-[#626883]">
            后台制片自动优先派单给<strong className="text-[#1A1B2E]">周剩余额度最高</strong>的号；此处配置自动作为新项目默认池，已有项目可在「项目协作 → 协作配置」中一键同步。
          </p>
          <div className="flex items-center justify-between pt-1 border-t border-[#6E5FF2]/[0.08]">
            <span className="text-[11px] font-semibold text-[#6C7290] inline-flex items-center gap-1 truncate">
              <FolderKanban className="w-3.5 h-3.5 text-[#6E5FF2] shrink-0" />
              {desk.projects.length > 0
                ? `${desk.projects.length} 个协作项目`
                : '尚未接入项目'}
            </span>
            <button
              type="button"
              onClick={onOpenProjects}
              className="text-[11px] font-bold text-[#594AE0] hover:underline inline-flex items-center gap-0.5 shrink-0"
            >
              项目协作 <ArrowUpRight className="w-3 h-3" />
            </button>
          </div>
        </section>

        {/* Email OTP Batch Import Feature Card */}
        <section className="rounded-[24px] bg-gradient-to-br from-[#F1EEFF] via-[#F6F5FF] to-[#E9FBF5] border border-white p-4 space-y-2.5 shadow-xs">
          <div className="flex items-center gap-2">
            <span className="w-7 h-7 rounded-xl bg-[#6E5FF2] text-white flex items-center justify-center shrink-0">
              <MailPlus className="w-4 h-4" />
            </span>
            <div className="min-w-0">
              <h3 className="text-[12.5px] font-extrabold text-[#1A1B2E]">邮箱 OTP 批量自动加号</h3>
              <p className="text-[10.5px] text-[#5D627E] truncate">粘贴「邮箱 | 收件箱链接」全自动登录</p>
            </div>
          </div>
          <ul className="text-[11px] text-[#535875] space-y-1 pl-0.5">
            <li className="flex items-center gap-1.5">
              <CheckCircle2 className="w-3 h-3 text-[#179E84] shrink-0" />
              自动分配互不重复节点与指纹
            </li>
            <li className="flex items-center gap-1.5">
              <CheckCircle2 className="w-3 h-3 text-[#179E84] shrink-0" />
              自动收 6 位验证码登录并查额度
            </li>
            <li className="flex items-center gap-1.5">
              <CheckCircle2 className="w-3 h-3 text-[#179E84] shrink-0" />
              遇人机验证暂停，一键开窗手过
            </li>
          </ul>
          <div className="flex items-center gap-2 pt-1">
            <button
              type="button"
              onClick={onOpenOtpImport}
              className="flex-1 py-2 rounded-full btn-iris-pill text-[12px] font-bold"
            >
              开始 OTP 批量导入
            </button>
            <button
              type="button"
              onClick={onCreateAccount}
              title="新建单个账号"
              className="w-8 h-8 rounded-full bg-white hover:bg-[#F3F2FC] text-[#4C3CC8] border border-[#6E5FF2]/18 flex items-center justify-center shrink-0"
            >
              <Plus className="w-4 h-4" />
            </button>
          </div>
        </section>
      </aside>
    </div>
  );
};
