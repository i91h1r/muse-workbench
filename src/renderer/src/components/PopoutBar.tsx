import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowLeft,
  ArrowRight,
  Download,
  Fingerprint,
  Globe,
  Home,
  Languages,
  Loader2,
  Minimize2,
  Plus,
  Power,
  Radar,
  RefreshCw,
  X,
} from 'lucide-react';
import type {
  AccountRecord,
  AccountTabsState,
  CapturedMediaItem,
  DownloadProgressEvent,
  ManualProxyRecord,
  TranslateTargetLang,
} from '../../../shared/types';
import { formatAccountNodeLabel } from '../../../shared/nodeDisplay';
import { normalizeAddressInput } from '../../../shared/urlNavigation';
import { resolvePastelTheme } from '../utils/pastelPalette';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { MediaCaptureDrawer } from './MediaCaptureDrawer';
import { NewTabCanvas } from './NewTabCanvas';

interface PopoutBarProps {
  accountId: string;
}

export const PopoutBar: React.FC<PopoutBarProps> = ({ accountId }) => {
  const [account, setAccount] = useState<AccountRecord | null>(null);
  const [manualProxies, setManualProxies] = useState<ManualProxyRecord[]>([]);
  const [tabsState, setTabsState] = useState<AccountTabsState | null>(null);
  const [engineRunning, setEngineRunning] = useState(true);
  const [restartingEngine, setRestartingEngine] = useState(false);
  const [activeDownloads, setActiveDownloads] = useState(0);
  const [probing, setProbing] = useState(false);
  const [probeError, setProbeError] = useState<string | null>(null);
  useAutoDismiss(Boolean(probeError), () => setProbeError(null), 7000, probeError);
  const [addressInput, setAddressInput] = useState('https://muse.ai');
  const [showMediaCapture, setShowMediaCapture] = useState(false);
  const [capturedMedia, setCapturedMedia] = useState<CapturedMediaItem[]>([]);
  const [downloadProxyNodeName, setDownloadProxyNodeName] = useState<string | null>(null);
  const [translateLang, setTranslateLang] = useState<TranslateTargetLang>('zh-CN');
  const editingAddressRef = useRef(false);

  const activeTab = useMemo(() => {
    if (!tabsState || tabsState.tabs.length === 0) return null;
    return tabsState.tabs.find((t) => t.tabId === tabsState.activeTabId) ?? tabsState.tabs[0];
  }, [tabsState]);

  useEffect(() => {
    const load = async () => {
      const [boot, captured] = await Promise.all([
        window.museApi.getBootstrapState(),
        window.museApi.listCapturedMedia(accountId),
      ]);
      setEngineRunning(boot.engineRunning);
      setAccount(boot.accounts.find((a) => a.id === accountId) ?? null);
      setManualProxies(boot.manualProxies ?? []);
      setTabsState(boot.accountTabs?.[accountId] ?? null);
      setDownloadProxyNodeName(boot.settings.downloadProxyNodeName);
      setCapturedMedia(captured);
      setActiveDownloads(
        boot.downloads.filter((d) => d.accountId === accountId && d.status === 'downloading').length,
      );
    };
    void load();

    const unsubState = window.museApi.onStateChanged((boot) => {
      setEngineRunning(boot.engineRunning);
      setAccount(boot.accounts.find((a) => a.id === accountId) ?? null);
      setManualProxies(boot.manualProxies ?? []);
      setTabsState(boot.accountTabs?.[accountId] ?? null);
      setDownloadProxyNodeName(boot.settings.downloadProxyNodeName);
    });
    const unsubDl = window.museApi.onDownloadProgress((evt: DownloadProgressEvent) => {
      if (evt.accountId !== accountId) return;
      void window.museApi.listDownloads().then((list) => {
        setActiveDownloads(
          list.filter((d) => d.accountId === accountId && d.status === 'downloading').length,
        );
      });
    });
    const unsubPage = window.museApi.onPageStatus((status) => {
      if (status.accountId === accountId && status.url && !editingAddressRef.current) {
        setAddressInput(status.url === 'about:blank' ? '' : status.url);
      }
    });
    const unsubCaptured = window.museApi.onMediaCaptured((payload) => {
      if (payload.accountId === accountId) {
        setCapturedMedia(payload.items);
      }
    });

    return () => {
      unsubState();
      unsubDl();
      unsubPage();
      unsubCaptured();
    };
  }, [accountId]);

  useEffect(() => {
    void window.museApi.setPopoutOverlayVisible(accountId, !showMediaCapture);
    return () => {
      void window.museApi.setPopoutOverlayVisible(accountId, true);
    };
  }, [accountId, showMediaCapture]);

  useEffect(() => {
    if (!editingAddressRef.current && activeTab) {
      setAddressInput(activeTab.isBlank ? '' : activeTab.url);
    }
  }, [activeTab?.tabId, activeTab?.url, activeTab?.isBlank]);

  const handleCreateTab = useCallback(async () => {
    editingAddressRef.current = false;
    await window.museApi.createAccountTab(accountId);
  }, [accountId]);

  const handleCloseTab = useCallback(
    async (tabId: string) => {
      const res = await window.museApi.closeAccountTab(accountId, tabId, false);
      if (!res.ok && res.blockedByActiveDownloads) {
        const ok = window.confirm(
          `该账号有 ${res.blockedByActiveDownloads} 个文件正在下载，关闭最后一个标签会中断下载并关闭窗口，确定继续吗？`,
        );
        if (ok) {
          await window.museApi.closeAccountTab(accountId, tabId, true);
        }
      }
    },
    [accountId],
  );

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (!e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return;
      const key = e.key.toLowerCase();
      if (key === 't') {
        e.preventDefault();
        void handleCreateTab();
      } else if (key === 'w' && activeTab) {
        e.preventDefault();
        void handleCloseTab(activeTab.tabId);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeTab, handleCreateTab, handleCloseTab]);

  const handleAddressSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const normalized = normalizeAddressInput(addressInput);
    if (!normalized.ok) return;
    setAddressInput(normalized.url);
    editingAddressRef.current = false;
    await window.museApi.navigateAccount(accountId, 'url', normalized.url);
  };

  const handleTestIp = async () => {
    setProbing(true);
    setProbeError(null);
    const res = await window.museApi.testAccountExitIp(accountId);
    setProbing(false);
    if (!res.ok && res.error) {
      setProbeError(res.error);
    }
  };

  const handleHibernate = async () => {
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

  const handleRestartEngine = async () => {
    setRestartingEngine(true);
    await window.museApi.restartProxyEngine();
    setRestartingEngine(false);
  };

  const handleToggleTranslation = async (nextEnabled: boolean, targetLang: TranslateTargetLang) => {
    setProbeError(null);
    const res = await window.museApi.setAccountTranslation(accountId, nextEnabled, targetLang);
    if (!res.ok && res.error) {
      setProbeError(`翻译失败：${res.error}`);
    }
  };

  const engineBlocked = !engineRunning && account?.proxyMode !== 'system';
  const theme = resolvePastelTheme(account?.colorTag, 0);
  const nodeLabel = account ? formatAccountNodeLabel(account, manualProxies) : null;
  const primaryCapturedCount = useMemo(
    () => capturedMedia.filter((item) => item.precisionTier !== 'secondary').length,
    [capturedMedia],
  );

  return (
    <div className="h-screen w-screen flex flex-col bg-[#FAF8F5] text-[#111216] overflow-hidden">
      {/* 84px 2-row Popout Browser Chrome */}
      <div className="h-[84px] shrink-0 bg-white border-b border-black/[0.06] flex flex-col justify-between">
        {/* Row 1 (38px): macOS Traffic Lights Clearance + Pastel Account Badge + Tab Strip + (+) */}
        <div className="h-[38px] pl-[82px] pr-3.5 pt-1 flex items-center gap-2 app-drag">
          <span
            className="h-6 px-2.5 rounded-full flex items-center gap-1.5 font-semibold text-[11.5px] max-w-[130px] shrink-0 truncate app-no-drag"
            style={{ backgroundColor: theme.bg }}
          >
            <span
              className="w-2 h-2 rounded-full shrink-0"
              style={{ backgroundColor: theme.accent }}
            />
            <span className="truncate">{account?.name || accountId}</span>
          </span>

          <div className="flex items-center gap-1.5 min-w-0 flex-1 overflow-x-auto py-0.5 app-drag">
            {(tabsState?.tabs ?? []).map((tab) => {
              const isCurrent = tab.tabId === activeTab?.tabId;
              return (
                <div
                  key={tab.tabId}
                  onClick={() => void window.museApi.switchAccountTab(accountId, tab.tabId)}
                  className={`app-no-drag h-6 pl-2.5 pr-1 rounded-full flex items-center gap-1.5 text-[11.5px] cursor-pointer select-none shrink-0 max-w-[190px] min-w-[84px] transition ${
                    isCurrent
                      ? 'bg-[#111216] text-white shadow-2xs'
                      : 'bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#3E4049]'
                  }`}
                  title={tab.isBlank ? '新标签页' : tab.url}
                >
                  {tab.isLoading && !tab.isBlank ? (
                    <Loader2 className="w-3 h-3 animate-spin shrink-0 opacity-75" />
                  ) : (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{
                        backgroundColor: isCurrent ? theme.bg : theme.accent,
                      }}
                    />
                  )}
                  <span className="truncate flex-1 font-medium">{tab.title || '新标签页'}</span>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      void handleCloseTab(tab.tabId);
                    }}
                    title="关闭标签页 (⌘W)"
                    className={`w-4 h-4 rounded-full flex items-center justify-center shrink-0 transition ${
                      isCurrent
                        ? 'hover:bg-white/20 text-white/75 hover:text-white'
                        : 'hover:bg-black/10 text-[#7c7e89] hover:text-[#111216]'
                    }`}
                  >
                    <X className="w-2.5 h-2.5 stroke-[2.3]" />
                  </button>
                </div>
              );
            })}

            <button
              type="button"
              disabled={engineBlocked}
              onClick={() => void handleCreateTab()}
              title="新建标签页 (⌘T)"
              className="w-6 h-6 rounded-full bg-[#F5F1ED] hover:bg-[#111216] text-[#111216] hover:text-white disabled:opacity-35 flex items-center justify-center shrink-0 transition"
            >
              <Plus className="w-3.5 h-3.5 stroke-[2.3]" />
            </button>
          </div>
        </div>

        {/* Row 2 (46px): Nav Cluster + Editable URL Bar + Actions */}
        <div className="h-[46px] px-3.5 flex items-center justify-between gap-2 text-[12px] app-drag">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {engineBlocked ? (
              <div className="flex items-center gap-2 text-[#9E1C44] text-[11.5px] bg-[#FBDCE4] px-3 py-1 rounded-full font-medium">
                <span>代理引擎已停止（已阻断）</span>
                <button
                  disabled={restartingEngine}
                  onClick={() => void handleRestartEngine()}
                  className="px-2.5 py-0.5 rounded-full bg-[#111216] text-white transition disabled:opacity-40"
                >
                  {restartingEngine ? '重启中...' : '重启引擎'}
                </button>
              </div>
            ) : (
              <>
                <div className="flex items-center gap-0.5 bg-[#F5F1ED] rounded-full p-0.5 shrink-0">
                  <button
                    disabled={Boolean(activeTab?.isBlank)}
                    onClick={() => void window.museApi.navigateAccount(accountId, 'back')}
                    className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#4c4f5a] hover:text-[#111216] flex items-center justify-center transition"
                    title="后退"
                  >
                    <ArrowLeft className="w-3.5 h-3.5 stroke-[2]" />
                  </button>
                  <button
                    disabled={Boolean(activeTab?.isBlank)}
                    onClick={() => void window.museApi.navigateAccount(accountId, 'forward')}
                    className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#4c4f5a] hover:text-[#111216] flex items-center justify-center transition"
                    title="前进"
                  >
                    <ArrowRight className="w-3.5 h-3.5 stroke-[2]" />
                  </button>
                  <button
                    disabled={Boolean(activeTab?.isBlank)}
                    onClick={() => void window.museApi.navigateAccount(accountId, 'reload')}
                    className="w-7 h-7 rounded-full hover:bg-white disabled:opacity-30 text-[#4c4f5a] hover:text-[#111216] flex items-center justify-center transition"
                    title="刷新"
                  >
                    <RefreshCw className="w-3.5 h-3.5 stroke-[2]" />
                  </button>
                  <button
                    onClick={() => void window.museApi.navigateAccount(accountId, 'home')}
                    className="w-7 h-7 rounded-full hover:bg-white text-[#4c4f5a] hover:text-[#111216] flex items-center justify-center transition"
                    title="回到 muse.ai"
                  >
                    <Home className="w-3.5 h-3.5 stroke-[2]" />
                  </button>
                </div>

                <form
                  onSubmit={(e) => void handleAddressSubmit(e)}
                  className="flex-1 min-w-[120px] max-w-[420px]"
                >
                  <input
                    value={addressInput}
                    onFocus={(e) => {
                      editingAddressRef.current = true;
                      e.currentTarget.select();
                    }}
                    onBlur={() => {
                      editingAddressRef.current = false;
                    }}
                    onChange={(e) => setAddressInput(e.target.value)}
                    placeholder="输入任意网址或搜索词，按回车访问..."
                    className="w-full h-8 px-3 rounded-full bg-[#F5F1ED] hover:bg-[#EFEAE4] focus:bg-white focus:ring-2 focus:ring-[#111216] text-[11.5px] text-[#111216] placeholder:text-[#8c8e99] transition"
                  />
                </form>
              </>
            )}
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <div
              className={`app-no-drag h-8 rounded-full flex items-center overflow-hidden transition ${
                activeTab?.translateEnabled
                  ? 'bg-[#D8EEFF] text-[#1459BA]'
                  : 'bg-[#F5F1ED] text-[#111216]'
              } ${engineBlocked || Boolean(activeTab?.isBlank) ? 'opacity-35 pointer-events-none' : ''}`}
            >
              <button
                type="button"
                disabled={Boolean(activeTab?.isTranslating)}
                onClick={() =>
                  void handleToggleTranslation(
                    !activeTab?.translateEnabled,
                    activeTab?.translateTargetLang || translateLang,
                  )
                }
                className={`h-full pl-2.5 pr-1.5 text-[11.5px] font-semibold flex items-center gap-1 transition ${
                  activeTab?.translateEnabled ? 'hover:bg-[#c5e4ff]' : 'hover:bg-[#ECE6DF]'
                }`}
                title={
                  activeTab?.translateEnabled
                    ? '已开启整页与弹窗即时翻译，点击恢复原文'
                    : '即时翻译当前网页与弹窗'
                }
              >
                {activeTab?.isTranslating ? (
                  <Loader2 className="w-3 h-3 animate-spin" />
                ) : (
                  <Languages className="w-3.5 h-3.5 stroke-[2.1]" />
                )}
                {activeTab?.isTranslating ? '译中' : activeTab?.translateEnabled ? '已译' : '翻译'}
              </button>
              <select
                aria-label="翻译目标语言"
                value={activeTab?.translateTargetLang || translateLang}
                onChange={(e) => {
                  const nextLang = e.target.value as TranslateTargetLang;
                  setTranslateLang(nextLang);
                  if (activeTab?.translateEnabled) {
                    void handleToggleTranslation(true, nextLang);
                  }
                }}
                className={`h-full pl-1 pr-1.5 text-[10.5px] font-semibold bg-transparent border-l border-black/[0.08] focus:outline-none cursor-pointer ${
                  activeTab?.translateEnabled
                    ? 'text-[#1459BA] hover:bg-[#c5e4ff]'
                    : 'text-[#585b66] hover:bg-[#ECE6DF]'
                }`}
              >
                <option value="zh-CN">中文</option>
                <option value="en">EN</option>
                <option value="ja">日语</option>
                <option value="zh-TW">繁中</option>
              </select>
            </div>

            <button
              disabled={engineBlocked}
              onClick={() => setShowMediaCapture(true)}
              className={`h-8 px-2.5 rounded-full flex items-center gap-1 text-[11.5px] font-semibold disabled:opacity-35 transition tabular-nums ${
                primaryCapturedCount > 0
                  ? 'bg-[#E5E0FE] hover:bg-[#d8d0fd] text-[#3B2687]'
                  : 'bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216]'
              }`}
              title="精准抓取本页成品图片与视频，支持本地内存秒存与 8 线程高速下载"
            >
              <Radar className="w-3.5 h-3.5 stroke-[2.2]" />
              抓资源
              {primaryCapturedCount > 0 && (
                <span className="px-1.5 rounded-full bg-white text-[#3B2687] text-[10px] font-bold">
                  {primaryCapturedCount}
                </span>
              )}
            </button>

            {activeDownloads > 0 && (
              <span className="px-2.5 py-1 rounded-full bg-[#D2F6E1] text-[#0C6E43] flex items-center gap-1 text-[11px] font-semibold tabular-nums">
                <Download className="w-3 h-3 animate-bounce" /> {activeDownloads}
              </span>
            )}

            <button
              disabled={probing || account?.proxyMode === 'system'}
              onClick={() => void handleTestIp()}
              className="h-8 px-2.5 rounded-full bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216] disabled:opacity-45 flex items-center gap-1.5 text-[11.5px] shrink-0 transition"
              title={
                probeError ||
                `${nodeLabel?.rawName || '未绑节点'}${
                  account?.lastExitIp ? ` · ${account.lastExitIp}` : ''
                }（点击测出口 IP）`
              }
            >
              {probing ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-[#0E8A55] shrink-0" />
              ) : (
                <Globe
                  className={`w-3.5 h-3.5 stroke-[2.1] shrink-0 ${
                    probeError ? 'text-[#C76912]' : 'text-[#0E8A55]'
                  }`}
                />
              )}
              <span className="font-semibold whitespace-nowrap">
                {nodeLabel?.withFlag || '未绑节点'}
              </span>
              {account?.proxyMode !== 'system' && (
                <>
                  <span className="w-px h-3 bg-black/[0.12] shrink-0" />
                  <span
                    className={`text-[11px] whitespace-nowrap tabular-nums ${
                      probeError
                        ? 'text-[#C76912] font-medium'
                        : !probing && account?.lastExitIp
                          ? 'font-mono text-[#4c4f5a]'
                          : 'text-[#4c4f5a] font-medium'
                    }`}
                  >
                    {probing ? '检测中' : probeError ? '节点异常' : account?.lastExitIp || '测 IP'}
                  </span>
                </>
              )}
            </button>

            <button
              onClick={() => void window.museApi.navigateAccount(accountId, 'fingerprint-check')}
              className="w-8 h-8 rounded-full bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216] flex items-center justify-center transition"
              title="核验指纹与时区"
            >
              <Fingerprint className="w-3.5 h-3.5 stroke-[2]" />
            </button>

            <button
              onClick={() => void window.museApi.dockAccountBack(accountId)}
              className="btn-ink-pill h-8 px-3.5 rounded-full flex items-center gap-1 text-[11.5px] font-semibold"
              title="无刷新收回主窗口（保留全部标签页）"
            >
              <Minimize2 className="w-3 h-3" /> 收回
            </button>

            <button
              onClick={() => void handleHibernate()}
              className="h-8 px-2.5 rounded-full bg-[#F5F1ED] hover:bg-[#FBDCE4] text-[#585b66] hover:text-[#D13447] flex items-center gap-1 text-[11.5px] font-medium transition"
              title="关闭该账号并释放内存（保留登录态和指纹）"
            >
              <Power className="w-3.5 h-3.5 stroke-[2.2]" /> 关闭账号
            </button>
          </div>
        </div>
      </div>

      {/* Body area below 84px: shows NewTabCanvas whenever active tab is blank (WebContentsView is detached) */}
      <div className="flex-1 min-h-0 flex">
        {!engineBlocked && account && activeTab?.isBlank && (
          <NewTabCanvas
            account={account}
            manualProxies={manualProxies}
            onNavigateUrl={(url) => void window.museApi.navigateAccount(accountId, 'url', url)}
          />
        )}
      </div>

      {showMediaCapture && (
        <MediaCaptureDrawer
          accountId={accountId}
          accountName={account?.name || accountId}
          items={capturedMedia}
          downloadProxyNodeName={downloadProxyNodeName}
          onClose={() => setShowMediaCapture(false)}
          onCleared={() => setCapturedMedia([])}
          onScanned={(scanned) => setCapturedMedia(scanned)}
        />
      )}
    </div>
  );
};
