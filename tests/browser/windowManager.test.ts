import { describe, expect, it } from 'vitest';
import {
  WorkspaceWindowManager,
  type ManagedViewHandle,
  type PopoutWindowHandle,
  type WindowBackendAdapter,
} from '../../src/main/browser/windowManager';
import { generateAccountFingerprint } from '../../src/main/browser/fingerprintProfile';
import type { AccountRecord, BoundsRect } from '../../src/shared/types';

function makeAccount(id: string, name: string): AccountRecord {
  return {
    id,
    name,
    groupName: '默认分组',
    notes: '',
    colorTag: '#3b82f6',
    proxyMode: 'node',
    boundNodeName: 'US-01',
    manualProxyId: null,
    downloadDir: null,
    lastExitIp: null,
    lastExitCountry: null,
    lastExitTimezone: null,
    lastLatencyMs: null,
    lastCheckedAt: null,
    healthStatus: 'ok',
    healthMessage: null,
    runtimeState: 'hibernated',
    fingerprint: generateAccountFingerprint(`seed-${id}-12345678`),
    sortOrder: 0,
    createdAt: '2026-12-26T00:00:00.000Z',
    lastActiveAt: null,
  };
}

class FakeBackend implements WindowBackendAdapter {
  createdViews: Array<FakeView> = [];
  mainChildren: Set<ManagedViewHandle> = new Set();
  popouts: Map<string, FakePopout> = new Map();
  sessionAllowed = true;
  activeDownloads: Map<string, number> = new Map();

  async ensureSession(account: AccountRecord) {
    if (!this.sessionAllowed) {
      return { ok: false as const, reason: 'engine_down' as const, message: '代理引擎未运行' };
    }
    return { ok: true as const, partition: `persist:account-${account.id}` };
  }

  createAccountView(account: AccountRecord, _partition: string): ManagedViewHandle {
    const view = new FakeView(account.id);
    this.createdViews.push(view);
    return view;
  }

  addViewToMain(view: ManagedViewHandle): void {
    this.mainChildren.add(view);
  }

  removeViewFromMain(view: ManagedViewHandle): void {
    this.mainChildren.delete(view);
  }

  createPopoutWindow(
    account: AccountRecord,
    view: ManagedViewHandle | null,
    onCloseRequest: () => Promise<boolean>,
  ): PopoutWindowHandle {
    const pop = new FakePopout(account.id, view, onCloseRequest);
    this.popouts.set(account.id, pop);
    return pop;
  }

  getActiveDownloadCount(accountId: string): number {
    return this.activeDownloads.get(accountId) ?? 0;
  }

  cancelAccountDownloads(accountId: string): void {
    this.activeDownloads.set(accountId, 0);
  }
}

class FakeView implements ManagedViewHandle {
  bounds: BoundsRect = { x: 0, y: 0, width: 0, height: 0 };
  visible = true;
  destroyed = false;
  reloadCount = 0;
  loadUrlCount = 0;
  lastLoadedUrl: string | null = null;
  stoppedCount = 0;

  constructor(public readonly accountId: string) {}
  setBounds(b: BoundsRect): void {
    this.bounds = b;
  }
  setVisible(v: boolean): void {
    this.visible = v;
  }
  loadUrl(url: string): void {
    this.loadUrlCount += 1;
    this.lastLoadedUrl = url;
  }
  reload(): void {
    this.reloadCount += 1;
  }
  goBack(): void {}
  goForward(): void {}
  stop(): void {
    this.stoppedCount += 1;
  }
  destroy(): void {
    this.destroyed = true;
  }
}

class FakePopout implements PopoutWindowHandle {
  focused = 0;
  closed = false;
  attachedView: ManagedViewHandle | null;

  constructor(
    public readonly accountId: string,
    view: ManagedViewHandle | null,
    public readonly onCloseRequest: () => Promise<boolean>,
  ) {
    this.attachedView = view;
  }

  setActiveView(view: ManagedViewHandle | null): void {
    this.attachedView = view;
  }
  detachView(): void {
    this.attachedView = null;
  }
  focus(): void {
    this.focused += 1;
  }
  closeForce(): void {
    this.closed = true;
  }
}

describe('WorkspaceWindowManager', () => {
  it('keeps background accounts alive without reload when switching and migrates exact view on pop-out / dock-back', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 260, y: 48, width: 1000, height: 700 });

    const accA = makeAccount('a', '账号A');
    const accB = makeAccount('b', '账号B');

    await mgr.openOrFocusAccount(accA);
    const viewA = backend.createdViews[0];
    expect(mgr.getRuntimeStates()).toEqual({ a: 'embedded' });
    expect(viewA.loadUrlCount).toBe(1);

    await mgr.openOrFocusAccount(accB);
    expect(mgr.getRuntimeStates()).toEqual({ a: 'embedded', b: 'embedded' });
    expect(viewA.destroyed).toBe(false);
    expect(viewA.reloadCount).toBe(0);
    expect(viewA.visible).toBe(false);

    // Pop out A -> must reuse the EXACT same view instance with 0 reloads
    const popRes = await mgr.popOutAccount(accA);
    expect(popRes.ok).toBe(true);
    expect(mgr.getRuntimeStates().a).toBe('popped_out');
    expect(backend.createdViews).toHaveLength(2);
    expect(backend.popouts.get('a')?.attachedView).toBe(viewA);
    expect(viewA.reloadCount).toBe(0);
    expect(viewA.loadUrlCount).toBe(1);

    // Dock A back -> still exact same instance, 0 reloads
    expect(mgr.dockAccountBack('a')).toBe(true);
    expect(mgr.getRuntimeStates().a).toBe('embedded');
    expect(backend.mainChildren.has(viewA)).toBe(true);
    expect(viewA.reloadCount).toBe(0);

    // Hiding overlay for Asset Library does NOT destroy view
    mgr.setEmbeddedOverlayVisible(false);
    expect(viewA.visible).toBe(false);
    expect(viewA.destroyed).toBe(false);
    mgr.setEmbeddedOverlayVisible(true);
    expect(viewA.visible).toBe(true);
  });

  it('blocks hibernation while account has active downloads unless forced, and enforces fail-closed on engine down', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    const accA = makeAccount('a', '账号A');

    await mgr.openOrFocusAccount(accA);
    backend.activeDownloads.set('a', 1);

    const blocked = await mgr.hibernateAccount('a', false);
    expect(blocked).toEqual({ ok: false, blockedByActiveDownloads: 1 });
    expect(backend.createdViews[0].destroyed).toBe(false);

    // Proxy engine down -> stops active navigation and blocks opening new accounts
    backend.sessionAllowed = false;
    mgr.handleProxyEngineDown();
    expect(backend.createdViews[0].stoppedCount).toBeGreaterThanOrEqual(1);
    expect(backend.createdViews[0].visible).toBe(false);

    // Toggling modal/overlay or calling navigate must NOT reveal or reload non-system view while engine is down
    mgr.setEmbeddedOverlayVisible(false);
    mgr.setEmbeddedOverlayVisible(true);
    expect(backend.createdViews[0].visible).toBe(false);
    const loadsBefore = backend.createdViews[0].loadUrlCount;
    mgr.navigate('a', 'reload');
    mgr.navigate('a', 'home');
    expect(backend.createdViews[0].reloadCount).toBe(0);
    expect(backend.createdViews[0].loadUrlCount).toBe(loadsBefore);

    const openB = await mgr.openOrFocusAccount(makeAccount('b', '账号B'));
    expect(openB.ok).toBe(false);
  });

  it('fail-closes an active view when its bound node is removed or unbound and rebinds active sessions on engine reload', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 260, y: 48, width: 1000, height: 700 });

    const accA = makeAccount('a', '账号A');
    await mgr.openOrFocusAccount(accA);
    const viewA = backend.createdViews[0];
    expect(viewA.visible).toBe(true);

    // Simulate unbinding accA's node (ensureSession now rejects)
    backend.sessionAllowed = false;
    const refreshRes = await mgr.refreshAccountFingerprint(accA);
    expect(refreshRes.ok).toBe(false);
    expect(viewA.stoppedCount).toBeGreaterThanOrEqual(1);
    expect(viewA.visible).toBe(false);

    // Modal close must NOT reveal the blocked account
    mgr.setEmbeddedOverlayVisible(false);
    mgr.setEmbeddedOverlayVisible(true);
    expect(viewA.visible).toBe(false);

    // Rebinding after engine/node recovery restores session and allows visibility again
    backend.sessionAllowed = true;
    const rebindRes = await mgr.rebindActiveSessions([accA]);
    expect(rebindRes.failedAccountIds).toEqual([]);
    mgr.setEmbeddedOverlayVisible(true);
    expect(viewA.visible).toBe(true);
  });

  it('physically detaches hidden embedded views from mainWindow so modals and Studio Home never get click-blocked', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 90, y: 54, width: 1318, height: 834 });

    const accA = makeAccount('a', '账号A');
    const accB = makeAccount('b', '账号B');

    await mgr.openOrFocusAccount(accA);
    const viewA = backend.createdViews[0];
    expect(backend.mainChildren.has(viewA)).toBe(true);
    expect(viewA.visible).toBe(true);

    // Switching to B must detach A from mainWindow.contentView while keeping A alive (0 reloads)
    await mgr.openOrFocusAccount(accB);
    const viewB = backend.createdViews[1];
    expect(backend.mainChildren.has(viewA)).toBe(false);
    expect(viewA.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(viewA.destroyed).toBe(false);
    expect(backend.mainChildren.has(viewB)).toBe(true);

    // Opening a modal (e.g. NodePoolModal) or going Home must detach ALL views from mainWindow.contentView
    mgr.setEmbeddedOverlayVisible(false);
    expect(backend.mainChildren.size).toBe(0);
    expect(viewB.visible).toBe(false);
    expect(viewB.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });
    expect(viewB.destroyed).toBe(false);

    // Closing the modal re-attaches ONLY the active embedded view with zero reloads
    mgr.setEmbeddedOverlayVisible(true);
    expect(backend.mainChildren.size).toBe(1);
    expect(backend.mainChildren.has(viewB)).toBe(true);
    expect(viewB.visible).toBe(true);
    expect(viewB.bounds).toEqual({ x: 90, y: 54, width: 1318, height: 834 });
    expect(viewB.reloadCount).toBe(0);
    expect(viewB.loadUrlCount).toBe(1);
  });

  it('does not clobber overlayVisible=false when async openOrFocusAccount finishes while a modal is open or user went Home', async () => {
    const backend = new FakeBackend();
    let resolveSession!: () => void;
    const origEnsure = backend.ensureSession.bind(backend);
    backend.ensureSession = async (acc) => {
      await new Promise<void>((r) => {
        resolveSession = r;
      });
      return origEnsure(acc);
    };

    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 90, y: 54, width: 1318, height: 834 });

    const accA = makeAccount('a', '账号A');
    const openPromise = mgr.openOrFocusAccount(accA);

    // User opens NodePoolModal (or returns to Studio Home) before openAccount finishes
    mgr.setEmbeddedOverlayVisible(false);
    resolveSession();
    const res = await openPromise;

    expect(res.ok).toBe(true);
    const viewA = backend.createdViews[0];
    // Must stay physically detached and invisible so it NEVER swallows clicks on NodePoolModal
    expect(backend.mainChildren.has(viewA)).toBe(false);
    expect(viewA.visible).toBe(false);
    expect(viewA.bounds).toEqual({ x: 0, y: 0, width: 0, height: 0 });

    // Once modal closes and overlay is shown again, viewA attaches cleanly
    mgr.setEmbeddedOverlayVisible(true);
    expect(backend.mainChildren.has(viewA)).toBe(true);
    expect(viewA.visible).toBe(true);
    expect(viewA.bounds).toEqual({ x: 90, y: 54, width: 1318, height: 834 });
  });

  it('navigates an isolated account view to arbitrary http/https URLs while rejecting unsafe schemes and respecting fail-closed', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 90, y: 54, width: 1318, height: 834 });

    const accA = makeAccount('a', '账号A');
    await mgr.openOrFocusAccount(accA);
    const viewA = backend.createdViews[0];

    mgr.navigate('a', 'url', 'chatgpt.com');
    expect(viewA.lastLoadedUrl).toBe('https://chatgpt.com/');

    // Dangerous schemes must be ignored
    const loadsAfterValid = viewA.loadUrlCount;
    mgr.navigate('a', 'url', 'file:///etc/passwd');
    mgr.navigate('a', 'url', 'javascript:alert(1)');
    expect(viewA.loadUrlCount).toBe(loadsAfterValid);

    // Fail-Closed when engine goes down must block custom URL navigation too
    mgr.handleProxyEngineDown();
    mgr.navigate('a', 'url', 'https://example.com');
    expect(viewA.loadUrlCount).toBe(loadsAfterValid);
  });

  it('supports multiple tabs per account with zero-reload switching, blank new tab detaching, tab closing, and pop-out/dock-back migration', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 90, y: 88, width: 1318, height: 800 });

    const accA = makeAccount('a', '账号A');
    await mgr.openOrFocusAccount(accA);
    const tab1View = backend.createdViews[0];
    const initialTabs = mgr.getAccountTabs()['a'];
    expect(initialTabs?.tabs).toHaveLength(1);
    const tab1Id = initialTabs.tabs[0].tabId;
    expect(initialTabs.activeTabId).toBe(tab1Id);
    expect(backend.mainChildren.has(tab1View)).toBe(true);

    // Create a blank new tab -> detaches tab1 without destroying it, and keeps blank tab detached for NewTabCanvas
    const createdBlank = await mgr.createTab(accA);
    expect(createdBlank.ok).toBe(true);
    const tab2Id = createdBlank.tabId!;
    const tab2View = backend.createdViews[1];
    expect(mgr.getAccountTabs()['a'].tabs).toHaveLength(2);
    expect(mgr.getAccountTabs()['a'].activeTabId).toBe(tab2Id);
    expect(mgr.getAccountTabs()['a'].tabs[1].isBlank).toBe(true);
    expect(backend.mainChildren.size).toBe(0);
    expect(tab1View.destroyed).toBe(false);

    // Navigate blank tab2 to gmail.com -> flips isBlank=false and attaches tab2View
    mgr.navigate('a', 'url', 'gmail.com');
    expect(tab2View.lastLoadedUrl).toBe('https://gmail.com/');
    expect(mgr.getAccountTabs()['a'].tabs[1].isBlank).toBe(false);
    expect(backend.mainChildren.size).toBe(1);
    expect(backend.mainChildren.has(tab2View)).toBe(true);

    // Switch back to tab1 -> zero reload on both tabs, tab2 detaches, tab1 re-attaches
    expect(mgr.switchTab('a', tab1Id)).toBe(true);
    expect(mgr.getAccountTabs()['a'].activeTabId).toBe(tab1Id);
    expect(backend.mainChildren.has(tab1View)).toBe(true);
    expect(backend.mainChildren.has(tab2View)).toBe(false);
    expect(tab1View.reloadCount).toBe(0);
    expect(tab2View.reloadCount).toBe(0);

    // Pop out account -> migrates ALL tabs with zero reload, and switching tabs in popout swaps popout activeView
    const popRes = await mgr.popOutAccount(accA);
    expect(popRes.ok).toBe(true);
    const popout = backend.popouts.get('a')!;
    expect(popout.attachedView).toBe(tab1View);
    expect(mgr.switchTab('a', tab2Id)).toBe(true);
    expect(popout.attachedView).toBe(tab2View);
    expect(tab1View.reloadCount).toBe(0);
    expect(tab2View.reloadCount).toBe(0);

    // Dock back -> keeps both tabs alive with tab2 active in main window
    expect(mgr.dockAccountBack('a')).toBe(true);
    expect(mgr.getAccountTabs()['a'].tabs).toHaveLength(2);
    expect(mgr.getAccountTabs()['a'].activeTabId).toBe(tab2Id);
    expect(backend.mainChildren.has(tab2View)).toBe(true);

    // Close active tab2 -> destroys tab2View only, switches back to tab1View
    const closeTab2 = await mgr.closeTab('a', tab2Id);
    expect(closeTab2.ok).toBe(true);
    expect(tab2View.destroyed).toBe(true);
    expect(tab1View.destroyed).toBe(false);
    expect(mgr.getAccountTabs()['a'].tabs).toHaveLength(1);
    expect(mgr.getAccountTabs()['a'].activeTabId).toBe(tab1Id);
    expect(backend.mainChildren.has(tab1View)).toBe(true);

    // Closing the last tab while downloads are active must be blocked
    backend.activeDownloads.set('a', 1);
    const closeLastBlocked = await mgr.closeTab('a', tab1Id);
    expect(closeLastBlocked).toEqual({ ok: false, blockedByActiveDownloads: 1 });
    expect(tab1View.destroyed).toBe(false);

    // Once downloads finish, closing the last tab cleanly hibernates the account
    backend.activeDownloads.set('a', 0);
    const closeLastOk = await mgr.closeTab('a', tab1Id);
    expect(closeLastOk.ok).toBe(true);
    expect(tab1View.destroyed).toBe(true);
    expect(mgr.getRuntimeStates()['a']).toBeUndefined();
  });

  it('physically detaches and re-attaches a popout window active view when popout overlay visibility toggles', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    const accA = makeAccount('a', '账号A');

    await mgr.popOutAccount(accA);
    const viewA = backend.createdViews[0];
    const popout = backend.popouts.get('a')!;
    expect(popout.attachedView).toBe(viewA);

    // Opening a drawer inside the popout window detaches the WebContentsView without destroying or reloading it
    mgr.setPopoutOverlayVisible('a', false);
    expect(popout.attachedView).toBeNull();
    expect(viewA.destroyed).toBe(false);
    expect(viewA.reloadCount).toBe(0);

    // Closing the drawer re-attaches the exact same view
    mgr.setPopoutOverlayVisible('a', true);
    expect(popout.attachedView).toBe(viewA);
    expect(viewA.reloadCount).toBe(0);
  });

  it('enables, updates target language, and cleanly restores per-tab page translation without reloading', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    const accA = makeAccount('a', '账号A');
    await mgr.openOrFocusAccount(accA);

    const viewA = backend.createdViews[0] as FakeView & {
      extractPendingTexts?: (lang: string) => Promise<{
        pageLang: string;
        hasJapaneseDom: boolean;
        items: Array<{ id: number; text: string }>;
      }>;
      applyTranslations?: (pairs: Array<[number, string]>, lang: string) => Promise<number>;
      isTranslationDirty?: () => Promise<boolean>;
      restoreOriginalText?: () => Promise<number>;
    };

    const appliedLog: Array<{ lang: string; pairs: Array<[number, string]> }> = [];
    let restoreCalls = 0;
    let observedJapaneseFlag = false;
    viewA.extractPendingTexts = async () => ({
      pageLang: 'ja',
      hasJapaneseDom: true,
      items: [{ id: 1, text: '144秒動画を生成' }],
    });
    viewA.applyTranslations = async (pairs, lang) => {
      appliedLog.push({ lang, pairs });
      return pairs.length;
    };
    viewA.isTranslationDirty = async () => false;
    viewA.restoreOriginalText = async () => {
      restoreCalls += 1;
      return 1;
    };

    mgr.setTranslationHandler(async (_accId, texts, lang, opts) => {
      if (opts?.isJapanesePage) observedJapaneseFlag = true;
      return texts.map((t) => `${lang}:${t}`);
    });

    const onRes = await mgr.setActiveTabTranslation('a', true, 'zh-CN');
    expect(onRes.ok).toBe(true);
    expect(observedJapaneseFlag).toBe(true);
    expect(appliedLog).toEqual([{ lang: 'zh-CN', pairs: [[1, 'zh-CN:144秒動画を生成']] }]);
    expect(mgr.getAccountTabs()['a']?.tabs[0]?.translateEnabled).toBe(true);
    expect(mgr.getAccountTabs()['a']?.tabs[0]?.translateTargetLang).toBe('zh-CN');
    expect(viewA.reloadCount).toBe(0);

    const offRes = await mgr.setActiveTabTranslation('a', false, 'zh-CN');
    expect(offRes.ok).toBe(true);
    expect(restoreCalls).toBe(1);
    expect(mgr.getAccountTabs()['a']?.tabs[0]?.translateEnabled).toBe(false);
    mgr.disposeAll();
  });

  it('collects only non-loading muse.ai tabs for monitoring and accurately reports active view focus', async () => {
    const backend = new FakeBackend();
    const mgr = new WorkspaceWindowManager(backend);
    mgr.setContentBounds({ x: 90, y: 88, width: 1318, height: 800 });

    const accA = makeAccount('a', '账号A');
    const accB = makeAccount('b', '账号B');
    await mgr.openOrFocusAccount(accA);
    await mgr.openOrFocusAccount(accB);

    const viewA = backend.createdViews[0] as FakeView & {
      probeMuseTaskStatus?: () => Promise<null>;
    };
    const viewB = backend.createdViews[1] as FakeView & {
      probeMuseTaskStatus?: () => Promise<null>;
    };
    viewA.probeMuseTaskStatus = async () => null;
    viewB.probeMuseTaskStatus = async () => null;

    const tabAId = mgr.getAccountTabs()['a']!.activeTabId ?? undefined;
    const tabBId = mgr.getAccountTabs()['b']!.activeTabId ?? undefined;

    // Mark both tabs finished loading: A on muse.ai, B on gmail.com
    mgr.updateTabStatus({
      accountId: 'a',
      tabId: tabAId,
      url: 'https://muse.ai/chat/1',
      title: 'Muse',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
    });
    mgr.updateTabStatus({
      accountId: 'b',
      tabId: tabBId,
      url: 'https://mail.google.com/',
      title: 'Gmail',
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
    });

    // Active embedded account is B; A is background muse.ai tab -> only A returned, isViewedNow=false
    const tabsWhenBActive = mgr.getMonitorableMuseTabs(true);
    expect(tabsWhenBActive).toHaveLength(1);
    expect(tabsWhenBActive[0]?.accountId).toBe('a');
    expect(tabsWhenBActive[0]?.isViewedNow).toBe(false);

    // Switch back to A -> isViewedNow=true when main window focused, false when main window unfocused
    await mgr.openOrFocusAccount(accA);
    expect(mgr.getMonitorableMuseTabs(true)[0]?.isViewedNow).toBe(true);
    expect(mgr.getMonitorableMuseTabs(false)[0]?.isViewedNow).toBe(false);

    // Return to Studio Home (overlay hidden) -> isViewedNow=false even if main window focused
    mgr.setEmbeddedOverlayVisible(false);
    expect(mgr.getMonitorableMuseTabs(true)[0]?.isViewedNow).toBe(false);
    mgr.disposeAll();
  });
});
