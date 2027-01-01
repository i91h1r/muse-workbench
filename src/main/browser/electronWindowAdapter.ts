import {
  BaseWindow,
  BrowserWindow,
  Menu,
  WebContentsView,
  clipboard,
  dialog,
  type MenuItemConstructorOptions,
  type WebContents,
} from 'electron';
import type { AccountRecord, ActivePageStatus, BoundsRect } from '../../shared/types';
import { productionPage } from './productionPage';
import type { DialogueProbe, ProjectTask } from '../../shared/collaboration';
import { collectMuseResult } from './museResult';
import { buildMuseDialogueScript } from './museDialogue';
import { buildComposerScript, sendMusePrompt } from './museComposer';
import {
  buildBlobChunkScript,
  buildBlobMetaScript,
  buildPageMediaScanScript,
  type RawScannedMediaEntry,
} from '../downloads/pageMediaScanner';
import { applyCdpFingerprintToWebContents } from './cdpFingerprint';
import { resolveEffectiveLocaleAndTimezone } from './fingerprintProfile';
import {
  buildMuseTaskProbeScript,
  isMuseMonitorableUrl,
  type MusePageProbeSnapshot,
} from './museTaskMonitor';
import {
  buildApplyTranslationsScript,
  buildCheckTranslateDirtyScript,
  buildExtractPendingTextsScript,
  buildRestoreOriginalTextScript,
  type ExtractedPageTexts,
} from './pageTranslator';
import type { TranslateTargetLang } from '../../shared/types';
import type { AccountSessionManager } from './sessionManager';
import { shouldAllowInSessionPopup } from './uaAndPolicy';
import type { ManagedViewHandle, PopoutWindowHandle, WindowBackendAdapter } from './windowManager';

async function readDialogueFromWebContents(
  wc: WebContents,
  url: string,
  prompt?: string,
): Promise<DialogueProbe> {
  const current = () =>
    !wc.isDestroyed() &&
    !wc.isLoadingMainFrame() &&
    wc.getURL() === url &&
    isMuseMonitorableUrl(url) &&
    url.startsWith('https://');
  if (!current()) throw new Error('Muse 页面已变化，请重新关联');
  const guard = prompt
    ? `if (${buildComposerScript('verify', prompt)} !== 'sent') throw Error('对话已变化');`
    : '';
  const code = `(() => {
    if (location.href !== ${JSON.stringify(url)}) return null;
    ${guard}
    const page = ${buildMuseTaskProbeScript()};
    if (page.approval) return { approval: page.approval };
    if (page.limitKind) return { limit: true, kind: page.limitKind };
    const reply = ${buildMuseDialogueScript()};
    if (reply && 'streaming' in reply && page.isWorking) reply.streaming = true;
    return reply;
  })()`;
  const result = await wc.executeJavaScriptInIsolatedWorld(1001, [{ code }]);
  if (!current()) throw new Error('Muse 页面已变化，请重新关联');
  return result;
}

class ElectronManagedView implements ManagedViewHandle {
  public readonly rawView: WebContentsView;
  public readonly tabId: string;
  private latestAccount: AccountRecord;

  constructor(
    account: AccountRecord,
    partition: string,
    tabId: string,
    onPageStatus: (status: ActivePageStatus) => void,
    onOpenNewTab?: (accountId: string, url: string) => void,
    onTabShortcut?: (accountId: string, tabId: string, shortcut: 'new-tab' | 'close-tab') => void,
    onAcceleratedDownload?: (accountId: string, url: string, referer: string) => void,
  ) {
    this.latestAccount = account;
    this.tabId = tabId;
    this.rawView = new WebContentsView({
      webPreferences: {
        partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    if (typeof this.rawView.setBackgroundColor === 'function') {
      this.rawView.setBackgroundColor('#FAF8F5');
    }

    const wc = this.rawView.webContents;
    this.attachPopupPolicyAndFingerprint(wc, partition, onOpenNewTab);

    // 原生右键菜单：支持对视频/图片一键发起 8 线程高速下载并归档，绕过网页单线程 fetch/blob 瓶颈
    wc.on('context-menu', (_evt, params) => {
      const items: MenuItemConstructorOptions[] = [];
      const srcUrl = params.srcURL || '';
      const isHttpMedia = srcUrl.startsWith('https://') || srcUrl.startsWith('http://');
      if ((params.mediaType === 'video' || params.mediaType === 'image') && isHttpMedia) {
        const label = params.mediaType === 'video' ? '视频' : '图片';
        if (onAcceleratedDownload) {
          items.push({
            label: `8 线程高速下载此${label}并归档`,
            click: () => onAcceleratedDownload(this.latestAccount.id, srcUrl, wc.getURL()),
          });
        }
        items.push({
          label: `复制${label}地址`,
          click: () => clipboard.writeText(srcUrl),
        });
        items.push({ type: 'separator' });
      }

      if (params.linkURL && (params.linkURL.startsWith('https://') || params.linkURL.startsWith('http://'))) {
        if (onOpenNewTab) {
          items.push({
            label: '在新标签页打开链接',
            click: () => onOpenNewTab(this.latestAccount.id, params.linkURL),
          });
        }
        items.push({
          label: '复制链接地址',
          click: () => clipboard.writeText(params.linkURL),
        });
        items.push({ type: 'separator' });
      }

      if (params.isEditable) {
        items.push({ role: 'cut', label: '剪切' });
        items.push({ role: 'copy', label: '复制' });
        items.push({ role: 'paste', label: '粘贴' });
        items.push({ role: 'selectAll', label: '全选' });
      } else if (params.selectionText) {
        items.push({ role: 'copy', label: '复制' });
      }

      if (items.length > 0 && items[items.length - 1]?.type !== 'separator') {
        items.push({ type: 'separator' });
      }
      items.push({
        label: '刷新当前页',
        click: () => {
          if (!wc.isDestroyed()) wc.reload();
        },
      });

      const menu = Menu.buildFromTemplate(items);
      menu.popup();
    });

    // 即使焦点在网页内部，也允许 Cmd+T 新建标签 / Cmd+W 关闭当前标签
    wc.on('before-input-event', (event, input) => {
      if (input.type !== 'keyDown') return;
      const isMeta = input.meta && !input.control && !input.alt && !input.shift;
      if (!isMeta) return;
      const key = input.key.toLowerCase();
      if (key === 't') {
        event.preventDefault();
        onTabShortcut?.(this.latestAccount.id, this.tabId, 'new-tab');
      } else if (key === 'w') {
        event.preventDefault();
        onTabShortcut?.(this.latestAccount.id, this.tabId, 'close-tab');
      }
    });

    const emitStatus = (): void => {
      if (wc.isDestroyed()) return;
      onPageStatus({
        accountId: this.latestAccount.id,
        tabId: this.tabId,
        url: wc.getURL(),
        title: wc.getTitle(),
        isLoading: wc.isLoading(),
        canGoBack: wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    };

    wc.on('did-start-loading', emitStatus);
    wc.on('did-stop-loading', emitStatus);
    wc.on('did-navigate', emitStatus);
    wc.on('did-navigate-in-page', emitStatus);
    wc.on('page-title-updated', emitStatus);
  }

  private attachPopupPolicyAndFingerprint(
    targetWc: WebContents,
    partition: string,
    onOpenNewTab?: (accountId: string, url: string) => void,
  ): void {
    targetWc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

    targetWc.setWindowOpenHandler(({ url }) => {
      if (shouldAllowInSessionPopup(url)) {
        return {
          action: 'allow',
          overrideBrowserWindowOptions: {
            width: 540,
            height: 700,
            autoHideMenuBar: true,
            webPreferences: {
              partition,
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
            },
          },
        };
      }
      if (url.startsWith('https://') || url.startsWith('http://')) {
        if (onOpenNewTab) {
          onOpenNewTab(this.latestAccount.id, url);
        } else {
          void targetWc.loadURL(url);
        }
      }
      return { action: 'deny' };
    });

    targetWc.on('did-create-window', (childWin, details) => {
      const childWc = childWin.webContents;
      // Recursively inherit popup policy + WebRTC lock on OAuth & 2nd-level popups
      this.attachPopupPolicyAndFingerprint(childWc, partition, onOpenNewTab);

      const resolved = resolveEffectiveLocaleAndTimezone(this.latestAccount.fingerprint, {
        country: this.latestAccount.lastExitCountry,
        timezone: this.latestAccount.lastExitTimezone,
        nodeName: this.latestAccount.boundNodeName,
      });

      // Prevent OAuth initial-navigation CDP race while preserving window.opener
      const initialUrl = details?.url && (details.url.startsWith('https://') || details.url.startsWith('http://'))
        ? details.url
        : null;
      let cdpReady = false;
      let deferredUrl: string | null = initialUrl;

      if (initialUrl && !childWc.isDestroyed()) {
        childWc.stop();
      }

      const willNavGuard = (evt: Electron.Event, url: string): void => {
        if (cdpReady) return;
        if (url.startsWith('https://') || url.startsWith('http://')) {
          evt.preventDefault();
          deferredUrl = url;
        }
      };
      childWc.on('will-navigate', willNavGuard);

      void applyCdpFingerprintToWebContents(childWc, this.latestAccount.fingerprint, resolved).finally(() => {
        cdpReady = true;
        if (!childWc.isDestroyed()) {
          childWc.removeListener('will-navigate', willNavGuard);
          if (deferredUrl) {
            void childWc.loadURL(deferredUrl);
          }
        }
      });
    });
  }

  get accountId(): string {
    return this.latestAccount.id;
  }

  async prepareFingerprint(account: AccountRecord): Promise<void> {
    this.latestAccount = account;
    const resolved = resolveEffectiveLocaleAndTimezone(account.fingerprint, {
      country: account.lastExitCountry,
      timezone: account.lastExitTimezone,
      nodeName: account.boundNodeName,
    });
    await applyCdpFingerprintToWebContents(this.rawView.webContents, account.fingerprint, resolved);
  }

  async scanPageMedia(): Promise<RawScannedMediaEntry[]> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) return [];
    const res = await wc.executeJavaScript(buildPageMediaScanScript(), true);
    return Array.isArray(res) ? (res as RawScannedMediaEntry[]) : [];
  }

  sendPrompt(url: string, prompt: string, preview: DialogueProbe, files?: string[]) {
    return sendMusePrompt(this.rawView.webContents, url, prompt, preview, files);
  }

  collectResult(url: string, prompt: string, sample: DialogueProbe, kind: 'image' | 'video' | 'audio') {
    return collectMuseResult(this.rawView.webContents, url, prompt, sample, kind);
  }

  readDialogue(url: string, prompt?: string): Promise<DialogueProbe> {
    return readDialogueFromWebContents(this.rawView.webContents, url, prompt);
  }

  async probeMuseTaskStatus(): Promise<MusePageProbeSnapshot | null> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed() || wc.isLoading()) return null;
    const url = wc.getURL();
    if (!isMuseMonitorableUrl(url)) return null;
    try {
      const res = await wc.executeJavaScript(buildMuseTaskProbeScript(), true);
      if (res && typeof res === 'object') {
        return res as MusePageProbeSnapshot;
      }
      return null;
    } catch {
      return null;
    }
  }

  async getBlobMeta(
    blobUrl: string,
  ): Promise<{ ok: boolean; size: number; mimeType: string; error?: string }> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) {
      return { ok: false, size: 0, mimeType: '', error: '网页视图已关闭' };
    }
    const res = await wc.executeJavaScript(buildBlobMetaScript(blobUrl), true);
    if (res && typeof res === 'object') {
      const obj = res as { ok?: boolean; size?: number; mimeType?: string; error?: string };
      return {
        ok: Boolean(obj.ok),
        size: typeof obj.size === 'number' ? obj.size : 0,
        mimeType: typeof obj.mimeType === 'string' ? obj.mimeType : '',
        error: obj.error,
      };
    }
    return { ok: false, size: 0, mimeType: '', error: '无法读取 Blob 元数据' };
  }

  async readBlobChunk(blobUrl: string, start: number, end: number): Promise<Uint8Array | null> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) return null;
    const res = await wc.executeJavaScript(buildBlobChunkScript(blobUrl, start, end), true);
    if (res instanceof Uint8Array) return res;
    if (ArrayBuffer.isView(res)) {
      return new Uint8Array(res.buffer, res.byteOffset, res.byteLength);
    }
    return null;
  }

  async extractPendingTexts(targetLang: TranslateTargetLang): Promise<ExtractedPageTexts> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) {
      return { pageLang: '', hasJapaneseDom: false, items: [] };
    }
    const res = await wc.executeJavaScript(buildExtractPendingTextsScript(targetLang), true);
    if (res && typeof res === 'object' && Array.isArray((res as ExtractedPageTexts).items)) {
      return res as ExtractedPageTexts;
    }
    return { pageLang: '', hasJapaneseDom: false, items: [] };
  }

  async applyTranslations(
    pairs: Array<[number, string]>,
    targetLang: TranslateTargetLang,
  ): Promise<number> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed() || pairs.length === 0) return 0;
    const res = await wc.executeJavaScript(buildApplyTranslationsScript(pairs, targetLang), true);
    return typeof res === 'number' ? res : 0;
  }

  async isTranslationDirty(): Promise<boolean> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) return false;
    const res = await wc.executeJavaScript(buildCheckTranslateDirtyScript(), true);
    return Boolean(res);
  }

  async restoreOriginalText(): Promise<number> {
    const wc = this.rawView.webContents;
    if (wc.isDestroyed()) return 0;
    const res = await wc.executeJavaScript(buildRestoreOriginalTextScript(), true);
    return typeof res === 'number' ? res : 0;
  }

  setBounds(bounds: BoundsRect): void {
    this.rawView.setBounds(bounds);
  }

  setVisible(visible: boolean): void {
    this.rawView.setVisible(visible);
  }

  loadUrl(url: string): void {
    if (!this.rawView.webContents.isDestroyed()) {
      void this.rawView.webContents.loadURL(url);
    }
  }

  reload(): void {
    if (!this.rawView.webContents.isDestroyed()) {
      this.rawView.webContents.reload();
    }
  }

  goBack(): void {
    if (!this.rawView.webContents.isDestroyed() && this.rawView.webContents.navigationHistory.canGoBack()) {
      this.rawView.webContents.navigationHistory.goBack();
    }
  }

  goForward(): void {
    if (!this.rawView.webContents.isDestroyed() && this.rawView.webContents.navigationHistory.canGoForward()) {
      this.rawView.webContents.navigationHistory.goForward();
    }
  }

  stop(): void {
    if (!this.rawView.webContents.isDestroyed()) {
      this.rawView.webContents.stop();
    }
  }

  destroy(): void {
    if (!this.rawView.webContents.isDestroyed()) {
      this.rawView.webContents.close({ waitForBeforeUnload: false });
    }
  }
}

export class ElectronWindowBackendAdapter implements WindowBackendAdapter {
  private mainWindow: BrowserWindow | null = null;
  private onDockCallback: ((accountId: string) => void) | null = null;
  private onForceHibernateCallback: ((accountId: string) => Promise<void>) | null = null;

  constructor(
    private readonly deps: {
      sessionManager: AccountSessionManager;
      getActiveDownloadCount: (accountId: string) => number;
      cancelAccountDownloads: (accountId: string) => void;
      onPageStatus: (status: ActivePageStatus) => void;
      onOpenNewTab?: (accountId: string, url: string) => void;
      onTabShortcut?: (accountId: string, tabId: string, shortcut: 'new-tab' | 'close-tab') => void;
      onAcceleratedDownload?: (accountId: string, url: string, referer: string) => void;
      onPopoutFocus?: (accountId: string) => void;
      preloadPath: string;
      getPopoutUrl?: (accountId: string) => string | null;
    },
  ) {}

  attachMainWindow(
    win: BrowserWindow,
    callbacks: {
      onDock: (accountId: string) => void;
      onForceHibernate: (accountId: string) => Promise<void>;
    },
  ): void {
    this.mainWindow = win;
    this.onDockCallback = callbacks.onDock;
    this.onForceHibernateCallback = callbacks.onForceHibernate;
  }

  async ensureSession(account: AccountRecord) {
    const res = await this.deps.sessionManager.ensureAccountSession(account);
    if (!res.ok) return res;
    return { ok: true as const, partition: res.partition };
  }

  async openProduction(account: AccountRecord, task: ProjectTask) {
    const session = await this.ensureSession(account);
    if (!session.ok) throw new Error(session.message);
    let host: BrowserWindow | null = null;
    try {
      // macOS 上 BaseWindow(show:false)+WebContentsView 的布局视口为 0x0，会导致 checkVisibility 与 rect.height 全为 0；
      // 改用隐藏 BrowserWindow(show:false) 既不弹窗抢焦点，又能保证真实 1200x900 DOM 布局与交互正常工作。
      host = new BrowserWindow({
        show: false,
        width: 1200,
        height: 900,
        useContentSize: true,
        title: account.name + ' · ' + task.id + ' v' + task.version,
        backgroundColor: '#FAF8F5',
        webPreferences: {
          partition: session.partition,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      const activeHost = host;
      const wc = activeHost.webContents;
      let closing = false;
      wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
      activeHost.on('close', (event) => {
        if (!closing && !wc.isDestroyed()) {
          event.preventDefault();
          activeHost.hide();
        }
      });
      const resolved = resolveEffectiveLocaleAndTimezone(account.fingerprint, {
        country: account.lastExitCountry,
        timezone: account.lastExitTimezone,
        nodeName: account.boundNodeName,
      });
      await applyCdpFingerprintToWebContents(wc, account.fingerprint, resolved);
      const worker = productionPage(wc, task, (url, prompt) =>
        readDialogueFromWebContents(wc, url, prompt),
      );
      const origClose = worker.close;
      worker.reveal = () => {
        if (!activeHost.isDestroyed()) activeHost.show();
      };
      worker.canReveal = () => !activeHost.isDestroyed();
      worker.close = () => {
        closing = true;
        origClose();
        if (!activeHost.isDestroyed()) activeHost.destroy();
      };
      return worker;
    } catch (error) {
      if (host && !host.isDestroyed()) host.destroy();
      throw error;
    }
  }

  createAccountView(account: AccountRecord, partition: string, tabId = 'tab-1'): ManagedViewHandle {
    return new ElectronManagedView(
      account,
      partition,
      tabId,
      this.deps.onPageStatus,
      this.deps.onOpenNewTab,
      this.deps.onTabShortcut,
      this.deps.onAcceleratedDownload,
    );
  }

  addViewToMain(view: ManagedViewHandle): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const raw = (view as ElectronManagedView).rawView;
    if (typeof raw.setBorderRadius === 'function') {
      raw.setBorderRadius(20);
    }
    this.mainWindow.contentView.addChildView(raw);
  }

  removeViewFromMain(view: ManagedViewHandle): void {
    if (!this.mainWindow || this.mainWindow.isDestroyed()) return;
    const raw = (view as ElectronManagedView).rawView;
    try {
      this.mainWindow.contentView.removeChildView(raw);
    } catch {
      // ignore if not currently attached
    }
    // 将键盘与鼠标焦点交还主界面，避免关闭或打开弹窗后输入失焦
    if (this.mainWindow.isFocused() && !this.mainWindow.webContents.isDestroyed()) {
      this.mainWindow.webContents.focus();
    }
  }

  createPopoutWindow(
    account: AccountRecord,
    view: ManagedViewHandle | null,
    onCloseRequest: () => Promise<boolean>,
  ): PopoutWindowHandle {
    let currentRaw: WebContentsView | null = view ? (view as ElectronManagedView).rawView : null;
    const popoutUrl = this.deps.getPopoutUrl?.(account.id) ?? null;
    const topBarHeight = popoutUrl ? 84 : 0;

    const win = new BrowserWindow({
      width: 1160,
      height: 780,
      minWidth: 720,
      minHeight: 500,
      title: `${account.name} — Muse`,
      titleBarStyle: 'hiddenInset',
      trafficLightPosition: { x: 16, y: 14 },
      backgroundColor: '#FFFFFF',
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
      },
    });

    if (popoutUrl) {
      if (popoutUrl.startsWith('http://') || popoutUrl.startsWith('https://')) {
        void win.loadURL(popoutUrl);
      } else {
        void win.loadFile(popoutUrl, { query: { accountId: account.id } });
      }
    }

    const syncPopoutBounds = (): void => {
      if (win.isDestroyed() || !currentRaw) return;
      const [w, h] = win.getContentSize();
      currentRaw.setBounds({ x: 0, y: topBarHeight, width: w, height: Math.max(0, h - topBarHeight) });
    };

    const mountViewInPopout = (nextView: ManagedViewHandle | null): void => {
      if (win.isDestroyed()) return;
      const nextRaw = nextView ? (nextView as ElectronManagedView).rawView : null;
      if (currentRaw && currentRaw !== nextRaw) {
        currentRaw.setVisible(false);
        currentRaw.setBounds({ x: 0, y: 0, width: 0, height: 0 });
        try {
          win.contentView.removeChildView(currentRaw);
        } catch {
          // ignore
        }
      }
      currentRaw = nextRaw;
      if (currentRaw) {
        if (typeof currentRaw.setBorderRadius === 'function') {
          currentRaw.setBorderRadius(0);
        }
        win.contentView.addChildView(currentRaw);
        syncPopoutBounds();
        currentRaw.setVisible(true);
      } else if (win.isFocused() && !win.webContents.isDestroyed()) {
        win.webContents.focus();
      }
    };

    if (view) {
      mountViewInPopout(view);
    }
    win.on('resize', syncPopoutBounds);
    win.on('focus', () => {
      this.deps.onPopoutFocus?.(account.id);
    });

    let bypassCloseGuard = false;
    win.on('close', (event) => {
      if (bypassCloseGuard) return;
      const activeCount = this.deps.getActiveDownloadCount(account.id);
      if (activeCount > 0) {
        event.preventDefault();
        void dialog
          .showMessageBox(win, {
            type: 'warning',
            title: '该账号仍有下载任务进行中',
            message: `${account.name} 当前有 ${activeCount} 个素材正在下载`,
            detail: '关闭窗口会休眠该账号并中断当前下载，建议改为收回主窗口继续后台下载。',
            buttons: ['收回主窗口继续下载', '取消下载并关闭', '继续保留窗口'],
            defaultId: 0,
            cancelId: 2,
          })
          .then(async ({ response }) => {
            if (response === 0) {
              this.onDockCallback?.(account.id);
            } else if (response === 1) {
              await this.onForceHibernateCallback?.(account.id);
            }
          });
        return;
      }

      event.preventDefault();
      void onCloseRequest().then((canClose) => {
        if (canClose && !win.isDestroyed()) {
          bypassCloseGuard = true;
          win.close();
        }
      });
    });

    return {
      accountId: account.id,
      setActiveView: (nextView) => {
        mountViewInPopout(nextView);
      },
      detachView: () => {
        if (!win.isDestroyed() && currentRaw) {
          currentRaw.setVisible(false);
          try {
            win.contentView.removeChildView(currentRaw);
          } catch {
            // ignore
          }
          currentRaw = null;
        }
      },
      isFocused: () => !win.isDestroyed() && win.isFocused(),
      focus: () => {
        if (!win.isDestroyed()) {
          if (win.isMinimized()) win.restore();
          win.focus();
        }
      },
      closeForce: () => {
        if (!win.isDestroyed()) {
          bypassCloseGuard = true;
          win.close();
        }
      },
    };
  }

  getActiveDownloadCount(accountId: string): number {
    return this.deps.getActiveDownloadCount(accountId);
  }

  cancelAccountDownloads(accountId: string): void {
    this.deps.cancelAccountDownloads(accountId);
  }
}
