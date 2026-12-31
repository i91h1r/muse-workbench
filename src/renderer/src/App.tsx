import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeft,
  ArrowRight,
  Download,
  ExternalLink,
  Fingerprint,
  Globe,
  Home,
  Languages,
  Loader2,
  Moon,
  Plus,
  Power,
  Radar,
  RefreshCw,
  Search,
  ShieldAlert,
  X,
} from 'lucide-react';
import type {
  AccountRecord,
  ActivePageStatus,
  AssetRecord,
  CapturedMediaItem,
  DownloadProgressEvent,
  TranslateTargetLang,
  WorkbenchBootstrapState,
} from '../../shared/types';
import { formatAccountNodeLabel, formatShortNodeName } from '../../shared/nodeDisplay';
import { normalizeAddressInput } from '../../shared/urlNavigation';
import { AccountModal } from './components/AccountModal';
import { AccountPoolView } from './components/AccountPoolView';
import { AmbientAuroraStage } from './components/AmbientAuroraStage';
import { AssetLibrary } from './components/AssetLibrary';
import { BatchAccountModal } from './components/BatchAccountModal';
import { BatchDownloadDirModal } from './components/BatchDownloadDirModal';
import { CollectorStageHome } from './components/CollectorStageHome';
import { DownloadDrawer } from './components/DownloadDrawer';
import { MagneticButton } from './components/MagneticButton';
import { MediaCaptureDrawer } from './components/MediaCaptureDrawer';
import { MuseBatchOtpModal } from './components/MuseBatchOtpModal';
import { MuseMascot } from './components/MuseMascot';
import { NewTabCanvas } from './components/NewTabCanvas';
import { NodePoolView } from './components/NodePoolView';
import { SettingsView } from './components/SettingsView';
import { ProjectsView } from './components/ProjectsView';
import { isAccountInGlobalPool } from '../../shared/museQuota';
import { summarizeTasks } from '../../shared/taskProgress';
import type { DeskState } from '../../shared/collaboration';
import { Sidebar, type NavMode } from './components/Sidebar';
import { resolvePastelTheme } from './utils/pastelPalette';
import { useAutoDismiss } from './utils/useAutoDismiss';

export default function App() {
  const [state, setState] = useState<WorkbenchBootstrapState | null>(null);
  const [navMode, setNavMode] = useState<NavMode>('workbench');
  const [desk, setDesk] = useState<DeskState>({ projects: [], background: false });
  const projectCursor = useRef({ root: '', key: '' });
  const pendingTasks = useMemo(() => desk.projects.reduce(
    (n, p) => n + summarizeTasks(p.tasks).pending, 0,
  ), [desk]);

  useEffect(() => {
    const off = window.museApi.onProjectState(setDesk);
    void window.museApi.projectAction({ type: 'refresh' }).then(setDesk).catch(console.error);
    return off;
  }, []);
  const [assets, setAssets] = useState<AssetRecord[]>([]);
  const [selectedAccountId, setSelectedAccountId] = useState<string | null>(null);
  const [focusedAccountId, setFocusedAccountId] = useState<string | null>(null);
  const [openError, setOpenError] = useState<string | null>(null);
  const [probeBanner, setProbeBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const probeBannerHoverHandlers = useAutoDismiss(
    Boolean(probeBanner),
    () => setProbeBanner(null),
    probeBanner?.kind === 'err' ? 7000 : 4000,
    probeBanner ? `${probeBanner.kind}:${probeBanner.text}` : null,
  );
  const [pageStatus, setPageStatus] = useState<ActivePageStatus | null>(null);
  const [probingIp, setProbingIp] = useState(false);
  const [openingAccountId, setOpeningAccountId] = useState<string | null>(null);
  const [addressInput, setAddressInput] = useState('https://muse.ai');
  const [editingAddress, setEditingAddress] = useState(false);
  const [batchTestingIp, setBatchTestingIp] = useState(false);
  const [restartingEngine, setRestartingEngine] = useState(false);
  const [translateLang, setTranslateLang] = useState<TranslateTargetLang>('zh-CN');

  // Studio Overview filter controls
  const [searchQuery, setSearchQuery] = useState('');
  const [activeGroupTab, setActiveGroupTab] = useState<string>('ALL');

  const [showBatchAccounts, setShowBatchAccounts] = useState(false);
  const [showOtpImport, setShowOtpImport] = useState(false);
  const [otpTargetAccount, setOtpTargetAccount] = useState<AccountRecord | null>(null);
  const [showBatchDownloadDir, setShowBatchDownloadDir] = useState(false);
  const [editingAccount, setEditingAccount] = useState<AccountRecord | null | 'new'>(null);
  const [showDownloads, setShowDownloads] = useState(false);
  const [showMediaCapture, setShowMediaCapture] = useState(false);
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false);
  const [capturedByAccount, setCapturedByAccount] = useState<Record<string, CapturedMediaItem[]>>(
    {},
  );

  const stageRef = useRef<HTMLDivElement | null>(null);
  const selectAccountRef = useRef<(accountId: string) => void>(() => {});
  const otpImportBusyRef = useRef(false);

  const refreshBootstrap = useCallback(async () => {
    const [next, assetList] = await Promise.all([
      window.museApi.getBootstrapState(),
      window.museApi.listAssets(),
    ]);
    setState(next);
    setAssets(assetList);
  }, []);

  useEffect(() => {
    void refreshBootstrap();
    const unsubState = window.museApi.onStateChanged((next) => setState(next));
    const unsubDownload = window.museApi.onDownloadProgress((evt: DownloadProgressEvent) => {
      setState((prev) => {
        if (!prev) return prev;
        const idx = prev.downloads.findIndex((d) => d.id === evt.id);
        const downloads =
          idx === -1
            ? [evt, ...prev.downloads].slice(0, 100)
            : prev.downloads.map((d, i) => (i === idx ? evt : d));
        return { ...prev, downloads };
      });
    });
    const unsubAsset = window.museApi.onAssetAdded((asset) => {
      setAssets((prev) => [asset, ...prev.filter((a) => a.id !== asset.id)]);
    });
    const unsubPage = window.museApi.onPageStatus((status) => {
      setPageStatus(status);
    });
    const unsubCaptured = window.museApi.onMediaCaptured(({ accountId, items }) => {
      setCapturedByAccount((prev) => ({ ...prev, [accountId]: items }));
    });
    const unsubFocus = window.museApi.onFocusAccount?.((accountId) => {
      setShowBatchAccounts(false);
      // 若正在运行 OTP 批量登录或等待人机验证，绝不因点通知静默销毁登录窗口
      if (!otpImportBusyRef.current) {
        setShowOtpImport(false);
        setOtpTargetAccount(null);
      }
      setShowBatchDownloadDir(false);
      setEditingAccount(null);
      setShowDownloads(false);
      setShowMediaCapture(false);
      selectAccountRef.current(accountId);
    });
    return () => {
      unsubState();
      unsubDownload();
      unsubAsset();
      unsubPage();
      unsubCaptured();
      unsubFocus?.();
    };
  }, [refreshBootstrap]);

  useEffect(() => {
    if (!selectedAccountId) {
      setShowMediaCapture(false);
      return;
    }
    setFocusedAccountId(selectedAccountId);
    void window.museApi.listCapturedMedia(selectedAccountId).then((items) => {
      setCapturedByAccount((prev) => ({ ...prev, [selectedAccountId]: items }));
    });
  }, [selectedAccountId]);

  const selectedAccount = useMemo(
    () => state?.accounts.find((a) => a.id === selectedAccountId) ?? null,
    [state, selectedAccountId],
  );

  const selectedAccountTabsState = useMemo(() => {
    if (!state || !selectedAccountId) return null;
    return state.accountTabs?.[selectedAccountId] ?? null;
  }, [state, selectedAccountId]);

  const activeTab = useMemo(() => {
    if (!selectedAccountTabsState || selectedAccountTabsState.tabs.length === 0) return null;
    return (
      selectedAccountTabsState.tabs.find((t) => t.tabId === selectedAccountTabsState.activeTabId) ??
      selectedAccountTabsState.tabs[0]
    );
  }, [selectedAccountTabsState]);

  const livePageUrl =
    selectedAccount && selectedAccount.runtimeState !== 'hibernated'
      ? activeTab
        ? activeTab.isBlank
          ? ''
          : activeTab.url
        : pageStatus && pageStatus.accountId === selectedAccount.id && pageStatus.url
          ? pageStatus.url
          : 'https://muse.ai'
      : selectedAccount
        ? 'https://muse.ai'
        : '';

  useEffect(() => {
    if (!editingAddress) {
      setAddressInput(livePageUrl);
    }
  }, [livePageUrl, editingAddress, selectedAccountId, activeTab?.tabId]);

  const selectedAccountIndex = useMemo(() => {
    if (!state || !selectedAccountId) return 0;
    const idx = state.accounts.findIndex((a) => a.id === selectedAccountId);
    return idx >= 0 ? idx : 0;
  }, [state, selectedAccountId]);

  const selectedCapturedMedia = useMemo(
    () => (selectedAccountId ? capturedByAccount[selectedAccountId] ?? [] : []),
    [capturedByAccount, selectedAccountId],
  );

  const selectedPrimaryCapturedCount = useMemo(
    () => selectedCapturedMedia.filter((item) => item.precisionTier !== 'secondary').length,
    [selectedCapturedMedia],
  );

  const hasModalOpen =
    showBatchAccounts ||
    showOtpImport ||
    showBatchDownloadDir ||
    editingAccount !== null ||
    showDownloads ||
    showMediaCapture;
  const engineBlocked = Boolean(
    state && !state.engineRunning && selectedAccount && selectedAccount.proxyMode !== 'system',
  );
  const effectiveBlockError = engineBlocked
    ? state?.engineError || '代理引擎已停止运行，已阻断页面访问以防止真实 IP 泄漏'
    : openError;

  const shouldShowEmbeddedView =
    navMode === 'workbench' &&
    !hasModalOpen &&
    Boolean(selectedAccount) &&
    selectedAccount?.runtimeState === 'embedded' &&
    !effectiveBlockError &&
    !activeTab?.isBlank;

  useEffect(() => {
    if (shouldShowEmbeddedView && stageRef.current) {
      const rect = stageRef.current.getBoundingClientRect();
      void window.museApi.setWorkspaceBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    }
    void window.museApi.setOverlayVisible(shouldShowEmbeddedView);
  }, [
    shouldShowEmbeddedView,
    hasModalOpen,
    navMode,
    selectedAccountId,
    state?.activeAccountId,
    activeTab?.tabId,
    activeTab?.isBlank,
  ]);

  useEffect(() => {
    const el = stageRef.current;
    if (!el) return;
    const syncBounds = () => {
      const rect = el.getBoundingClientRect();
      void window.museApi.setWorkspaceBounds({
        x: rect.left,
        y: rect.top,
        width: rect.width,
        height: rect.height,
      });
    };
    syncBounds();
    const timer = window.setTimeout(syncBounds, 280);
    const observer = new ResizeObserver(syncBounds);
    observer.observe(el);
    window.addEventListener('resize', syncBounds);
    return () => {
      window.clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener('resize', syncBounds);
    };
  }, [state !== null, selectedAccountId, navMode, sidebarCollapsed]);

  const groups = useMemo(() => {
    const set = new Set<string>();
    (state?.accounts ?? []).forEach((a) => set.add(a.groupName || '默认分组'));
    return Array.from(set);
  }, [state]);

  const awakeCount = useMemo(
    () => (state?.accounts ?? []).filter((a) => a.runtimeState !== 'hibernated').length,
    [state],
  );

  const filteredAccounts = useMemo(() => {
    const list = state?.accounts ?? [];
    const q = searchQuery.trim().toLowerCase();
    return list.filter((acc) => {
      if (activeGroupTab === '__ONLINE__' && acc.runtimeState === 'hibernated') return false;
      if (
        activeGroupTab !== 'ALL' &&
        activeGroupTab !== '__ONLINE__' &&
        acc.groupName !== activeGroupTab
      ) {
        return false;
      }
      if (!q) return true;
      const nodeLabel = formatAccountNodeLabel(acc, state?.manualProxies);
      return (
        acc.name.toLowerCase().includes(q) ||
        acc.groupName.toLowerCase().includes(q) ||
        acc.notes.toLowerCase().includes(q) ||
        (acc.boundNodeName ?? '').toLowerCase().includes(q) ||
        nodeLabel.shortName.toLowerCase().includes(q) ||
        (acc.lastExitIp ?? '').toLowerCase().includes(q)
      );
    });
  }, [state, searchQuery, activeGroupTab]);

  const activeDownloadingCount = useMemo(
    () => (state?.downloads ?? []).filter((d) => d.status === 'downloading').length,
    [state],
  );

  const duplicateEntries = useMemo(() => {
    if (!state) return [];
    const byId = new Map(state.accounts.map((a) => [a.id, a]));
    return Object.entries(state.duplicateNodes).map(([nodeName, accountIds]) => ({
      nodeName,
      shortLabel: formatShortNodeName(nodeName),
      accounts: accountIds
        .map((id) => byId.get(id))
        .filter((a): a is AccountRecord => Boolean(a)),
    }));
  }, [state]);

  const existingAccountNames = useMemo(
    () => (state?.accounts ?? []).map((a) => a.name),
    [state],
  );

  const effectiveFocusedAccountId = useMemo(() => {
    if (!state || state.accounts.length === 0) return null;
    if (focusedAccountId && state.accounts.some((a) => a.id === focusedAccountId)) {
      return focusedAccountId;
    }
    const firstOnline = state.accounts.find((a) => a.runtimeState !== 'hibernated');
    return firstOnline?.id ?? state.accounts[0]?.id ?? null;
  }, [state, focusedAccountId]);

  const handleGoHome = () => {
    setNavMode('workbench');
    setSelectedAccountId(null);
    setOpenError(null);
    setProbeBanner(null);
  };

  const handleSelectAccount = async (accountId: string) => {
    const targetAcc = state?.accounts.find((a) => a.id === accountId);
    setNavMode('workbench');
    setSelectedAccountId(accountId);
    setFocusedAccountId(accountId);
    setOpenError(null);
    setProbeBanner(null);
    setEditingAddress(false);
    if (!targetAcc || targetAcc.runtimeState === 'hibernated') {
      setOpeningAccountId(accountId);
    }
    const res = await window.museApi.openAccount(accountId);
    setOpeningAccountId((curr) => (curr === accountId ? null : curr));
    if (!res.ok) {
      setOpenError(res.error || '无法启动该账号');
    }
  };

  selectAccountRef.current = (accountId: string) => {
    void handleSelectAccount(accountId);
  };

  const handleAddressSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedAccount || Boolean(effectiveBlockError)) return;
    const normalized = normalizeAddressInput(addressInput);
    if (!normalized.ok) {
      setProbeBanner({ kind: 'err', text: normalized.error });
      return;
    }
    setAddressInput(normalized.url);
    setEditingAddress(false);
    if (selectedAccount.runtimeState === 'hibernated') {
      setOpeningAccountId(selectedAccount.id);
      const openRes = await window.museApi.openAccount(selectedAccount.id);
      setOpeningAccountId((curr) => (curr === selectedAccount.id ? null : curr));
      if (!openRes.ok) {
        setOpenError(openRes.error || '无法启动该账号');
        return;
      }
    }
    await window.museApi.navigateAccount(selectedAccount.id, 'url', normalized.url);
  };

  const handleCreateTab = useCallback(async (accountId: string, initialUrl?: string) => {
    setOpenError(null);
    setEditingAddress(false);
    const res = await window.museApi.createAccountTab(accountId, initialUrl);
    if (!res.ok && res.error) {
      setOpenError(res.error);
    }
  }, []);

  const handleCloseTab = useCallback(async (accountId: string, tabId: string) => {
    const res = await window.museApi.closeAccountTab(accountId, tabId, false);
    if (!res.ok && res.blockedByActiveDownloads) {
      const ok = window.confirm(
        `该账号有 ${res.blockedByActiveDownloads} 个文件正在下载，关闭最后一个标签会休眠账号并中断下载，确定继续吗？`,
      );
      if (ok) {
        await window.museApi.closeAccountTab(accountId, tabId, true);
      }
    }
  }, []);

  useEffect(() => {
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.key === '\\') {
        e.preventDefault();
        setSidebarCollapsed((v) => !v);
      }
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, []);

  useEffect(() => {
    if (navMode !== 'workbench' || !selectedAccount || hasModalOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === 't' && !effectiveBlockError) {
        e.preventDefault();
        void handleCreateTab(selectedAccount.id);
      } else if (key === 'w' && activeTab) {
        e.preventDefault();
        void handleCloseTab(selectedAccount.id, activeTab.tabId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [
    navMode,
    selectedAccount,
    hasModalOpen,
    effectiveBlockError,
    activeTab,
    handleCreateTab,
    handleCloseTab,
  ]);

  const handlePopOut = async (accountId: string) => {
    setOpenError(null);
    const res = await window.museApi.popOutAccount(accountId);
    if (!res.ok) {
      setNavMode('workbench');
      setSelectedAccountId(accountId);
      setOpenError(res.error || '无法弹出独立窗口');
    }
  };

  const handleHibernate = async (accountId: string) => {
    const res = await window.museApi.hibernateAccount(accountId, false);
    if (!res.ok && res.blockedByActiveDownloads) {
      const ok = window.confirm(
        `该账号有 ${res.blockedByActiveDownloads} 个文件正在下载，强制休眠会中断下载，确定继续吗？`,
      );
      if (ok) {
        await window.museApi.hibernateAccount(accountId, true);
      }
    }
  };

  const handleBatchHibernateAccounts = async (accountIds: string[]) => {
    const uniqueIds = Array.from(new Set(accountIds));
    if (uniqueIds.length === 0) return;

    let closedCount = 0;
    const blocked: Array<{ id: string; count: number }> = [];

    for (const id of uniqueIds) {
      const res = await window.museApi.hibernateAccount(id, false);
      if (res.ok) {
        closedCount += 1;
      } else if (res.blockedByActiveDownloads) {
        blocked.push({ id, count: res.blockedByActiveDownloads });
      }
    }

    let skippedCount = 0;
    if (blocked.length > 0) {
      const totalDownloads = blocked.reduce((sum, item) => sum + item.count, 0);
      const forceOk = window.confirm(
        `其中 ${blocked.length} 个账号共有 ${totalDownloads} 个文件正在下载，强制休眠会中断下载，确定一并关闭吗？`,
      );
      if (forceOk) {
        for (const item of blocked) {
          const forceRes = await window.museApi.hibernateAccount(item.id, true);
          if (forceRes.ok) closedCount += 1;
        }
      } else {
        skippedCount = blocked.length;
      }
    }

    if (closedCount > 0 && skippedCount > 0) {
      setProbeBanner({
        kind: 'ok',
        text: `已关闭 ${closedCount} 个在线账号释放内存，跳过 ${skippedCount} 个下载中账号`,
      });
    } else if (closedCount > 0) {
      setProbeBanner({
        kind: 'ok',
        text: `已关闭 ${closedCount} 个在线账号释放内存（保留登录态与指纹）`,
      });
    } else if (skippedCount > 0) {
      setProbeBanner({
        kind: 'err',
        text: `已取消关闭，保留 ${skippedCount} 个正在下载的账号`,
      });
    }
  };

  const handleTestExitIp = async (accountId: string) => {
    setProbingIp(true);
    setProbeBanner(null);
    const res = await window.museApi.testAccountExitIp(accountId);
    setProbingIp(false);
    if (!res.ok && res.error) {
      setProbeBanner({ kind: 'err', text: res.error });
    } else if (res.ok && res.ip) {
      setProbeBanner({
        kind: 'ok',
        text: `出口 IP：${res.country ? `${res.country} ` : ''}${res.ip}${
          res.timezone ? `，时区已同步 ${res.timezone}` : ''
        } (${res.latencyMs ?? '-'}ms)`,
      });
    }
  };

  const handleBatchTestExitIp = async () => {
    setBatchTestingIp(true);
    try {
      const res = await window.museApi.testAllAccountsExitIp();
      await refreshBootstrap();
      setProbeBanner({
        kind: 'ok',
        text: `已完成 ${res.completed} 个账号的出口 IP 与时区检测`,
      });
    } catch (err) {
      setProbeBanner({
        kind: 'err',
        text: err instanceof Error ? err.message : '批量检测出口 IP 失败',
      });
    } finally {
      setBatchTestingIp(false);
    }
  };

  const handleToggleTranslation = async (
    accountId: string,
    nextEnabled: boolean,
    targetLang: TranslateTargetLang,
  ) => {
    setProbeBanner(null);
    const res = await window.museApi.setAccountTranslation(accountId, nextEnabled, targetLang);
    if (!res.ok && res.error) {
      setProbeBanner({ kind: 'err', text: `页面翻译失败：${res.error}` });
    }
  };

  const handleRestartEngine = async () => {
    setRestartingEngine(true);
    const res = await window.museApi.restartProxyEngine();
    setRestartingEngine(false);
    await refreshBootstrap();
    if (res.ok && selectedAccountId) {
      setOpenError(null);
      const openRes = await window.museApi.openAccount(selectedAccountId);
      if (!openRes.ok && openRes.error) {
        setOpenError(openRes.error);
      }
    } else if (!res.ok && res.error) {
      setOpenError(res.error);
    }
  };

  if (!state) {
    return (
      <div className="collector-window-shell h-full w-full flex items-center justify-center text-[#1A1B2E] text-[13px] font-semibold gap-2.5">
        <MuseMascot size={28} interactive={false} />
        <Loader2 className="w-4 h-4 animate-spin text-[#6E5FF2]" />
        <span>正在唤醒 Muse 创作舞台...</span>
      </div>
    );
  }

  const isStudioHome = navMode === 'workbench' && !selectedAccount;
  const activeTheme = selectedAccount
    ? resolvePastelTheme(selectedAccount.colorTag, selectedAccountIndex)
    : null;
  const selectedNodeLabel = selectedAccount
    ? formatAccountNodeLabel(selectedAccount, state.manualProxies)
    : null;
  const sourceCount =
    state.nodeSources?.length ?? (state.nodeSource ? 1 : 0);
  const globalAccountPool = state.globalAccountPool ?? {
    enabledAccountIds: null,
    defaultParallel: 2,
  };
  const poolEnabledCount = state.accounts.filter((a) =>
    isAccountInGlobalPool(globalAccountPool, a.id),
  ).length;

  const stageHeaderMeta =
    navMode === 'projects'
      ? {
          title: '项目协作',
          subtitle: desk.projects.length ? `${desk.projects.length} 个项目 · ${pendingTasks} 项待处理` : '本地任务与交付记录',
        }
      : navMode === 'account-pool'
        ? {
            title: '全局账号池',
            subtitle: `${poolEnabledCount}/${state.accounts.length} 个已入池 · 支持主动周额度查询、余量优先调度与 OTP 批量加号`,
          }
      : navMode === 'library'
      ? {
          title: '素材画廊',
          subtitle:
            assets.length > 0
              ? `共归档 ${assets.length} 件作品`
              : '跨账号视频、图片与音频自动静默归档',
        }
      : navMode === 'nodes'
        ? {
            title: '代理节点池',
            subtitle:
              sourceCount > 0
                ? `${sourceCount} 个订阅源 · 共 ${state.nodes.length} 节点`
                : '支持多订阅叠加与单槽位热切换',
          }
        : navMode === 'settings'
          ? {
              title: '偏好设置',
              subtitle: '下载归档、高速下载节点与本地安全迁移',
            }
          : {
              title: '创作舞台',
              subtitle: `${state.accounts.length} 个独立隔离环境 · ${awakeCount} 个运行中`,
            };

  return (
    <div className="collector-window-shell h-full w-full flex overflow-hidden select-none">
      {/* Left Full-Height Liquid-Bridge Navigation Sidebar */}
      <Sidebar
        navMode={navMode}
        onChangeNavMode={(mode) => {
          setNavMode(mode);
          if (mode !== 'workbench') {
            setOpenError(null);
          }
        }}
        onGoHome={handleGoHome}
        accounts={state.accounts}
        manualProxies={state.manualProxies}
        museTaskStates={state.museTaskStates}
        activeAccountId={selectedAccountId}
        focusedAccountId={effectiveFocusedAccountId}
        nodeCount={state.nodes.length}
        poolEnabledCount={poolEnabledCount}
        assetCount={assets.length}
        pendingTasks={pendingTasks}
        engineRunning={state.engineRunning}
        activeDownloadingCount={activeDownloadingCount}
        collapsed={sidebarCollapsed}
        onToggleCollapsed={() => setSidebarCollapsed((v) => !v)}
        onSelectAccount={(id) => void handleSelectAccount(id)}
        onEditAccount={(acc) => setEditingAccount(acc)}
        onHibernateAccount={(id) => void handleHibernate(id)}
        onBatchHibernateAccounts={(ids) => void handleBatchHibernateAccounts(ids)}
        onAddAccount={() => setEditingAccount('new')}
        onRestartEngine={() => void handleRestartEngine()}
      />

      {/* Right Full-Height Luminous Havenly Aura Stage Container */}
      <div className="flex-1 min-w-0 h-full py-[6px] pr-[6px] pl-0 flex overflow-hidden">
        <div className="collector-stage-canvas relative flex-1 min-w-0 h-full rounded-[24px] overflow-hidden flex flex-col text-[#1A1B2E]">
          {/* Living Ambient Stage Aurora (strictly masked off leftmost 28px so sidebar liquid bridge stays pure #F6F7FC) */}
          {(isStudioHome || navMode !== 'workbench') && (
            <AmbientAuroraStage
              mode={navMode}
              accentHex={
                navMode === 'workbench' && effectiveFocusedAccountId
                  ? resolvePastelTheme(
                      state.accounts.find((a) => a.id === effectiveFocusedAccountId)?.colorTag,
                      0,
                    ).accent
                  : undefined
              }
            />
          )}
          {/* Right Primary Stage Body */}
          <div className="relative z-10 flex-1 flex flex-col min-w-0 h-full overflow-hidden">
          {/* Unified Airy Top Bar (for Studio Home / Library / Nodes / Settings) */}
          {(isStudioHome || navMode !== 'workbench') && (
            <header className="relative z-20 h-[58px] shrink-0 px-6 border-b border-[#6E5FF2]/[0.08] flex items-center justify-between gap-4 app-drag">
              <div
                key={stageHeaderMeta.title}
                className="stage-title-enter flex items-baseline gap-2.5 min-w-0"
              >
                <h1 className="font-display text-[21px] font-extrabold tracking-[-0.03em] text-[#1A1B2E] shrink-0">
                  {stageHeaderMeta.title}
                </h1>
                <span className="text-[12px] font-medium text-[#6C7290] truncate tabular-nums">
                  {stageHeaderMeta.subtitle}
                </span>
              </div>

              <div className="flex items-center gap-2.5 shrink-0 app-no-drag">
                {navMode === 'workbench' && (
                  <div className="search-pill-expand relative hidden md:block">
                    <Search className="w-3.5 h-3.5 text-[#8A8FA9] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
                    <input
                      value={searchQuery}
                      onChange={(e) => {
                        setSearchQuery(e.target.value);
                        if (selectedAccountId !== null) {
                          setSelectedAccountId(null);
                        }
                      }}
                      placeholder="搜索账号、国家节点或 IP..."
                      className="w-full h-8 pl-8 pr-3 rounded-full bg-white/84 hover:bg-white focus:bg-white border border-white focus:border-[#6E5FF2]/45 focus:ring-4 focus:ring-[#6E5FF2]/12 shadow-[0_4px_14px_-6px_rgba(78,68,165,0.18)] text-[12px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
                    />
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowDownloads(true)}
                  title="下载队列"
                  className="relative w-8 h-8 rounded-full bg-white/84 hover:bg-white border border-white text-[#4A4F6D] hover:text-[#594AE0] shadow-[0_4px_14px_-6px_rgba(78,68,165,0.18)] flex items-center justify-center transition"
                >
                  <Download className="w-3.5 h-3.5 stroke-[2.2]" />
                  {activeDownloadingCount > 0 && (
                    <span className="absolute -top-1 -right-1 min-w-[15px] h-[15px] px-1 rounded-full bg-[#6E5FF2] text-white text-[9.5px] font-extrabold flex items-center justify-center tabular-nums">
                      {activeDownloadingCount}
                    </span>
                  )}
                </button>

                <MagneticButton
                  type="button"
                  pull={4.5}
                  specular
                  onClick={() => setEditingAccount('new')}
                  className="btn-iris-pill h-[34px] pl-3.5 pr-1.5 rounded-full text-[12px] font-extrabold flex items-center gap-2"
                >
                  <span>新增账号</span>
                  <span className="cta-orb w-6 h-6 rounded-full bg-white/95 text-[#594AE0] flex items-center justify-center shrink-0">
                    <Plus className="w-3.5 h-3.5 stroke-[2.8]" />
                  </span>
                </MagneticButton>
              </div>
            </header>
          )}

          {/* Active Account Multi-Tab & Browser Chrome */}
          {!isStudioHome && navMode === 'workbench' && selectedAccount && activeTheme && (
            <header className="shrink-0 bg-white/88 backdrop-blur-xl border-b border-[#6E5FF2]/[0.08] flex flex-col">
              {/* Row 1: Account Badge + Multi-Tab Strip + New Tab (+) */}
              <div className="h-[40px] px-4 pt-1.5 flex items-center gap-2 app-drag">
                <button
                  type="button"
                  onClick={() => setEditingAccount(selectedAccount)}
                  className="h-7 px-3 rounded-full flex items-center gap-1.5 text-[12px] shrink-0 max-w-[155px] transition hover:brightness-[0.97] app-no-drag"
                  style={{ backgroundColor: activeTheme.bg }}
                  title="点击修改该账号的节点或指纹"
                >
                  <span
                    className="w-2 h-2 rounded-full shrink-0"
                    style={{ backgroundColor: activeTheme.accent }}
                  />
                  <span className="font-semibold text-[#1A1B2E] truncate">
                    {selectedAccount.name}
                  </span>
                </button>

                {state.museTaskStates?.[selectedAccount.id]?.phase === 'working' && (
                  <span
                    className="app-no-drag h-7 px-2.5 rounded-full bg-[#FFF4DF] border border-[#E5932A]/35 text-[#A65B08] text-[11px] font-bold flex items-center gap-1.5 shrink-0"
                    title="正在后台实时监测 Muse 生成进度，完成后将自动通知"
                  >
                    <span className="muse-work-dot w-[6px] h-[6px] rounded-full bg-[#E5932A] shrink-0" />
                    <span className="truncate max-w-[128px]">
                      {state.museTaskStates[selectedAccount.id]?.statusText || 'Muse 工作中'}
                    </span>
                  </span>
                )}

                <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-x-auto py-0.5 app-drag">
                  {(selectedAccountTabsState?.tabs ?? []).map((tab) => {
                    const isCurrent = tab.tabId === activeTab?.tabId;
                    return (
                      <div
                        key={tab.tabId}
                        onClick={() =>
                          void window.museApi.switchAccountTab(selectedAccount.id, tab.tabId)
                        }
                        className={`app-no-drag group h-7 pl-3 pr-1.5 rounded-full flex items-center gap-2 text-[12px] cursor-pointer select-none shrink-0 max-w-[205px] min-w-[96px] transition ${
                          isCurrent
                            ? 'bg-gradient-to-r from-[#7465F7] to-[#594AE0] text-white shadow-[0_6px_16px_-6px_rgba(98,84,235,0.52)]'
                            : 'bg-[#F0EFFB] hover:bg-[#E5E3FA] text-[#525773]'
                        }`}
                        title={tab.isBlank ? '新标签页' : tab.url}
                      >
                        {tab.isLoading && !tab.isBlank ? (
                          <Loader2 className="w-3 h-3 animate-spin shrink-0 opacity-75" />
                        ) : (
                          <span
                            className="w-2 h-2 rounded-full shrink-0"
                            style={{
                              backgroundColor: isCurrent ? '#A7F3D0' : activeTheme.accent,
                            }}
                          />
                        )}
                        <span className="truncate flex-1 font-medium">
                          {tab.title || '新标签页'}
                        </span>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleCloseTab(selectedAccount.id, tab.tabId);
                          }}
                          title="关闭标签页 (⌘W)"
                          className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 transition ${
                            isCurrent
                              ? 'hover:bg-white/22 text-white/80 hover:text-white'
                              : 'hover:bg-[#6E5FF2]/12 text-[#767B98] hover:text-[#1A1B2E]'
                          }`}
                        >
                          <X className="w-3 h-3 stroke-[2.2]" />
                        </button>
                      </div>
                    );
                  })}

                  <button
                    type="button"
                    disabled={Boolean(effectiveBlockError)}
                    onClick={() => void handleCreateTab(selectedAccount.id)}
                    title="新建标签页 (⌘T)"
                    className="w-7 h-7 rounded-full bg-[#F0EFFB] hover:bg-[#6E5FF2] text-[#594AE0] hover:text-white disabled:opacity-35 flex items-center justify-center shrink-0 transition"
                  >
                    <Plus className="w-3.5 h-3.5 stroke-[2.3]" />
                  </button>
                </div>
              </div>

              {/* Row 2: Browser Controls + Address Bar + Translate / Capture / Exit IP / Popout / Close */}
              <div className="h-[46px] px-4 pb-1 flex items-center justify-between gap-2.5 app-drag">
                <div className="flex items-center gap-2 min-w-0 flex-1">
                  <div className="flex items-center gap-0.5 bg-[#F0EFFB] rounded-full p-1 shrink-0">
                    <button
                      type="button"
                      disabled={
                        selectedAccount.runtimeState === 'hibernated' ||
                        Boolean(effectiveBlockError) ||
                        Boolean(activeTab?.isBlank)
                      }
                      onClick={() => void window.museApi.navigateAccount(selectedAccount.id, 'back')}
                      className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#525773] hover:text-[#1A1B2E] flex items-center justify-center transition"
                      title="后退"
                    >
                      <ArrowLeft className="w-3.5 h-3.5 stroke-[2]" />
                    </button>
                    <button
                      type="button"
                      disabled={
                        selectedAccount.runtimeState === 'hibernated' ||
                        Boolean(effectiveBlockError) ||
                        Boolean(activeTab?.isBlank)
                      }
                      onClick={() =>
                        void window.museApi.navigateAccount(selectedAccount.id, 'forward')
                      }
                      className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#525773] hover:text-[#1A1B2E] flex items-center justify-center transition"
                      title="前进"
                    >
                      <ArrowRight className="w-3.5 h-3.5 stroke-[2]" />
                    </button>
                    <button
                      type="button"
                      disabled={
                        selectedAccount.runtimeState === 'hibernated' ||
                        Boolean(effectiveBlockError) ||
                        Boolean(activeTab?.isBlank)
                      }
                      onClick={() =>
                        void window.museApi.navigateAccount(selectedAccount.id, 'reload')
                      }
                      className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#525773] hover:text-[#1A1B2E] flex items-center justify-center transition"
                      title="刷新"
                    >
                      <RefreshCw className="w-3.5 h-3.5 stroke-[2]" />
                    </button>
                    <button
                      type="button"
                      disabled={
                        selectedAccount.runtimeState === 'hibernated' || Boolean(effectiveBlockError)
                      }
                      onClick={() => void window.museApi.navigateAccount(selectedAccount.id, 'home')}
                      className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#525773] hover:text-[#1A1B2E] flex items-center justify-center transition"
                      title="回到 muse.ai"
                    >
                      <Home className="w-3.5 h-3.5 stroke-[2]" />
                    </button>
                  </div>

                  <form
                    onSubmit={(e) => void handleAddressSubmit(e)}
                    className="flex items-center flex-1 min-w-[140px] max-w-[480px]"
                  >
                    <input
                      value={addressInput}
                      disabled={Boolean(effectiveBlockError)}
                      onFocus={(e) => {
                        setEditingAddress(true);
                        e.currentTarget.select();
                      }}
                      onBlur={() => setEditingAddress(false)}
                      onChange={(e) => setAddressInput(e.target.value)}
                      placeholder="输入任意网址或搜索词，按回车访问..."
                      className="w-full h-9 px-3.5 rounded-full bg-[#F0EFFB] hover:bg-[#E8E6F9] focus:bg-white focus:ring-2 focus:ring-[#6E5FF2]/55 text-[12px] text-[#1A1B2E] placeholder:text-[#8A8FA9] disabled:opacity-40 transition"
                    />
                  </form>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <div
                    className={`app-no-drag h-9 rounded-full flex items-center overflow-hidden transition ${
                      activeTab?.translateEnabled
                        ? 'bg-[#DEF6F0] text-[#0E7D67]'
                        : 'bg-[#F0EFFB] text-[#1A1B2E]'
                    } ${
                      selectedAccount.runtimeState === 'hibernated' ||
                      Boolean(effectiveBlockError) ||
                      Boolean(activeTab?.isBlank)
                        ? 'opacity-35 pointer-events-none'
                        : ''
                    }`}
                  >
                    <button
                      type="button"
                      disabled={Boolean(activeTab?.isTranslating)}
                      onClick={() =>
                        void handleToggleTranslation(
                          selectedAccount.id,
                          !activeTab?.translateEnabled,
                          activeTab?.translateTargetLang || translateLang,
                        )
                      }
                      className={`h-full pl-3 pr-2 text-[12px] font-semibold flex items-center gap-1.5 transition ${
                        activeTab?.translateEnabled ? 'hover:bg-[#c9efe5]' : 'hover:bg-[#E5E3FA]'
                      }`}
                      title={
                        activeTab?.translateEnabled
                          ? '已开启整页与弹窗即时翻译，点击恢复原文'
                          : '将当前网页及弹窗即时翻译（不改指纹、不刷新页面）'
                      }
                    >
                      {activeTab?.isTranslating ? (
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                      ) : (
                        <Languages className="w-3.5 h-3.5 stroke-[2.1]" />
                      )}
                      {activeTab?.isTranslating
                        ? '翻译中'
                        : activeTab?.translateEnabled
                          ? '已译'
                          : '翻译'}
                    </button>
                    <select
                      aria-label="翻译目标语言"
                      value={activeTab?.translateTargetLang || translateLang}
                      onChange={(e) => {
                        const nextLang = e.target.value as TranslateTargetLang;
                        setTranslateLang(nextLang);
                        if (activeTab?.translateEnabled) {
                          void handleToggleTranslation(selectedAccount.id, true, nextLang);
                        }
                      }}
                      className={`h-full pl-1.5 pr-2 text-[11px] font-semibold bg-transparent border-l border-[#6E5FF2]/[0.12] focus:outline-none cursor-pointer ${
                        activeTab?.translateEnabled
                          ? 'text-[#0E7D67] hover:bg-[#c9efe5]'
                          : 'text-[#525773] hover:bg-[#E5E3FA]'
                      }`}
                      title="选择翻译目标语言"
                    >
                      <option value="zh-CN">中文</option>
                      <option value="en">EN</option>
                      <option value="ja">日语</option>
                      <option value="zh-TW">繁中</option>
                    </select>
                  </div>

                  <button
                    type="button"
                    disabled={selectedAccount.runtimeState === 'hibernated'}
                    onClick={() => setShowMediaCapture(true)}
                    className={`h-9 px-3.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5 disabled:opacity-35 transition tabular-nums ${
                      selectedPrimaryCapturedCount > 0
                        ? 'bg-[#ECE9FF] hover:bg-[#E0DBFF] text-[#4C3CC8]'
                        : 'bg-[#F0EFFB] hover:bg-[#E5E3FA] text-[#1A1B2E]'
                    }`}
                    title="精准抓取本页成品图片与视频，支持本地内存秒存与 8 线程高速下载"
                  >
                    <Radar className="w-3.5 h-3.5 stroke-[2.2]" />
                    抓资源
                    {selectedPrimaryCapturedCount > 0 && (
                      <span className="px-1.5 py-0.2 rounded-full bg-white text-[#594AE0] text-[10.5px] font-bold">
                        {selectedPrimaryCapturedCount}
                      </span>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={probingIp || selectedAccount.proxyMode === 'system'}
                    onClick={() => void handleTestExitIp(selectedAccount.id)}
                    className="h-9 px-3 rounded-full bg-[#F0EFFB] hover:bg-[#E5E3FA] text-[12px] text-[#1A1B2E] flex items-center gap-2 disabled:opacity-45 transition shrink-0"
                    title={`${selectedNodeLabel?.rawName || '未绑节点'}${
                      selectedAccount.lastExitIp ? ` · ${selectedAccount.lastExitIp}` : ''
                    }${
                      selectedAccount.lastExitTimezone
                        ? ` · ${selectedAccount.lastExitTimezone}`
                        : ''
                    }（点击检测出口 IP 并同步时区）`}
                  >
                    {probingIp ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin text-[#179E84] shrink-0" />
                    ) : (
                      <Globe className="w-3.5 h-3.5 text-[#179E84] stroke-[2.1] shrink-0" />
                    )}
                    <span className="font-semibold whitespace-nowrap">
                      {selectedNodeLabel?.withFlag || '未绑节点'}
                    </span>
                    {selectedAccount.proxyMode !== 'system' && (
                      <>
                        <span className="w-px h-3.5 bg-[#6E5FF2]/[0.16] shrink-0" />
                        <span
                          className={`text-[11.5px] text-[#525773] whitespace-nowrap tabular-nums ${
                            selectedAccount.lastExitIp ? 'font-mono' : 'font-medium'
                          }`}
                        >
                          {selectedAccount.lastExitIp || '测 IP'}
                        </span>
                      </>
                    )}
                  </button>

                  <button
                    type="button"
                    disabled={selectedAccount.runtimeState === 'hibernated'}
                    onClick={() =>
                      void window.museApi.navigateAccount(selectedAccount.id, 'fingerprint-check')
                    }
                    className="w-9 h-9 rounded-full bg-[#F0EFFB] hover:bg-[#E5E3FA] text-[#4A4F6D] hover:text-[#594AE0] disabled:opacity-30 flex items-center justify-center transition"
                    title="核验指纹与时区"
                  >
                    <Fingerprint className="w-4 h-4 stroke-[2]" />
                  </button>

                  <button
                    type="button"
                    onClick={() => void handlePopOut(selectedAccount.id)}
                    className="btn-ink-pill h-9 px-3.5 rounded-full text-[12px] font-semibold flex items-center gap-1.5"
                    title="无刷新弹出独立窗口（带全部标签页）"
                  >
                    <ExternalLink className="w-3.5 h-3.5" /> 独立窗口
                  </button>

                  {selectedAccount.runtimeState !== 'hibernated' && (
                    <button
                      type="button"
                      onClick={() => void handleHibernate(selectedAccount.id)}
                      className="h-9 px-3 rounded-full bg-[#F0EFFB] hover:bg-[#FFE4EC] text-[#525773] hover:text-[#D1345B] text-[12px] font-semibold flex items-center gap-1.5 transition"
                      title="关闭该账号网页并释放内存（保留登录状态和指纹）"
                    >
                      <Power className="w-3.5 h-3.5 stroke-[2.2]" /> 关闭账号
                    </button>
                  )}
                </div>
              </div>
            </header>
          )}

          {state.vaultDecryptFailed && (
            <div className="mx-5 mt-3 px-4 py-2.5 rounded-2xl bg-[#FEF1C3] text-[#7A4D04] text-[12px] flex items-center justify-between gap-3 shrink-0 z-10">
              <span className="flex items-center gap-2 font-medium">
                <AlertTriangle className="w-4 h-4 shrink-0 text-[#B57B05]" />
                本地钥匙串无法解密旧节点凭证，请重新导入配置或从加密备份恢复。
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => setNavMode('settings')}
                  className="px-3 py-1 rounded-full bg-white text-[#111216] text-[11.5px] font-medium"
                >
                  备份恢复
                </button>
                <button
                  type="button"
                  onClick={() => setNavMode('nodes')}
                  className="px-3 py-1 rounded-full bg-[#111216] text-white text-[11.5px] font-medium"
                >
                  重导节点池
                </button>
              </div>
            </div>
          )}

          {probeBanner && (
            <div
              {...probeBannerHoverHandlers}
              className={`mx-5 mt-3 px-4 py-2 rounded-2xl text-[12px] font-medium flex items-center justify-between gap-3 shrink-0 z-10 shadow-sm ${
                probeBanner.kind === 'ok'
                  ? 'bg-[#D2F6E1] text-[#0A5C38]'
                  : 'bg-[#FBDCE4] text-[#9E1C44]'
              }`}
            >
              <span className="truncate">{probeBanner.text}</span>
              <div className="flex items-center gap-2 shrink-0">
                {probeBanner.kind === 'err' && selectedAccount && (
                  <button
                    type="button"
                    onClick={() => setEditingAccount(selectedAccount)}
                    className="px-3 py-1 rounded-full bg-white text-[#111216] text-[11.5px]"
                  >
                    更换节点
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => setProbeBanner(null)}
                  className="px-2.5 py-1 rounded-full bg-black/[0.06] text-[#111216] text-[11.5px]"
                >
                  关闭
                </button>
              </div>
            </div>
          )}

          {/* Stage / Browser View Mount Target — MUST be app-no-drag when hosting WebContentsView so macOS never hijacks clicks/scroll */}
          <div
            ref={stageRef}
            className={`flex-1 relative flex min-h-0 overflow-hidden ${
              !isStudioHome && navMode === 'workbench'
                ? 'm-2.5 rounded-[18px] bg-white ring-1 ring-black/[0.06] app-no-drag'
                : ''
            }`}
          >
            {navMode === 'projects' ? (
              <div key="stage-projects" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <ProjectsView desk={desk} cursor={projectCursor}
                  accounts={state.accounts} museTaskStates={state.museTaskStates}
                  museQuotas={state.museQuotas} globalAccountPool={globalAccountPool}
                  onOpenAccountPool={() => setNavMode('account-pool')}
                  onAccount={handleSelectAccount}
                  targets={state.accounts.flatMap(account => (state.accountTabs[account.id]?.tabs ?? [])
                    .filter(tab => !tab.isLoading && /^https:\/\/(?:[\w-]+\.)*muse\.ai\//i.test(tab.url))
                    .map(({ tabId, title, url }, i) => ({
                      accountId: account.id, accountName: account.name, tabId, url, label: account.name + ' · ' + (i + 1) + ' · ' + title,
                    })))}
                  onOpen={async ({ accountId, tabId }) => {
                    if ((await window.museApi.switchAccountTab(accountId, tabId)).ok) await handleSelectAccount(accountId);
                    else throw new Error('原标签页已关闭');
                  }} />
              </div>
            ) : navMode === 'account-pool' ? (
              <div key="stage-account-pool" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <AccountPoolView
                  accounts={state.accounts}
                  manualProxies={state.manualProxies}
                  duplicateNodes={state.duplicateNodes}
                  museTaskStates={state.museTaskStates}
                  museQuotas={state.museQuotas ?? {}}
                  quotaBatchState={state.quotaBatchState}
                  globalAccountPool={globalAccountPool}
                  globalPoolMembers={state.globalPoolMembers ?? {}}
                  desk={desk}
                  engineRunning={state.engineRunning}
                  batchTestingIp={batchTestingIp}
                  onLaunchAccount={(id) => void handleSelectAccount(id)}
                  onEditAccount={(acc) => setEditingAccount(acc)}
                  onCreateAccount={() => setEditingAccount('new')}
                  onOpenBatchAccounts={() => setShowBatchAccounts(true)}
                  onOpenOtpImport={() => {
                    setOtpTargetAccount(null);
                    setShowOtpImport(true);
                  }}
                  onOtpReloginAccount={(acc) => {
                    setOtpTargetAccount(acc);
                    setShowOtpImport(true);
                  }}
                  onOpenProjects={() => setNavMode('projects')}
                  onBatchTestIp={() => void handleBatchTestExitIp()}
                  onRefreshBootstrap={() => void refreshBootstrap()}
                />
              </div>
            ) : navMode === 'settings' ? (
              <div key="stage-settings" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <SettingsView
                  settings={state.settings}
                  nodes={state.nodes}
                  vaultDecryptFailed={state.vaultDecryptFailed}
                  onUpdated={() => void refreshBootstrap()}
                  onOpenNodePool={() => setNavMode('nodes')}
                />
              </div>
            ) : navMode === 'nodes' ? (
              <div key="stage-nodes" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <NodePoolView
                  nodes={state.nodes}
                  accounts={state.accounts}
                  manualProxies={state.manualProxies}
                  nodeSource={state.nodeSource}
                  nodeSources={state.nodeSources ?? (state.nodeSource ? [state.nodeSource] : [])}
                  defaultSubProxy={state.settings.subscriptionFetchProxy ?? ''}
                  engineRunning={state.engineRunning}
                  onImported={() => void refreshBootstrap()}
                  onRestartEngine={() => void handleRestartEngine()}
                />
              </div>
            ) : navMode === 'library' ? (
              <div key="stage-library" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <AssetLibrary
                  assets={assets}
                  accounts={state.accounts}
                  onRefresh={async () => {
                    const list = await window.museApi.listAssets();
                    setAssets(list);
                  }}
                />
              </div>
            ) : effectiveBlockError ? (
              <div className="flex-1 flex items-center justify-center p-8 app-drag">
                <div className="max-w-sm w-full bg-[#FBDCE4]/75 rounded-[28px] p-8 text-center space-y-5 shadow-[0_18px_40px_-18px_rgba(209,52,71,0.28)]">
                  <div className="w-16 h-16 rounded-full bg-white mx-auto flex items-center justify-center text-[#D13447] shadow-sm">
                    <ShieldAlert className="w-7 h-7 stroke-[2]" />
                  </div>
                  <div className="space-y-2">
                    <h2 className="font-display text-[20px] font-semibold text-[#111216]">
                      已阻断直连访问
                    </h2>
                    <p className="text-[13px] text-[#5C3A45] leading-relaxed">
                      {effectiveBlockError}
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-2.5 pt-1 flex-wrap">
                    {engineBlocked && (
                      <button
                        type="button"
                        disabled={restartingEngine}
                        onClick={() => void handleRestartEngine()}
                        className="btn-ink-pill px-5 py-2.5 rounded-full text-[13px] font-medium disabled:opacity-45"
                      >
                        {restartingEngine ? '重启中...' : '重启代理引擎'}
                      </button>
                    )}
                    {selectedAccount && (
                      <button
                        type="button"
                        onClick={() => setEditingAccount(selectedAccount)}
                        className={`px-5 py-2.5 rounded-full text-[13px] font-medium ${
                          engineBlocked ? 'btn-white-pill' : 'btn-ink-pill'
                        }`}
                      >
                        调整节点
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setNavMode('nodes')}
                      className="btn-white-pill px-5 py-2.5 rounded-full text-[13px] font-medium"
                    >
                      打开节点池
                    </button>
                  </div>
                </div>
              </div>
            ) : selectedAccount?.runtimeState === 'popped_out' ? (
              <div className="flex-1 flex items-center justify-center p-8 app-drag">
                <div
                  className="max-w-sm w-full rounded-[28px] p-8 text-center space-y-5"
                  style={{ backgroundColor: activeTheme?.bg ?? '#D8EEFF' }}
                >
                  <div className="w-16 h-16 rounded-full bg-white mx-auto flex items-center justify-center text-[#111216] shadow-sm">
                    <ExternalLink className="w-7 h-7 stroke-[2]" />
                  </div>
                  <div className="space-y-1.5">
                    <h2 className="font-display text-[20px] font-semibold text-[#111216]">
                      {selectedAccount.name}
                    </h2>
                    <p className="text-[13px] text-[#3E4049]">
                      当前正在独立窗口中运行，收回主窗不刷新页面。
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-2.5 pt-1">
                    <button
                      type="button"
                      onClick={() => void window.museApi.dockAccountBack(selectedAccount.id)}
                      className="btn-ink-pill px-5 py-2.5 rounded-full text-[13px] font-medium"
                    >
                      收回主窗口
                    </button>
                    <button
                      type="button"
                      onClick={() => void handleSelectAccount(selectedAccount.id)}
                      className="btn-white-pill px-5 py-2.5 rounded-full text-[13px] font-medium"
                    >
                      前置窗口
                    </button>
                  </div>
                </div>
              </div>
            ) : isStudioHome ? (
              <div key="stage-home" className="stage-view-enter flex-1 flex min-w-0 min-h-0">
                <CollectorStageHome
                  accounts={state.accounts}
                  filteredAccounts={filteredAccounts}
                  manualProxies={state.manualProxies}
                  museTaskStates={state.museTaskStates}
                  museQuotas={state.museQuotas}
                  globalPoolMembers={state.globalPoolMembers}
                  duplicateNodes={state.duplicateNodes}
                  duplicateEntries={duplicateEntries}
                  groups={groups}
                  activeGroupTab={activeGroupTab}
                  awakeCount={awakeCount}
                  nodeCount={state.nodes.length}
                  assetCount={assets.length}
                  activeDownloadingCount={activeDownloadingCount}
                  engineRunning={state.engineRunning}
                  probingIp={probingIp}
                  batchTestingIp={batchTestingIp}
                  focusedAccountId={effectiveFocusedAccountId}
                  onFocusAccount={setFocusedAccountId}
                  onChangeGroupTab={setActiveGroupTab}
                  onLaunchAccount={(id) => void handleSelectAccount(id)}
                  onPopOutAccount={(id) => void handlePopOut(id)}
                  onEditAccount={(acc) => setEditingAccount(acc)}
                  onCreateAccount={() => setEditingAccount('new')}
                  onTestExitIp={(id) => void handleTestExitIp(id)}
                  onHibernateAccount={(id) => void handleHibernate(id)}
                  onOpenNodePool={() => setNavMode('nodes')}
                  onRestartEngine={() => void handleRestartEngine()}
                  onBatchTestIp={() => void handleBatchTestExitIp()}
                  onOpenBatchAccounts={() => setShowBatchAccounts(true)}
                  onOpenOtpImport={() => {
                    setOtpTargetAccount(null);
                    setShowOtpImport(true);
                  }}
                  onOpenAccountPool={() => setNavMode('account-pool')}
                  onOpenBatchDownloadDir={() => setShowBatchDownloadDir(true)}
                  onOpenLibrary={() => setNavMode('library')}
                  onOpenDownloads={() => setShowDownloads(true)}
                  onHibernateIdle={() => void window.museApi.hibernateOthers(selectedAccountId)}
                />
              </div>
            ) : selectedAccount && openingAccountId === selectedAccount.id ? (
              <div className="flex-1 flex items-center justify-center p-8 app-drag">
                <div className="max-w-sm w-full bg-white rounded-[28px] p-8 text-center space-y-4 shadow-[0_12px_36px_-12px_rgba(17,18,22,0.12)]">
                  <div
                    className="w-14 h-14 rounded-full mx-auto flex items-center justify-center"
                    style={{ backgroundColor: activeTheme?.bg ?? '#D8EEFF' }}
                  >
                    <Loader2 className="w-6 h-6 animate-spin text-[#111216]" />
                  </div>
                  <div className="space-y-1">
                    <h2 className="font-display text-[18px] font-semibold text-[#111216]">
                      正在启动 {selectedAccount.name}
                    </h2>
                    <p className="text-[12.5px] text-[#6E717C] leading-relaxed">
                      正在校验独立代理通道、同步时区与硬件指纹，并加载网页...
                    </p>
                  </div>
                </div>
              </div>
            ) : selectedAccount && selectedAccount.runtimeState === 'hibernated' ? (
              <div className="flex-1 flex items-center justify-center p-8 app-drag">
                <div
                  className="max-w-sm w-full rounded-[28px] p-8 text-center space-y-5"
                  style={{ backgroundColor: activeTheme?.bg ?? '#F5F1ED' }}
                >
                  <div className="w-16 h-16 rounded-full bg-white mx-auto flex items-center justify-center text-[#111216] shadow-sm">
                    <Moon className="w-7 h-7 stroke-[2]" />
                  </div>
                  <div className="space-y-1.5">
                    <h2 className="font-display text-[20px] font-semibold text-[#111216]">
                      {selectedAccount.name} 已休眠
                    </h2>
                    <p className="text-[13px] text-[#3E4049] leading-relaxed">
                      独立窗口关闭或休眠后已释放内存，本地登录状态与指纹均完整保留。
                    </p>
                  </div>
                  <div className="flex items-center justify-center gap-2.5 pt-1 flex-wrap">
                    <button
                      type="button"
                      onClick={() => void handleSelectAccount(selectedAccount.id)}
                      className="btn-ink-pill px-5 py-2.5 rounded-full text-[13px] font-semibold"
                    >
                      立即唤醒进入
                    </button>
                    <button
                      type="button"
                      onClick={() => void handlePopOut(selectedAccount.id)}
                      className="btn-white-pill px-4 py-2.5 rounded-full text-[13px] font-medium"
                    >
                      独立窗口打开
                    </button>
                  </div>
                </div>
              </div>
            ) : selectedAccount && activeTab?.isBlank ? (
              <NewTabCanvas
                account={selectedAccount}
                accountIndex={selectedAccountIndex}
                manualProxies={state.manualProxies}
                onNavigateUrl={(url) =>
                  void window.museApi.navigateAccount(selectedAccount.id, 'url', url)
                }
              />
            ) : null}
          </div>
        </div>
      </div>
      </div>

      {showBatchAccounts && (
        <BatchAccountModal
          nodeCount={state.nodes.length}
          existingNames={existingAccountNames}
          onClose={() => setShowBatchAccounts(false)}
          onCreated={() => {
            setShowBatchAccounts(false);
            void refreshBootstrap();
          }}
        />
      )}

      {showOtpImport && (
        <MuseBatchOtpModal
          nodeCount={state.nodes.length}
          accounts={state.accounts}
          museQuotas={state.museQuotas ?? {}}
          globalPoolMembers={state.globalPoolMembers ?? {}}
          importedOtpKeys={state.importedOtpKeys ?? []}
          importedOtpBindings={state.importedOtpBindings ?? {}}
          lockedTargetAccount={otpTargetAccount}
          onBusyChange={(busy) => {
            otpImportBusyRef.current = busy;
          }}
          onClose={() => {
            otpImportBusyRef.current = false;
            setShowOtpImport(false);
            setOtpTargetAccount(null);
          }}
          onCompleted={() => void refreshBootstrap()}
        />
      )}

      {showBatchDownloadDir && (
        <BatchDownloadDirModal
          accounts={state.accounts}
          initialSelectedIds={filteredAccounts.map((a) => a.id)}
          globalArchiveRoot={state.settings.archiveRoot}
          onClose={() => setShowBatchDownloadDir(false)}
          onApplied={(updatedCount) => {
            setShowBatchDownloadDir(false);
            setProbeBanner({
              kind: 'ok',
              text: `已更新 ${updatedCount} 个账号的下载目录，下次下载立即生效`,
            });
            void refreshBootstrap();
          }}
        />
      )}

      {editingAccount !== null && (
        <AccountModal
          account={editingAccount === 'new' ? null : editingAccount}
          accounts={state.accounts}
          existingNames={existingAccountNames}
          nodes={state.nodes}
          manualProxies={state.manualProxies}
          onClose={() => setEditingAccount(null)}
          onSaved={async (savedAccountId, shouldReload) => {
            setEditingAccount(null);
            setProbeBanner(null);
            await refreshBootstrap();
            if (savedAccountId) {
              setFocusedAccountId(savedAccountId);
            }
            if (savedAccountId && savedAccountId === selectedAccountId && shouldReload) {
              setOpenError(null);
              const res = await window.museApi.openAccount(savedAccountId);
              if (res.ok) {
                await window.museApi.navigateAccount(savedAccountId, 'reload');
              } else {
                setOpenError(res.error || '无法启动该账号');
              }
            }
          }}
        />
      )}

      {showDownloads && (
        <DownloadDrawer
          downloads={state.downloads}
          archiveRoot={state.settings.archiveRoot}
          onClose={() => setShowDownloads(false)}
        />
      )}

      {showMediaCapture && selectedAccount && (
        <MediaCaptureDrawer
          accountId={selectedAccount.id}
          accountName={selectedAccount.name}
          items={selectedCapturedMedia}
          downloadProxyNodeName={state.settings.downloadProxyNodeName}
          onClose={() => setShowMediaCapture(false)}
          onCleared={() =>
            setCapturedByAccount((prev) => ({ ...prev, [selectedAccount.id]: [] }))
          }
          onScanned={(scanned) =>
            setCapturedByAccount((prev) => ({ ...prev, [selectedAccount.id]: scanned }))
          }
          onOpenDownloads={() => setShowDownloads(true)}
        />
      )}
    </div>
  );
}
