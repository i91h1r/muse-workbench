import { randomUUID } from 'node:crypto';
import type { DialogueProbe, SendResult } from '../../shared/collaboration';
import type {
  AccountRecord,
  AccountRuntimeState,
  AccountTabsState,
  ActivePageStatus,
  BoundsRect,
  ProxyHealthStatus,
  TranslateTargetLang,
} from '../../shared/types';
import { normalizeAddressInput } from '../../shared/urlNavigation';
import type { RawScannedMediaEntry } from '../downloads/pageMediaScanner';
import { isMuseMonitorableUrl, type MusePageProbeSnapshot } from './museTaskMonitor';
import type { ExtractedPageTexts } from './pageTranslator';
import { MUSE_HOME_URL } from './uaAndPolicy';

export interface ManagedViewHandle {
  readonly accountId: string;
  readonly tabId?: string;
  setBounds(bounds: BoundsRect): void;
  setVisible(visible: boolean): void;
  prepareFingerprint?(account: AccountRecord): Promise<void>;
  scanPageMedia?(): Promise<RawScannedMediaEntry[]>;
  probeMuseTaskStatus?(): Promise<MusePageProbeSnapshot | null>;
  readDialogue?(url: string, prompt?: string): Promise<DialogueProbe>;
  sendPrompt?(url: string, prompt: string, preview: DialogueProbe, files?: string[]): Promise<SendResult>;
  collectResult?(url: string, prompt: string, sample: DialogueProbe, kind: 'image' | 'video' | 'audio'): Promise<Uint8Array | null>;
  getBlobMeta?(blobUrl: string): Promise<{ ok: boolean; size: number; mimeType: string; error?: string }>;
  readBlobChunk?(blobUrl: string, start: number, end: number): Promise<Uint8Array | null>;
  extractPendingTexts?(targetLang: TranslateTargetLang): Promise<ExtractedPageTexts>;
  applyTranslations?(pairs: Array<[number, string]>, targetLang: TranslateTargetLang): Promise<number>;
  isTranslationDirty?(): Promise<boolean>;
  restoreOriginalText?(): Promise<number>;
  loadUrl(url: string): void;
  reload(): void;
  goBack(): void;
  goForward(): void;
  stop(): void;
  destroy(): void;
}

export interface PopoutWindowHandle {
  readonly accountId: string;
  setActiveView(view: ManagedViewHandle | null): void;
  detachView(): void;
  isFocused?(): boolean;
  focus(): void;
  closeForce(): void;
}

export interface WindowBackendAdapter {
  ensureSession(
    account: AccountRecord,
  ): Promise<{ ok: true; partition: string } | { ok: false; reason: ProxyHealthStatus; message: string }>;
  createAccountView(account: AccountRecord, partition: string, tabId?: string): ManagedViewHandle;
  addViewToMain(view: ManagedViewHandle): void;
  removeViewFromMain(view: ManagedViewHandle): void;
  createPopoutWindow(
    account: AccountRecord,
    view: ManagedViewHandle | null,
    onCloseRequest: () => Promise<boolean>,
  ): PopoutWindowHandle;
  getActiveDownloadCount(accountId: string): number;
  cancelAccountDownloads(accountId: string): void;
}

interface AccountTabEntry {
  tabId: string;
  view: ManagedViewHandle;
  attachedToMain: boolean;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isBlank: boolean;
  translateEnabled: boolean;
  translateTargetLang: TranslateTargetLang;
  isTranslating: boolean;
  translateInFlight: boolean;
  translateTickCount: number;
  isJapanesePage: boolean;
  translateTimer?: ReturnType<typeof setInterval>;
}

interface ActiveAccountEntry {
  accountId: string;
  proxyMode: AccountRecord['proxyMode'];
  tabs: AccountTabEntry[];
  activeTabId: string;
  state: 'embedded' | 'popped_out';
  popout?: PopoutWindowHandle;
}

function deriveTitleFromUrl(url: string): string {
  if (!url || url === 'about:blank') return '新标签页';
  try {
    const u = new URL(url);
    return u.hostname.replace(/^www\./, '') || url;
  } catch {
    return url;
  }
}

export class WorkspaceWindowManager {
  private entries = new Map<string, ActiveAccountEntry>();
  private activeEmbeddedAccountId: string | null = null;
  private contentBounds: BoundsRect = { x: 260, y: 48, width: 960, height: 680 };
  private overlayVisible = true;
  private popoutOverlayHidden = new Set<string>();
  private engineDown = false;
  private blockedAccountIds = new Set<string>();
  private stateListeners = new Set<() => void>();
  private translationHandler:
    | ((
        accountId: string,
        texts: string[],
        targetLang: TranslateTargetLang,
        options?: { isJapanesePage?: boolean },
      ) => Promise<string[]>)
    | null = null;

  constructor(private readonly backend: WindowBackendAdapter) {}

  setTranslationHandler(
    handler: (
      accountId: string,
      texts: string[],
      targetLang: TranslateTargetLang,
      options?: { isJapanesePage?: boolean },
    ) => Promise<string[]>,
  ): void {
    this.translationHandler = handler;
  }

  onStateChange(listener: () => void): () => void {
    this.stateListeners.add(listener);
    return () => this.stateListeners.delete(listener);
  }

  private emitStateChange(): void {
    for (const listener of this.stateListeners) {
      listener();
    }
  }

  getActiveEmbeddedAccountId(): string | null {
    return this.activeEmbeddedAccountId;
  }

  isAccountActivelyViewed(accountId: string, isMainWindowFocused: boolean): boolean {
    const entry = this.entries.get(accountId);
    if (!entry || this.isEntryBlocked(entry)) return false;
    if (entry.state === 'popped_out') {
      return Boolean(entry.popout?.isFocused?.()) && !this.popoutOverlayHidden.has(accountId);
    }
    return isMainWindowFocused && this.overlayVisible && this.activeEmbeddedAccountId === accountId;
  }

  getOpenTabIdsByAccount(): Map<string, Set<string>> {
    const out = new Map<string, Set<string>>();
    for (const [accountId, entry] of this.entries.entries()) {
      out.set(accountId, new Set(entry.tabs.map((t) => t.tabId)));
    }
    return out;
  }

  getMonitorableMuseTabs(isMainWindowFocused: boolean): Array<{
    accountId: string;
    tabId: string;
    url: string;
    view: ManagedViewHandle;
    isViewedNow: boolean;
  }> {
    const result: Array<{
      accountId: string;
      tabId: string;
      url: string;
      view: ManagedViewHandle;
      isViewedNow: boolean;
    }> = [];

    for (const entry of this.entries.values()) {
      if (this.isEntryBlocked(entry)) continue;
      const isAccountViewed = this.isAccountActivelyViewed(entry.accountId, isMainWindowFocused);
      for (const tab of entry.tabs) {
        if (tab.isBlank || tab.isLoading) continue;
        if (!isMuseMonitorableUrl(tab.url)) continue;
        if (!tab.view.probeMuseTaskStatus) continue;
        result.push({
          accountId: entry.accountId,
          tabId: tab.tabId,
          url: tab.url,
          view: tab.view,
          isViewedNow: isAccountViewed && tab.tabId === entry.activeTabId,
        });
      }
    }

    return result;
  }

  async scanAccountPageMedia(accountId: string): Promise<RawScannedMediaEntry[]> {
    const entry = this.entries.get(accountId);
    if (!entry) return [];
    const activeTab = this.getActiveTab(entry);
    if (!activeTab || activeTab.isBlank || !activeTab.view.scanPageMedia) return [];
    try {
      return await activeTab.view.scanPageMedia();
    } catch {
      return [];
    }
  }

  async getAccountBlobMeta(
    accountId: string,
    blobUrl: string,
  ): Promise<{ ok: boolean; size: number; mimeType: string; tabId?: string; error?: string }> {
    const entry = this.entries.get(accountId);
    if (!entry) return { ok: false, size: 0, mimeType: '', error: '账号未启动，无法读取内存媒体' };

    const active = this.getActiveTab(entry);
    const orderedTabs = [
      ...(active && !active.isBlank ? [active] : []),
      ...entry.tabs.filter((t) => !t.isBlank && t.tabId !== active?.tabId),
    ];

    let lastError = '页面内存媒体已失效或已切换页面，请点「重新扫描」后再试';
    for (const tab of orderedTabs) {
      if (!tab.view.getBlobMeta) continue;
      const meta = await tab.view.getBlobMeta(blobUrl).catch(() => null);
      if (meta?.ok && meta.size > 0) {
        return { ok: true, size: meta.size, mimeType: meta.mimeType, tabId: tab.tabId };
      }
      if (meta?.error) lastError = meta.error;
    }
    return { ok: false, size: 0, mimeType: '', error: lastError };
  }

  async streamAccountBlob(
    accountId: string,
    blobUrl: string,
    size: number,
    preferredTabId: string | undefined,
    writeChunk: (chunk: Buffer) => Promise<void> | void,
  ): Promise<void> {
    const entry = this.entries.get(accountId);
    if (!entry) throw new Error('账号已关闭');
    const tab =
      (preferredTabId ? entry.tabs.find((t) => t.tabId === preferredTabId) : undefined) ??
      this.getActiveTab(entry);
    if (!tab || !tab.view.readBlobChunk) {
      throw new Error('当前标签页不支持读取内存媒体');
    }

    const CHUNK_SIZE = 8 * 1024 * 1024; // 每片 8MB 流式落盘，避免大视频占满内存
    for (let offset = 0; offset < size; offset += CHUNK_SIZE) {
      const end = Math.min(size, offset + CHUNK_SIZE);
      const raw = await tab.view.readBlobChunk(blobUrl, offset, end);
      if (!raw || raw.byteLength === 0) {
        throw new Error('读取页面内存数据中断，请回到网页确认媒体已加载');
      }
      const buf = Buffer.isBuffer(raw)
        ? raw
        : Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
      await writeChunk(buf);
    }
  }

  setContentBounds(bounds: BoundsRect): void {
    this.contentBounds = {
      x: Math.round(bounds.x),
      y: Math.round(bounds.y),
      width: Math.max(0, Math.round(bounds.width)),
      height: Math.max(0, Math.round(bounds.height)),
    };
    this.syncAllVisibility();
  }

  setEmbeddedOverlayVisible(visible: boolean): void {
    this.overlayVisible = visible;
    this.syncAllVisibility();
  }

  setPopoutOverlayVisible(accountId: string, visible: boolean): void {
    if (visible) {
      this.popoutOverlayHidden.delete(accountId);
    } else {
      this.popoutOverlayHidden.add(accountId);
    }
    this.syncAllVisibility();
  }

  getRuntimeStates(): Record<string, AccountRuntimeState> {
    const out: Record<string, AccountRuntimeState> = {};
    for (const [id, entry] of this.entries.entries()) {
      out[id] = entry.state;
    }
    return out;
  }

  getAccountTabs(): Record<string, AccountTabsState> {
    const out: Record<string, AccountTabsState> = {};
    for (const [id, entry] of this.entries.entries()) {
      out[id] = {
        activeTabId: entry.activeTabId,
        tabs: entry.tabs.map((t) => ({
          tabId: t.tabId,
          url: t.url,
          title: t.title,
          isLoading: t.isLoading,
          canGoBack: t.canGoBack,
          canGoForward: t.canGoForward,
          isBlank: t.isBlank,
          translateEnabled: t.translateEnabled,
          translateTargetLang: t.translateTargetLang,
          isTranslating: t.isTranslating,
        })),
      };
    }
    return out;
  }

  private stopTabTranslationTimer(tab: AccountTabEntry): void {
    if (tab.translateTimer) {
      clearInterval(tab.translateTimer);
      tab.translateTimer = undefined;
    }
  }

  private async runTabTranslationPass(
    accountId: string,
    tab: AccountTabEntry,
    showSpinner: boolean,
  ): Promise<{ ok: boolean; error?: string }> {
    if (!this.translationHandler || !tab.translateEnabled || tab.isBlank) {
      return { ok: true };
    }
    if (!tab.view.extractPendingTexts || !tab.view.applyTranslations) {
      return { ok: false, error: '当前视图不支持页面翻译' };
    }
    if (tab.translateInFlight) return { ok: true };

    tab.translateInFlight = true;
    if (showSpinner) {
      tab.isTranslating = true;
      this.emitStateChange();
    }

    try {
      // 最多连续执行 4 轮（覆盖整页长对话与弹窗），确保一次翻完当前可视内容
      const maxRounds = showSpinner ? 4 : 3;
      for (let round = 0; round < maxRounds; round++) {
        if (!tab.translateEnabled) break;
        const extracted = await tab.view.extractPendingTexts(tab.translateTargetLang);
        if (extracted.hasJapaneseDom) {
          tab.isJapanesePage = true;
        }
        const pending = extracted.items;
        if (pending.length === 0) break;
        const translatedTexts = await this.translationHandler(
          accountId,
          pending.map((p) => p.text),
          tab.translateTargetLang,
          { isJapanesePage: tab.isJapanesePage },
        );
        if (!tab.translateEnabled) break;
        const pairs: Array<[number, string]> = pending.map((p, i) => [
          p.id,
          translatedTexts[i] ?? p.text,
        ]);
        await tab.view.applyTranslations(pairs, tab.translateTargetLang);
        if (pending.length < 280) break;
      }
      return { ok: true };
    } catch (err) {
      return {
        ok: false,
        error: err instanceof Error ? err.message : '页面翻译失败',
      };
    } finally {
      tab.translateInFlight = false;
      if (tab.isTranslating) {
        tab.isTranslating = false;
        this.emitStateChange();
      }
    }
  }

  async setActiveTabTranslation(
    accountId: string,
    enabled: boolean,
    targetLang: TranslateTargetLang = 'zh-CN',
  ): Promise<{ ok: boolean; error?: string }> {
    const entry = this.entries.get(accountId);
    if (!entry) return { ok: false, error: '账号未启动' };
    const tab = this.getActiveTab(entry);
    if (!tab || tab.isBlank) return { ok: false, error: '当前为空白标签页' };

    if (!enabled) {
      this.stopTabTranslationTimer(tab);
      tab.translateEnabled = false;
      tab.isTranslating = false;
      tab.translateTickCount = 0;
      await tab.view.restoreOriginalText?.().catch(() => {});
      this.emitStateChange();
      return { ok: true };
    }

    tab.translateEnabled = true;
    tab.translateTargetLang = targetLang;
    tab.translateTickCount = 0;
    this.emitStateChange();

    const firstPass = await this.runTabTranslationPass(accountId, tab, true);
    if (!firstPass.ok) {
      this.stopTabTranslationTimer(tab);
      tab.translateEnabled = false;
      tab.isTranslating = false;
      this.emitStateChange();
      return firstPass;
    }

    if (!tab.translateTimer) {
      // 每 450ms 检查脏标记；且每 3 轮（~1.35s）兜底直扫一次（已翻节点在 WeakMap 跳过，<1ms 零网络请求），确保任何弹窗与异步内容绝不漏翻
      tab.translateTimer = setInterval(() => {
        if (!tab.translateEnabled || tab.translateInFlight || tab.isBlank) return;
        tab.translateTickCount += 1;
        const forcePeriodicScan = tab.translateTickCount % 3 === 0;
        void (async () => {
          const dirty =
            forcePeriodicScan ||
            Boolean(await tab.view.isTranslationDirty?.().catch(() => false));
          if (dirty && tab.translateEnabled && !tab.translateInFlight) {
            await this.runTabTranslationPass(accountId, tab, false);
          }
        })();
      }, 450);
    }

    this.emitStateChange();
    return { ok: true };
  }

  updateTabStatus(status: ActivePageStatus): void {
    const entry = this.entries.get(status.accountId);
    if (!entry) return;
    const tab =
      (status.tabId ? entry.tabs.find((t) => t.tabId === status.tabId) : undefined) ??
      this.getActiveTab(entry);
    if (!tab) return;

    const prevUrl = tab.url;
    const isHttpUrl = status.url.startsWith('http://') || status.url.startsWith('https://');
    if (isHttpUrl) {
      if (status.url !== prevUrl) {
        try {
          const prevOrigin = new URL(prevUrl).origin;
          const nextOrigin = new URL(status.url).origin;
          if (prevOrigin !== nextOrigin) tab.isJapanesePage = false;
        } catch {
          tab.isJapanesePage = false;
        }
      }
      tab.url = status.url;
      tab.isBlank = false;
    }
    if (status.title && status.title.trim() && status.title !== 'about:blank') {
      tab.title = status.title.trim();
    } else if (isHttpUrl) {
      tab.title = deriveTitleFromUrl(status.url);
    }
    const wasLoading = tab.isLoading;
    const urlChanged = isHttpUrl && status.url !== prevUrl;
    tab.isLoading = status.isLoading;
    tab.canGoBack = status.canGoBack;
    tab.canGoForward = status.canGoForward;
    this.emitStateChange();

    // 开启翻译的标签页在跳转、加载完成或 SPA 路由变化（如点开任务弹窗）时自动续翻
    if (((wasLoading && !status.isLoading) || urlChanged) && tab.translateEnabled && !tab.isBlank) {
      void this.runTabTranslationPass(status.accountId, tab, false);
    }
  }

  private getActiveTab(entry: ActiveAccountEntry): AccountTabEntry | undefined {
    return entry.tabs.find((t) => t.tabId === entry.activeTabId) ?? entry.tabs[0];
  }

  private isEntryBlocked(entry: ActiveAccountEntry): boolean {
    if (this.blockedAccountIds.has(entry.accountId)) return true;
    if (this.engineDown && entry.proxyMode !== 'system') return true;
    return false;
  }

  private createTabEntry(
    account: AccountRecord,
    partition: string,
    initialUrl: string | null,
  ): AccountTabEntry {
    const tabId = randomUUID();
    const view = this.backend.createAccountView(account, partition, tabId);
    const isBlank = !initialUrl;
    return {
      tabId,
      view,
      attachedToMain: false,
      url: initialUrl ?? 'about:blank',
      title: initialUrl ? deriveTitleFromUrl(initialUrl) : '新标签页',
      isLoading: !isBlank,
      canGoBack: false,
      canGoForward: false,
      isBlank,
      translateEnabled: false,
      translateTargetLang: 'zh-CN',
      isTranslating: false,
      translateInFlight: false,
      translateTickCount: 0,
      isJapanesePage: false,
    };
  }

  async openOrFocusAccount(account: AccountRecord): Promise<{ ok: boolean; error?: string }> {
    const sessionCheck = await this.backend.ensureSession(account);
    if (!sessionCheck.ok) {
      this.blockedAccountIds.add(account.id);
      const existingBlocked = this.entries.get(account.id);
      if (existingBlocked) {
        existingBlocked.proxyMode = account.proxyMode;
        for (const tab of existingBlocked.tabs) {
          tab.view.stop();
        }
      }
      this.activeEmbeddedAccountId = account.id;
      this.syncAllVisibility();
      this.emitStateChange();
      return { ok: false, error: sessionCheck.message };
    }

    this.blockedAccountIds.delete(account.id);
    if (account.proxyMode !== 'system') {
      this.engineDown = false;
    }

    const existing = this.entries.get(account.id);
    if (existing) {
      existing.proxyMode = account.proxyMode;
      if (existing.state === 'popped_out' && existing.popout) {
        existing.popout.focus();
        return { ok: true };
      }
      this.activeEmbeddedAccountId = account.id;
      this.syncAllVisibility();
      this.emitStateChange();
      return { ok: true };
    }

    const firstTab = this.createTabEntry(account, sessionCheck.partition, MUSE_HOME_URL);
    this.entries.set(account.id, {
      accountId: account.id,
      proxyMode: account.proxyMode,
      tabs: [firstTab],
      activeTabId: firstTab.tabId,
      state: 'embedded',
    });
    this.activeEmbeddedAccountId = account.id;
    this.syncAllVisibility();
    if (firstTab.view.prepareFingerprint) {
      await firstTab.view.prepareFingerprint(account);
    }
    firstTab.view.loadUrl(MUSE_HOME_URL);
    this.syncAllVisibility();
    this.emitStateChange();
    return { ok: true };
  }

  async createTab(
    account: AccountRecord,
    initialUrl?: string,
  ): Promise<{ ok: boolean; tabId?: string; error?: string }> {
    const sessionCheck = await this.backend.ensureSession(account);
    if (!sessionCheck.ok) {
      this.blockedAccountIds.add(account.id);
      this.syncAllVisibility();
      this.emitStateChange();
      return { ok: false, error: sessionCheck.message };
    }

    this.blockedAccountIds.delete(account.id);
    if (account.proxyMode !== 'system') {
      this.engineDown = false;
    }

    let targetUrl: string | null = null;
    if (initialUrl && initialUrl.trim()) {
      const normalized = normalizeAddressInput(initialUrl);
      if (!normalized.ok) {
        return { ok: false, error: normalized.error };
      }
      targetUrl = normalized.url;
    }

    const newTab = this.createTabEntry(account, sessionCheck.partition, targetUrl);
    const existing = this.entries.get(account.id);
    if (existing) {
      existing.proxyMode = account.proxyMode;
      existing.tabs.push(newTab);
      existing.activeTabId = newTab.tabId;
      if (existing.state === 'embedded') {
        this.activeEmbeddedAccountId = account.id;
      }
    } else {
      this.entries.set(account.id, {
        accountId: account.id,
        proxyMode: account.proxyMode,
        tabs: [newTab],
        activeTabId: newTab.tabId,
        state: 'embedded',
      });
      this.activeEmbeddedAccountId = account.id;
    }

    this.syncAllVisibility();
    if (newTab.view.prepareFingerprint) {
      await newTab.view.prepareFingerprint(account);
    }
    if (targetUrl) {
      newTab.view.loadUrl(targetUrl);
    }
    this.syncAllVisibility();
    this.emitStateChange();
    return { ok: true, tabId: newTab.tabId };
  }

  switchTab(accountId: string, tabId: string): boolean {
    const entry = this.entries.get(accountId);
    if (!entry) return false;
    const exists = entry.tabs.some((t) => t.tabId === tabId);
    if (!exists) return false;
    entry.activeTabId = tabId;
    if (entry.state === 'embedded') {
      this.activeEmbeddedAccountId = accountId;
    }
    this.syncAllVisibility();
    this.emitStateChange();
    return true;
  }

  async closeTab(
    accountId: string,
    tabId: string,
    force = false,
  ): Promise<{ ok: boolean; blockedByActiveDownloads?: number }> {
    const entry = this.entries.get(accountId);
    if (!entry) return { ok: true };
    const idx = entry.tabs.findIndex((t) => t.tabId === tabId);
    if (idx === -1) return { ok: true };

    // 关闭该账号最后一个标签页时，按休眠逻辑处理（受进行中下载保护）
    if (entry.tabs.length <= 1) {
      return this.hibernateAccount(accountId, force);
    }

    const [removed] = entry.tabs.splice(idx, 1);
    this.stopTabTranslationTimer(removed);
    if (removed.attachedToMain) {
      this.backend.removeViewFromMain(removed.view);
      removed.attachedToMain = false;
    }

    if (entry.activeTabId === removed.tabId) {
      const nextIdx = Math.max(0, idx - 1);
      entry.activeTabId = entry.tabs[nextIdx]!.tabId;
    }

    this.syncAllVisibility();
    removed.view.destroy();
    this.emitStateChange();
    return { ok: true };
  }

  async popOutAccount(account: AccountRecord): Promise<{ ok: boolean; error?: string }> {
    const sessionCheck = await this.backend.ensureSession(account);
    if (!sessionCheck.ok) {
      this.blockedAccountIds.add(account.id);
      return { ok: false, error: sessionCheck.message };
    }

    this.blockedAccountIds.delete(account.id);
    if (account.proxyMode !== 'system') {
      this.engineDown = false;
    }

    const existing = this.entries.get(account.id);
    if (existing && existing.state === 'popped_out' && existing.popout) {
      existing.proxyMode = account.proxyMode;
      existing.popout.focus();
      return { ok: true };
    }

    let entry = existing;
    if (!entry) {
      const firstTab = this.createTabEntry(account, sessionCheck.partition, MUSE_HOME_URL);
      entry = {
        accountId: account.id,
        proxyMode: account.proxyMode,
        tabs: [firstTab],
        activeTabId: firstTab.tabId,
        state: 'popped_out',
      };
      this.entries.set(account.id, entry);
      if (firstTab.view.prepareFingerprint) {
        await firstTab.view.prepareFingerprint(account);
      }
      firstTab.view.loadUrl(MUSE_HOME_URL);
    } else {
      entry.proxyMode = account.proxyMode;
      for (const tab of entry.tabs) {
        if (tab.attachedToMain) {
          this.backend.removeViewFromMain(tab.view);
          tab.attachedToMain = false;
        }
      }
      if (this.activeEmbeddedAccountId === account.id) {
        this.activeEmbeddedAccountId = null;
      }
      entry.state = 'popped_out';
    }

    const activeTab = this.getActiveTab(entry);
    const initialPopoutView =
      activeTab && !activeTab.isBlank && !this.isEntryBlocked(entry) ? activeTab.view : null;
    if (initialPopoutView) {
      initialPopoutView.setVisible(true);
    }
    entry.popout = this.backend.createPopoutWindow(account, initialPopoutView, async () => {
      return this.handlePopoutCloseRequest(account.id);
    });

    this.syncAllVisibility();
    this.emitStateChange();
    return { ok: true };
  }

  dockAccountBack(accountId: string): boolean {
    const entry = this.entries.get(accountId);
    if (!entry || entry.state !== 'popped_out' || !entry.popout) {
      return false;
    }

    const popout = entry.popout;
    entry.popout = undefined;
    this.popoutOverlayHidden.delete(accountId);
    popout.detachView();
    popout.closeForce();

    entry.state = 'embedded';
    for (const tab of entry.tabs) {
      tab.attachedToMain = false;
    }
    this.activeEmbeddedAccountId = accountId;
    this.syncAllVisibility();
    this.emitStateChange();
    return true;
  }

  async hibernateAccount(
    accountId: string,
    force = false,
  ): Promise<{ ok: boolean; blockedByActiveDownloads?: number }> {
    const entry = this.entries.get(accountId);
    if (!entry) return { ok: true };

    const activeDownloads = this.backend.getActiveDownloadCount(accountId);
    if (activeDownloads > 0 && !force) {
      return { ok: false, blockedByActiveDownloads: activeDownloads };
    }
    if (activeDownloads > 0 && force) {
      this.backend.cancelAccountDownloads(accountId);
    }

    if (entry.state === 'popped_out' && entry.popout) {
      entry.popout.detachView();
      entry.popout.closeForce();
    } else {
      for (const tab of entry.tabs) {
        if (tab.attachedToMain) {
          this.backend.removeViewFromMain(tab.view);
          tab.attachedToMain = false;
        }
      }
    }

    if (this.activeEmbeddedAccountId === accountId) {
      this.activeEmbeddedAccountId = null;
    }

    for (const tab of entry.tabs) {
      this.stopTabTranslationTimer(tab);
      tab.view.destroy();
    }
    this.entries.delete(accountId);
    this.popoutOverlayHidden.delete(accountId);
    this.syncAllVisibility();
    this.emitStateChange();
    return { ok: true };
  }

  async hibernateAllExcept(
    keepAccountId: string | null,
  ): Promise<{ hibernatedIds: string[]; skippedActiveDownloads: string[] }> {
    const hibernatedIds: string[] = [];
    const skippedActiveDownloads: string[] = [];
    const ids = Array.from(this.entries.keys());

    for (const id of ids) {
      if (id === keepAccountId) continue;
      const res = await this.hibernateAccount(id, false);
      if (res.ok) {
        hibernatedIds.push(id);
      } else {
        skippedActiveDownloads.push(id);
      }
    }
    return { hibernatedIds, skippedActiveDownloads };
  }

  async refreshAccountFingerprint(
    account: AccountRecord,
  ): Promise<{ ok: boolean; error?: string }> {
    const entry = this.entries.get(account.id);
    if (!entry) return { ok: true };
    entry.proxyMode = account.proxyMode;

    const sessionCheck = await this.backend.ensureSession(account);
    if (!sessionCheck.ok) {
      this.blockedAccountIds.add(account.id);
      for (const tab of entry.tabs) {
        tab.view.stop();
      }
      this.syncAllVisibility();
      this.emitStateChange();
      return { ok: false, error: sessionCheck.message };
    }

    this.blockedAccountIds.delete(account.id);
    for (const tab of entry.tabs) {
      if (tab.view.prepareFingerprint) {
        await tab.view.prepareFingerprint(account);
      }
    }
    this.syncAllVisibility();
    return { ok: true };
  }

  async rebindActiveSessions(
    accounts: AccountRecord[],
  ): Promise<{ failedAccountIds: string[] }> {
    const accountById = new Map(accounts.map((a) => [a.id, a]));
    const failedAccountIds: string[] = [];

    for (const [accountId, entry] of this.entries.entries()) {
      const account = accountById.get(accountId);
      if (!account) {
        this.blockedAccountIds.add(accountId);
        for (const tab of entry.tabs) tab.view.stop();
        failedAccountIds.push(accountId);
        continue;
      }
      entry.proxyMode = account.proxyMode;
      const check = await this.backend.ensureSession(account);
      if (!check.ok) {
        this.blockedAccountIds.add(accountId);
        for (const tab of entry.tabs) tab.view.stop();
        failedAccountIds.push(accountId);
      } else {
        this.blockedAccountIds.delete(accountId);
        for (const tab of entry.tabs) {
          if (tab.view.prepareFingerprint) {
            await tab.view.prepareFingerprint(account);
          }
        }
      }
    }

    this.syncAllVisibility();
    this.emitStateChange();
    return { failedAccountIds };
  }

  navigate(
    accountId: string,
    action: 'back' | 'forward' | 'reload' | 'home' | 'fingerprint-check' | 'url',
    url?: string,
  ): void {
    const entry = this.entries.get(accountId);
    if (!entry || this.isEntryBlocked(entry)) return;
    const activeTab = this.getActiveTab(entry);
    if (!activeTab) return;

    if (action === 'back') activeTab.view.goBack();
    else if (action === 'forward') activeTab.view.goForward();
    else if (action === 'reload') {
      if (!activeTab.isBlank) activeTab.view.reload();
    } else if (action === 'home') {
      activeTab.isBlank = false;
      activeTab.url = MUSE_HOME_URL;
      activeTab.title = deriveTitleFromUrl(MUSE_HOME_URL);
      activeTab.view.loadUrl(MUSE_HOME_URL);
      this.syncAllVisibility();
      this.emitStateChange();
    } else if (action === 'fingerprint-check') {
      const target = 'https://browserleaks.com/javascript';
      activeTab.isBlank = false;
      activeTab.url = target;
      activeTab.title = deriveTitleFromUrl(target);
      activeTab.view.loadUrl(target);
      this.syncAllVisibility();
      this.emitStateChange();
    } else if (action === 'url' && url) {
      const normalized = normalizeAddressInput(url);
      if (normalized.ok) {
        activeTab.isBlank = false;
        activeTab.url = normalized.url;
        activeTab.title = deriveTitleFromUrl(normalized.url);
        activeTab.view.loadUrl(normalized.url);
        this.syncAllVisibility();
        this.emitStateChange();
      }
    }
  }

  handleProxyEngineDown(): void {
    this.engineDown = true;
    for (const entry of this.entries.values()) {
      if (entry.proxyMode === 'system') continue;
      for (const tab of entry.tabs) {
        tab.view.stop();
      }
    }
    this.syncAllVisibility();
    this.emitStateChange();
  }

  handleProxyEngineRecovered(): void {
    this.engineDown = false;
    this.syncAllVisibility();
    this.emitStateChange();
  }

  reattachMainViews(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === 'embedded') {
        for (const tab of entry.tabs) {
          tab.attachedToMain = false;
        }
      }
    }
    this.syncAllVisibility();
  }

  disposeAll(): void {
    for (const entry of this.entries.values()) {
      if (entry.state === 'popped_out' && entry.popout) {
        entry.popout.detachView();
        entry.popout.closeForce();
      } else {
        for (const tab of entry.tabs) {
          if (tab.attachedToMain) {
            this.backend.removeViewFromMain(tab.view);
            tab.attachedToMain = false;
          }
        }
      }
      for (const tab of entry.tabs) {
        this.stopTabTranslationTimer(tab);
        tab.view.destroy();
      }
    }
    this.entries.clear();
    this.blockedAccountIds.clear();
    this.popoutOverlayHidden.clear();
    this.activeEmbeddedAccountId = null;
  }

  private async handlePopoutCloseRequest(accountId: string): Promise<boolean> {
    const entry = this.entries.get(accountId);
    if (!entry) return true;
    const activeDownloads = this.backend.getActiveDownloadCount(accountId);
    if (activeDownloads > 0) {
      return false;
    }
    entry.popout?.detachView();
    entry.popout = undefined;
    for (const tab of entry.tabs) {
      this.stopTabTranslationTimer(tab);
      tab.view.destroy();
    }
    this.entries.delete(accountId);
    this.blockedAccountIds.delete(accountId);
    this.popoutOverlayHidden.delete(accountId);
    this.emitStateChange();
    return true;
  }

  private syncAllVisibility(): void {
    for (const entry of this.entries.values()) {
      const blocked = this.isEntryBlocked(entry);

      if (entry.state === 'popped_out') {
        if (entry.popout) {
          const activeTab = this.getActiveTab(entry);
          const hiddenByOverlay = this.popoutOverlayHidden.has(entry.accountId);
          if (!blocked && !hiddenByOverlay && activeTab && !activeTab.isBlank) {
            entry.popout.setActiveView(activeTab.view);
          } else {
            entry.popout.setActiveView(null);
          }
        }
        continue;
      }

      const accountShouldShow =
        this.overlayVisible &&
        !blocked &&
        entry.accountId === this.activeEmbeddedAccountId &&
        this.contentBounds.width > 0 &&
        this.contentBounds.height > 0;

      for (const tab of entry.tabs) {
        const isActiveTab = accountShouldShow && tab.tabId === entry.activeTabId && !tab.isBlank;
        if (isActiveTab) {
          if (!tab.attachedToMain) {
            this.backend.addViewToMain(tab.view);
            tab.attachedToMain = true;
          }
          tab.view.setBounds(this.contentBounds);
          tab.view.setVisible(true);
        } else {
          tab.view.setVisible(false);
          tab.view.setBounds({ x: 0, y: 0, width: 0, height: 0 });
          if (tab.attachedToMain) {
            this.backend.removeViewFromMain(tab.view);
            tab.attachedToMain = false;
          }
        }
      }
    }
  }
}
