import fs from 'node:fs';
import path from 'node:path';
import {
  app,
  BrowserWindow,
  dialog,
  nativeImage,
  nativeTheme,
  Notification,
  safeStorage,
  session as electronSession,
  shell,
} from 'electron';
import { IPC_CHANNELS } from '../shared/ipc';
import { CLI_WORKER_LABELS, type CliWorkerKind } from '../shared/collaboration';
import type { ProxyNodeSummary } from '../shared/types';
import { ElectronWindowBackendAdapter } from './browser/electronWindowAdapter';
import {
  buildCoherentMacChromeUa,
  resolveEffectiveLocaleAndTimezone,
} from './browser/fingerprintProfile';
import { MuseAutoLoginManager } from './browser/museAutoLogin';
import { MuseTaskTracker } from './browser/museTaskMonitor';
import { createGoogleGtxTransport, PageTranslationService } from './browser/pageTranslator';
import { pruneOrphanedAccountPartitions } from './browser/partitionCleanup';
import { AccountSessionManager, getAccountPartition } from './browser/sessionManager';
import { sanitizeChromeUserAgent } from './browser/uaAndPolicy';
import { WorkspaceWindowManager } from './browser/windowManager';
import { AssetMaintenanceService } from './downloads/assetService';
import { UnifiedDownloadManager } from './downloads/downloadManager';
import { registerMediaProtocol, registerMediaProtocolScheme } from './downloads/mediaProtocol';
import { AccountMediaSniffer } from './downloads/mediaSniffer';
import { ArchivePathResolver } from './downloads/pathResolver';
import {
  buildBootstrapState,
  registerIpcHandlers,
  resolveAccountTargetNodeName,
  type MainHandlerContext,
} from './ipc/registerHandlers';
import { DOWNLOAD_ACCELERATOR_SLOT_ID, MihomoManager } from './proxy/mihomoManager';
import {
  mergeMultiProxySources,
  parseClashYamlProxies,
  type YamlProxySourceGroup,
} from './proxy/proxyParser';
import { openAppDatabase } from './storage/database';
import { registerProjectDesk } from './ipc/collaboration';
import { MuseAuthWatcher } from './protocol/museAuthWatcher';
import { shouldUpgradeMuseEmail } from './protocol/museQuota';
import { MuseQuotaManager, observeMuseSessionChunks } from './protocol/museQuotaManager';
import { parseQuotaRetryAtFromText } from '../shared/museQuota';
import { createNativeProtocolWorker } from './protocol/protocolWorker';
import { AppRepositories } from './storage/repositories';
import { SecretVault } from './storage/vault';
import { OffscreenThumbnailWorker } from './thumbnails/thumbnailWorker';

registerMediaProtocolScheme();

let mainWindow: BrowserWindow | null = null;
let ctx: MainHandlerContext | null = null;

function resolveMihomoBinaryPath(customPath: string | null): string {
  if (customPath && fs.existsSync(customPath)) {
    return customPath;
  }
  const packagedPath = path.join(process.resourcesPath, 'bin', 'mihomo');
  if (fs.existsSync(packagedPath)) {
    return packagedPath;
  }
  return path.resolve(process.cwd(), 'resources', 'bin', 'mihomo');
}

function broadcastToAllWindows(channel: string, payload: unknown): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      win.webContents.send(channel, payload);
    }
  }
}

function resolveDevAppIconPath(): string | null {
  const candidates = [
    path.resolve(process.cwd(), 'src', 'renderer', 'src', 'assets', 'brand', 'muse-app-icon-prism.png'),
    path.resolve(__dirname, '../../src/renderer/src/assets/brand/muse-app-icon-prism.png'),
  ];
  for (const p of candidates) {
    if (fs.existsSync(p)) return p;
  }
  return null;
}

function createMainWindow(preloadPath: string): BrowserWindow {
  nativeTheme.themeSource = 'light';
  const devIconPath = !app.isPackaged ? resolveDevAppIconPath() : null;
  if (devIconPath && process.platform === 'darwin' && app.dock) {
    const dockImg = nativeImage.createFromPath(devIconPath);
    if (!dockImg.isEmpty()) {
      app.dock.setIcon(dockImg);
    }
  }
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 1120,
    minHeight: 720,
    title: 'Muse Workbench',
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 16 },
    backgroundColor: '#1B1C23',
    icon: devIconPath ?? undefined,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
    },
  });

  if (process.env.ELECTRON_RENDERER_URL) {
    void win.loadURL(process.env.ELECTRON_RENDERER_URL);
  } else {
    void win.loadFile(path.join(__dirname, '../renderer/index.html'));
  }

  win.on('closed', () => {
    mainWindow = null;
  });

  return win;
}

const gotSingleLock = app.requestSingleInstanceLock();
if (!gotSingleLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.show();
      mainWindow.focus();
    }
  });

  app.whenReady().then(async () => {
    // Strip Electron/AppName tokens from default fallback UA early
    app.userAgentFallback = sanitizeChromeUserAgent(app.userAgentFallback || '');
    const userDataDir = app.getPath('userData');
    const db = openAppDatabase(path.join(userDataDir, 'muse-workbench.db'));
    const vault = new SecretVault({
      isEncryptionAvailable: () => safeStorage.isEncryptionAvailable(),
      encryptString: (s) => safeStorage.encryptString(s),
      decryptString: (b) => safeStorage.decryptString(b),
    });
    const repos = new AppRepositories(db, vault);
    // 启动前先彻底清理已删除账号遗留在磁盘上的孤立浏览器环境目录
    pruneOrphanedAccountPartitions(
      userDataDir,
      repos.listAccounts().map((a) => a.id),
    );
    let projectsRef: ReturnType<typeof registerProjectDesk> | null = null;
    registerMediaProtocol(repos, () => projectsRef?.desk.projectRoots() ?? []);

    const mihomo = new MihomoManager();
    const pathResolver = new ArchivePathResolver();
    const assetService = new AssetMaintenanceService({
      repos,
      trashFile: async (filePath) => {
        await shell.trashItem(filePath);
      },
    });
    const thumbDir = path.join(userDataDir, 'thumbnails');
    const thumbnailWorker = new OffscreenThumbnailWorker({
      preloadPath: path.join(__dirname, '../preload/thumbnailPreload.js'),
      getHtmlUrl: () => {
        if (process.env.ELECTRON_RENDERER_URL) {
          return `${process.env.ELECTRON_RENDERER_URL}/thumbnail.html`;
        }
        return path.join(__dirname, '../renderer/thumbnail.html');
      },
    });

    const mediaSniffer = new AccountMediaSniffer((accountId, items) => {
      broadcastToAllWindows(IPC_CHANNELS.EVENT_MEDIA_CAPTURED, { accountId, items });
    });

    const downloadManager = new UnifiedDownloadManager({
      repos,
      pathResolver,
      onProgress: (evt) => broadcastToAllWindows(IPC_CHANNELS.EVENT_DOWNLOAD_PROGRESS, evt),
      onCompleted: (asset) => {
        broadcastToAllWindows(IPC_CHANNELS.EVENT_ASSET_ADDED, asset);
        if (asset.mediaType === 'video') {
          const thumbPath = path.join(thumbDir, `${asset.id}.jpg`);
          void thumbnailWorker.generateVideoThumbnail(asset.id, thumbPath).then((ok) => {
            if (ok) {
              const updated = repos.updateAsset(asset.id, { thumbnailPath: thumbPath });
              if (updated) {
                broadcastToAllWindows(IPC_CHANNELS.EVENT_ASSET_ADDED, updated);
              }
            }
          });
        }
      },
      resolveAcceleratedContext: async (accountId, url, referer) => {
        const account = repos.getAccount(accountId);
        if (!account) return null;

        let localProxyPort: number | null = null;
        if (account.proxyMode !== 'system') {
          if (!mihomo.isRunning()) return null; // Fail-Closed：代理未就绪绝不直连下载
          const dedicatedDownloadNode = repos.getSettings().downloadProxyNodeName;
          if (dedicatedDownloadNode) {
            const dedicatedSlot = mihomo.getAccountSlotPort(DOWNLOAD_ACCELERATOR_SLOT_ID);
            if (dedicatedSlot.ok) {
              localProxyPort = dedicatedSlot.port;
            }
          }
          if (localProxyPort === null) {
            const slot = mihomo.getAccountSlotPort(accountId);
            if (!slot.ok) return null; // Fail-Closed：账号节点未就绪绝不直连下载
            localProxyPort = slot.port;
          }
        }

        const partition = getAccountPartition(accountId);
        const ses = electronSession.fromPartition(partition);
        const cookies = await ses.cookies.get({ url }).catch(() => []);
        const cookieHeader = cookies.map((c) => `${c.name}=${c.value}`).join('; ');

        const resolvedGeo = resolveEffectiveLocaleAndTimezone(account.fingerprint, {
          country: account.lastExitCountry,
          timezone: account.lastExitTimezone,
          nodeName: account.boundNodeName,
        });
        const { userAgent } = buildCoherentMacChromeUa(
          app.userAgentFallback || '',
          account.fingerprint.macOsVersion,
        );

        const headers: Record<string, string> = {
          'User-Agent': userAgent,
          'Accept-Language': resolvedGeo.acceptLanguage,
        };
        if (cookieHeader) headers.Cookie = cookieHeader;
        if (referer && (referer.startsWith('http://') || referer.startsWith('https://'))) {
          headers.Referer = referer;
        }

        return { localProxyPort, headers };
      },
    });

    let isQuitting = false;
    let quotaManagerRef: MuseQuotaManager | null = null;
    let autoLoginManagerRef: MuseAutoLoginManager | null = null;
    let broadcastStateRef: (() => void) | null = null;
    const seenQuotaByTab = new Map<string, { accountId: string; sig: string }>();
    const pendingLoginEmails = new Map<string, { email: string; at: number }>();
    const PENDING_LOGIN_EMAIL_TTL_MS = 10 * 60_000;
    const takeFreshPendingLoginEmail = (accountId: string): string | null => {
      const rec = pendingLoginEmails.get(accountId);
      if (!rec) return null;
      pendingLoginEmails.delete(accountId);
      return Date.now() - rec.at <= PENDING_LOGIN_EMAIL_TTL_MS ? rec.email : null;
    };
    const clearSeenQuotaForAccount = (accountId: string): void => {
      for (const [tabId, rec] of seenQuotaByTab.entries()) {
        if (rec.accountId === accountId) seenQuotaByTab.delete(tabId);
      }
      pendingLoginEmails.delete(accountId);
    };

    const authWatcher = new MuseAuthWatcher({
      onAuthChanged: async ({ accountId, isAccountSwitchOrFreshLogin }) => {
        if (isQuitting) return;
        if (!repos.getAccount(accountId)) return;
        if (autoLoginManagerRef?.isAccountInOtpLogin(accountId)) return;

        const qm = quotaManagerRef;
        const desk = projectsRef?.desk;
        const prevSnap = qm?.getSnapshot(accountId);

        if (isAccountSwitchOrFreshLogin) {
          const freshManualEmail = takeFreshPendingLoginEmail(accountId);
          clearSeenQuotaForAccount(accountId);
          desk?.clearPoolCooldown(accountId);
          qm?.clearAccount(accountId);
          repos.updateAccountMuseEmail(accountId, freshManualEmail);
          broadcastStateRef?.();
          await qm?.refreshAccount(accountId).catch(() => undefined);
          return;
        }

        const clearedNonQuota =
          desk?.clearPoolCooldown(accountId, ['login', 'offline', 'blocked', 'rate']) ?? false;
        qm?.clearAccount(accountId);
        if (clearedNonQuota) broadcastStateRef?.();
        const nextSnap = await qm?.refreshAccount(accountId).catch(() => undefined);
        if (nextSnap?.success && nextSnap.subscription) {
          const prevSub = prevSnap?.subscription;
          const prevUsage = prevSub?.usage.percentUsed;
          const nextUsage = nextSnap.subscription.usage.percentUsed;
          const tierChanged = Boolean(prevSub && prevSub.tier.tierId !== nextSnap.subscription.tier.tierId);
          const usageDropped =
            typeof prevUsage === 'number' && typeof nextUsage === 'number' && nextUsage < prevUsage;
          const becameUnlimited =
            prevSub?.usage.state !== 'UNLIMITED' &&
            nextSnap.subscription.usage.state === 'UNLIMITED';
          if (tierChanged || usageDropped || becameUnlimited) {
            if (desk?.clearPoolCooldown(accountId)) {
              broadcastStateRef?.();
            }
          }
        }
      },
    });

    const sessionManager = new AccountSessionManager(mihomo, (accountId, ses) => {
      observeMuseSessionChunks(ses);
      authWatcher.attach(accountId, ses);
      downloadManager.attachToSession(
        accountId,
        () => {
          const acc = repos.getAccount(accountId);
          return {
            name: acc?.name ?? accountId,
            groupName: acc?.groupName ?? '默认分组',
          };
        },
        ses,
      );
      mediaSniffer.attachToSession(accountId, ses);
    });

    const preloadPath = path.join(__dirname, '../preload/index.js');
    const museTaskTracker = new MuseTaskTracker();
    let windowManagerRef: WorkspaceWindowManager | null = null;
    const backendAdapter = new ElectronWindowBackendAdapter({
      sessionManager,
      getActiveDownloadCount: (accountId) => downloadManager.getActiveDownloadCount(accountId),
      cancelAccountDownloads: (accountId) => downloadManager.cancelAccountDownloads(accountId),
      onPageStatus: (status) => {
        windowManagerRef?.updateTabStatus(status);
        broadcastToAllWindows(IPC_CHANNELS.EVENT_PAGE_STATUS, status);
      },
      onOpenNewTab: (accountId, url) => {
        const acc = repos.getAccount(accountId);
        if (acc && windowManagerRef) {
          void windowManagerRef.createTab(acc, url);
        }
      },
      onTabShortcut: (accountId, tabId, shortcut) => {
        const acc = repos.getAccount(accountId);
        if (!acc || !windowManagerRef) return;
        if (shortcut === 'new-tab') {
          void windowManagerRef.createTab(acc);
        } else if (shortcut === 'close-tab') {
          void windowManagerRef.closeTab(accountId, tabId, false);
        }
      },
      onAcceleratedDownload: (accountId, url, referer) => {
        void downloadManager.startAcceleratedUrlDownload({ accountId, url, referer });
      },
      onPopoutFocus: (accountId) => {
        if (museTaskTracker.markAccountViewed(accountId)) {
          broadcastState();
        }
      },
      preloadPath,
      getPopoutUrl: (accountId) => {
        if (process.env.ELECTRON_RENDERER_URL) {
          return `${process.env.ELECTRON_RENDERER_URL}/popout.html?accountId=${encodeURIComponent(accountId)}`;
        }
        return path.join(__dirname, '../renderer/popout.html');
      },
    });
    const windowManager = new WorkspaceWindowManager(backendAdapter);
    windowManagerRef = windowManager;

    const pageTranslationService = new PageTranslationService(createGoogleGtxTransport());
    windowManager.setTranslationHandler(async (accountId, texts, targetLang, options) => {
      const acc = repos.getAccount(accountId);
      let proxyPort: number | null = null;
      if (acc && acc.proxyMode !== 'system' && mihomo.isRunning()) {
        const dedicated = repos.getSettings().downloadProxyNodeName;
        if (dedicated) {
          const dSlot = mihomo.getAccountSlotPort(DOWNLOAD_ACCELERATOR_SLOT_ID);
          if (dSlot.ok) proxyPort = dSlot.port;
        }
        if (proxyPort === null) {
          const aSlot = mihomo.getAccountSlotPort(accountId);
          if (aSlot.ok) proxyPort = aSlot.port;
        }
      }
      return pageTranslationService.translateBatch(texts, targetLang, {
        localProxyPort: proxyPort,
        isJapanesePage: options?.isJapanesePage,
      });
    });

    const stateCache: MainHandlerContext['stateCache'] = {
      nodes: [],
      rawYamlProxies: [],
      manualNodeNames: new Map<string, string>(),
      engineError: null,
      vaultDecryptFailed: false,
    };

    const runtimeDir = path.join(userDataDir, 'mihomo-runtime');

    const broadcastState = (): void => {
      if (!ctx) return;
      broadcastToAllWindows(IPC_CHANNELS.EVENT_STATE_CHANGED, buildBootstrapState(ctx));
    };

    const reloadEngineFromStorage = async (): Promise<{ missingAccountIds: string[] }> => {
      const sourceGroups: YamlProxySourceGroup[] = [];
      let decryptFailed = false;
      let anyYamlDecryptFailed = false;

      const allNodeSourcesRaw = repos.listNodeSourcesRaw();
      for (const nodeSourceRaw of allNodeSourcesRaw) {
        if (!nodeSourceRaw.yamlResult.ok) {
          decryptFailed = true;
          anyYamlDecryptFailed = true;
        } else {
          const parsed = parseClashYamlProxies(nodeSourceRaw.yamlResult.value);
          if (parsed.ok) {
            sourceGroups.push({
              sourceId: nodeSourceRaw.meta.id,
              sourceName: nodeSourceRaw.meta.name,
              proxies: parsed.proxies,
              summaries: parsed.summaries,
            });
          }
        }
      }

      const manualWithSecrets = repos.listManualProxiesWithSecrets();
      const manualDecryptFailedIds = new Set<string>();
      const validManualEntries = [];
      for (const item of manualWithSecrets) {
        if (item.passwordResult && !item.passwordResult.ok) {
          decryptFailed = true;
          manualDecryptFailedIds.add(item.record.id);
          continue;
        }
        validManualEntries.push({
          id: item.record.id,
          name: item.record.name,
          protocol: item.record.protocol,
          host: item.record.host,
          port: item.record.port,
          username: item.record.username ?? undefined,
          password: item.passwordResult?.ok ? item.passwordResult.value : undefined,
        });
      }

      const merged = mergeMultiProxySources(sourceGroups, validManualEntries);

      stateCache.vaultDecryptFailed = decryptFailed;
      stateCache.rawYamlProxies = merged.proxies;
      stateCache.nodes = merged.summaries;
      stateCache.manualNodeNames = merged.manualIdToNodeName;

      const accounts = repos.listAccounts();
      const manualRecords = manualWithSecrets.map((m) => m.record);
      const bindings = new Map<string, string | null>();
      for (const acc of accounts) {
        if (acc.proxyMode !== 'system') {
          bindings.set(
            acc.id,
            resolveAccountTargetNodeName(acc, manualRecords, merged.manualIdToNodeName),
          );
        }
      }
      const dedicatedDownloadNode = repos.getSettings().downloadProxyNodeName;
      if (dedicatedDownloadNode) {
        bindings.set(DOWNLOAD_ACCELERATOR_SLOT_ID, dedicatedDownloadNode);
      }

      const binaryPath = resolveMihomoBinaryPath(repos.getSettings().customMihomoPath);
      try {
        await mihomo.start(binaryPath, runtimeDir, merged.proxies, bindings);
        stateCache.engineError = null;
        windowManager.handleProxyEngineRecovered();
      } catch (err) {
        stateCache.engineError = err instanceof Error ? err.message : 'mihomo 启动失败';
        for (const acc of accounts) {
          if (acc.proxyMode !== 'system') {
            repos.updateAccountHealth(acc.id, {
              healthStatus: 'engine_down',
              healthMessage: stateCache.engineError,
            });
          }
        }
        windowManager.handleProxyEngineDown();
        return { missingAccountIds: [] };
      }

      const availableSet = new Set(mihomo.getAvailableNodeNames());
      const missingAccountIds: string[] = [];
      for (const acc of accounts) {
        if (acc.proxyMode === 'system') continue;
        const target = bindings.get(acc.id);
        const isManualDecryptFailed =
          acc.proxyMode === 'manual' &&
          acc.manualProxyId !== null &&
          manualDecryptFailedIds.has(acc.manualProxyId);
        const isYamlDecryptFailed =
          acc.proxyMode === 'node' &&
          Boolean(acc.boundNodeName) &&
          anyYamlDecryptFailed &&
          (!target || !availableSet.has(target));

        if (isManualDecryptFailed || isYamlDecryptFailed) {
          missingAccountIds.push(acc.id);
          repos.updateAccountHealth(acc.id, {
            healthStatus: 'decrypt_failed',
            healthMessage: '本地钥匙串无法解密代理凭证，请重新导入节点或从备份恢复',
          });
        } else if (target && !availableSet.has(target)) {
          missingAccountIds.push(acc.id);
          repos.updateAccountHealth(acc.id, {
            healthStatus: 'node_missing',
            healthMessage: '绑定节点已从当前节点源中移除，请重新分配',
          });
        } else if (target) {
          if (
            acc.healthStatus === 'node_missing' ||
            acc.healthStatus === 'engine_down' ||
            acc.healthStatus === 'decrypt_failed'
          ) {
            repos.updateAccountHealth(acc.id, { healthStatus: 'ok', healthMessage: null });
          }
        }
      }

      // Mandatory post-reload session rebind: updates ses.setProxy for every active view and fail-closes missing/blocked accounts
      await windowManager.rebindActiveSessions(repos.listAccounts());

      return { missingAccountIds };
    };

    const quotaManager = new MuseQuotaManager({
      db,
      getAccount: (accountId) => repos.getAccount(accountId),
      listAccounts: () => {
        const provisional = autoLoginManagerRef?.getProvisionalAccountIds();
        return repos.listAccounts().filter((a) => !provisional?.has(a.id));
      },
      ensureAccountSession: (account) => sessionManager.ensureAccountSession(account),
      getUserAgentFallback: () => app.userAgentFallback || '',
      runInternalRenewal: (accountId, fn) => authWatcher.runSuppressed(accountId, fn),
      onUpdated: (accountId, snapshot) => {
        const curEmail = repos.getAccount(accountId)?.museEmail;
        if (snapshot.viewerEmail && shouldUpgradeMuseEmail(curEmail, snapshot.viewerEmail)) {
          repos.updateAccountMuseEmail(accountId, snapshot.viewerEmail);
        }
        projectsRef?.desk.reconcileQuotaSnapshot(accountId, snapshot);
        broadcastState();
      },
      onBatchProgress: (payload) => {
        broadcastToAllWindows(IPC_CHANNELS.EVENT_QUOTA_PROGRESS, payload);
      },
    });
    quotaManagerRef = quotaManager;
    broadcastStateRef = broadcastState;

    const autoLoginManager = new MuseAutoLoginManager({
      repos,
      mihomo,
      sessionManager,
      getNodes: () => stateCache.nodes,
      rebindActiveSessions: async () => {
        await windowManager.rebindActiveSessions(repos.listAccounts());
      },
      isAccountBusy: (accountId) => projectsRef?.desk.isAccountBusyInPool(accountId) ?? false,
      prepareOverwriteAccount: async (accountId, regenerateFingerprint) => {
        const existing = repos.getAccount(accountId);
        if (!existing) return { ok: false, error: '目标账号不存在' };
        const hib = await windowManager.hibernateAccount(accountId, false);
        if (!hib.ok && hib.blockedByActiveDownloads) {
          return {
            ok: false,
            error: `该账号有 ${hib.blockedByActiveDownloads} 个正在下载的素材，请等待下载完成后再覆盖`,
          };
        }
        mediaSniffer.clear(accountId);
        museTaskTracker.resetAccount(accountId);
        clearSeenQuotaForAccount(accountId);
        projectsRef?.desk.clearPoolCooldown(accountId);
        quotaManager.clearAccount(accountId);
        repos.updateAccountMuseEmail(accountId, null);
        await authWatcher.runSuppressed(accountId, () =>
          sessionManager.clearAccountSessionData(accountId),
        );
        authWatcher.resetBaseline(accountId);
        if (regenerateFingerprint) {
          repos.upsertAccount({
            id: existing.id,
            name: existing.name,
            groupName: existing.groupName,
            notes: existing.notes,
            colorTag: existing.colorTag,
            proxyMode: existing.proxyMode,
            boundNodeName: existing.boundNodeName,
            manualProxyId: existing.manualProxyId,
            regenerateFingerprint: true,
            fingerprint: {
              timezoneMode: existing.fingerprint.timezoneMode,
              manualTimezone: existing.fingerprint.manualTimezone,
              localeMode: existing.fingerprint.localeMode,
              manualLocale: existing.fingerprint.manualLocale,
            },
          });
        }
        broadcastState();
        return { ok: true };
      },
      onEvent: (evt) => {
        broadcastToAllWindows(IPC_CHANNELS.EVENT_OTP_PROGRESS, evt);
      },
      onAccountFinalized: (account, opts) => {
        if (opts.email) {
          repos.updateAccountMuseEmail(account.id, opts.email);
        }
        if (opts.importKey) {
          repos.bindImportedOtpKey(opts.importKey, account.id);
        }
        if (opts.addToGlobalPool && !opts.isOverwrite) {
          repos.addAccountToGlobalPool(account.id);
        }
        projectsRef?.desk.clearPoolCooldown(account.id);
        authWatcher.markSettled(account.id);
        void quotaManager.refreshAccount(account.id).catch(() => undefined);
      },
      onStateChanged: () => {
        broadcastState();
      },
    });
    autoLoginManagerRef = autoLoginManager;

    ctx = {
      repos,
      mihomo,
      sessionManager,
      windowManager,
      downloadManager,
      mediaSniffer,
      assetService,
      museTaskTracker,
      quotaManager,
      authWatcher,
      autoLoginManager,
      getMainWindow: () => mainWindow,
      getMihomoBinaryPath: () => resolveMihomoBinaryPath(repos.getSettings().customMihomoPath),
      getRuntimeDir: () => runtimeDir,
      stateCache,
      reloadEngineFromStorage,
      broadcastState,
    };

    mihomo.onEngineExit((code) => {
      stateCache.engineError = `代理引擎异常退出 (exit ${code ?? 'unknown'})`;
      windowManager.handleProxyEngineDown();
      broadcastState();
    });

    windowManager.onStateChange(() => {
      broadcastState();
    });

    registerIpcHandlers(ctx);
    await reloadEngineFromStorage();
    const activeNotifications = new Set<Notification>();

    const notifyCliWorkerPaused = (worker: CliWorkerKind, reason: string, resetAt?: number): void => {
      if (!Notification.isSupported()) return;
      const label = CLI_WORKER_LABELS[worker];
      const resetHint = resetAt
        ? `（预计 ${new Date(resetAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 恢复）`
        : '';
      const notif = new Notification({
        title: `${label} 额度不足已暂停`,
        body: `${reason}${resetHint}。请在 Cockpit Tools 切号（开启自动感知会自动续跑），或点击工作台一键恢复。`,
        silent: false,
      });
      activeNotifications.add(notif);
      const release = (): void => {
        activeNotifications.delete(notif);
      };
      notif.on('click', () => {
        release();
        if (mainWindow && !mainWindow.isDestroyed()) {
          if (mainWindow.isMinimized()) mainWindow.restore();
          mainWindow.show();
          mainWindow.focus();
        }
      });
      notif.on('close', release);
      notif.show();
    };

    const openAndFocusAccount = (accountId: string): void => {
      const acc = repos.getAccount(accountId);
      if (acc) {
        void windowManager.openOrFocusAccount(acc);
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        mainWindow.webContents.send(IPC_CHANNELS.EVENT_FOCUS_ACCOUNT, accountId);
      }
      broadcastState();
    };

    const notifyPoolAttention = (evt: {
      accountId: string;
      accountName: string;
      kind: 'needs_approval' | 'awaiting_decision' | 'reply_no_media';
      summary: string;
      taskTitle: string;
    }): void => {
      if (!Notification.isSupported()) return;
      const titleSuffix =
        evt.kind === 'needs_approval'
          ? ' 待你授权'
          : evt.kind === 'awaiting_decision'
            ? ' 给出选项待确认'
            : ' 回复了建议（未直接生成）';
      const notif = new Notification({
        title: evt.accountName + titleSuffix,
        body:
          evt.kind === 'needs_approval'
            ? `${evt.taskTitle} · ${evt.summary} · 可在工作台卡片直接审批或切入原页`
            : `${evt.taskTitle} · ${evt.summary} · 点击立即打开账号页面`,
        silent: false,
      });
      activeNotifications.add(notif);
      const release = (): void => {
        activeNotifications.delete(notif);
      };
      notif.on('click', () => {
        release();
        openAndFocusAccount(evt.accountId);
      });
      notif.on('close', release);
      notif.show();
    };

    const projects = registerProjectDesk(db, () => mainWindow, windowManager, id => repos.getAccount(id)?.name, {
      vault,
      quotaOf: (id) => quotaManager.getSnapshot(id),
      onAccountActivity: (id) => {
        // 任务完成或触发额度上限后后台刷新该号周用量，保证账号池余量实时同步
        void quotaManager.refreshAccount(id).catch(() => undefined);
      },
      onAttention: notifyPoolAttention,
      open: async (id, task) => {
        const account = repos.getAccount(id);
        if (!account) throw new Error('账号不存在');

        const partition = getAccountPartition(account.id);
        const ses = electronSession.fromPartition(partition);
        const resolvedGeo = resolveEffectiveLocaleAndTimezone(account.fingerprint, {
          country: account.lastExitCountry,
          timezone: account.lastExitTimezone,
          nodeName: account.boundNodeName,
        });
        const { userAgent } = buildCoherentMacChromeUa(
          app.userAgentFallback || '',
          account.fingerprint.macOsVersion,
        );

        return createNativeProtocolWorker({
          task,
          userAgent,
          acceptLanguage: resolvedGeo.acceptLanguage,
          resolveProxyPort: async () => {
            if (account.proxyMode === 'system') {
              const resolved = await ses.resolveProxy('https://muse.ai/').catch(() => 'DIRECT');
              const proxyMatch = String(resolved).match(/\bPROXY\s+\[?([^:\s\]]+)\]?:(\d{1,5})\b/i);
              if (proxyMatch) {
                return {
                  ok: true,
                  proxyHost: proxyMatch[1]!,
                  port: Number(proxyMatch[2]),
                  requireProxy: false,
                };
              }
              return { ok: true, port: null, requireProxy: false };
            }
            if (!mihomo.isRunning()) {
              return { ok: false, port: null, requireProxy: true };
            }
            const slot = mihomo.getAccountSlotPort(account.id);
            if (!slot.ok) {
              return { ok: false, port: null, requireProxy: true };
            }
            return { ok: true, port: slot.port, requireProxy: true };
          },
          loadCookies: async () => {
            const list = await ses.cookies.get({ url: 'https://muse.ai/' }).catch(() => []);
            // 先写入宽域（.muse.ai）再写入精确域（muse.ai），保证 host-only 续签 Cookie 优先
            const ordered = [...list].sort((a, b) => {
              const aWide = a.domain?.startsWith('.') ? 0 : 1;
              const bWide = b.domain?.startsWith('.') ? 0 : 1;
              return aWide - bWide;
            });
            const cookies: Record<string, string> = {};
            const cookiesExp: Record<string, number> = {};
            for (const c of ordered) {
              if (!c.name || !c.value) continue;
              cookies[c.name] = c.value;
              if (typeof c.expirationDate === 'number' && c.expirationDate > 0) {
                cookiesExp[c.name] = Math.floor(c.expirationDate);
              }
            }
            return { cookies, cookiesExp };
          },
          saveCookies: async (nextCookies, nextExp) => {
            await authWatcher.runSuppressed(id, async () => {
              for (const [name, value] of Object.entries(nextCookies)) {
                if (!name || !value) continue;
                try {
                  const existing = await ses.cookies.get({ url: 'https://muse.ai/', name }).catch(() => []);
                  const isHostPrefix = name.startsWith('__Host-');
                  const matchedDomain = !isHostPrefix
                    ? existing.find((c) => c.domain && c.domain.startsWith('.'))?.domain
                    : undefined;
                  const keepHttpOnly = existing.length > 0 ? existing.some((c) => c.httpOnly) : true;
                  // 清理同名旧域重复项，避免旧过期 Cookie 覆盖刚续签的新值
                  for (const old of existing) {
                    const oldDomain = old.domain ?? '';
                    const targetDomain = matchedDomain ?? 'muse.ai';
                    if (oldDomain && oldDomain !== targetDomain) {
                      const removeUrl = `https://${oldDomain.replace(/^\./, '')}${old.path || '/'}`;
                      await ses.cookies.remove(removeUrl, name).catch(() => {});
                    }
                  }
                  await ses.cookies.set({
                    url: 'https://muse.ai/',
                    name,
                    value,
                    path: '/',
                    secure: true,
                    httpOnly: keepHttpOnly,
                    ...(matchedDomain ? { domain: matchedDomain } : {}),
                    ...(nextExp[name] ? { expirationDate: nextExp[name] } : {}),
                  });
                } catch {
                  // 个别浏览器限制属性写回失败不影响当前内存会话继续工作
                }
              }
            });
          },
          openFallbackPage: () => backendAdapter.openProduction(account, task),
          openAccountPage: () => openAndFocusAccount(account.id),
        });
      },
    }, () => broadcastState(), notifyCliWorkerPaused);
    projectsRef = projects;
    ctx.onAccountDeleted = (accountId) => {
      clearSeenQuotaForAccount(accountId);
      projects.removeAccount(accountId);
    };
    ctx.onAccountSessionReset = clearSeenQuotaForAccount;
    ctx.getGlobalPoolMembers = (accountIds) => projects.desk.getGlobalPoolStatus(accountIds);
    ctx.clearPoolCooldown = (accountId, onlyStates) => projects.desk.clearPoolCooldown(accountId, onlyStates);

    const focusAccountFromNotification = (accountId: string, tabId?: string): void => {
      museTaskTracker.markAccountViewed(accountId);
      const runtimeStates = windowManager.getRuntimeStates();
      if (runtimeStates[accountId] === 'popped_out') {
        const acc = repos.getAccount(accountId);
        if (tabId) windowManager.switchTab(accountId, tabId);
        if (acc) void windowManager.openOrFocusAccount(acc);
        broadcastState();
        return;
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
        if (tabId) windowManager.switchTab(accountId, tabId);
        mainWindow.webContents.send(IPC_CHANNELS.EVENT_FOCUS_ACCOUNT, accountId);
      }
      broadcastState();
    };

    const notifyMuseTask = (
      accountId: string,
      tabId: string,
      summary: string,
      approval = false,
    ): void => {
      if (!Notification.isSupported()) return;
      const accountName = repos.getAccount(accountId)?.name ?? accountId;
      const notif = new Notification({
        title: accountName + (approval ? ' 待你授权' : ' 任务已完成'),
        body: approval ? summary : `${summary} · 点击立即切入查看`,
        silent: false,
      });
      activeNotifications.add(notif);
      const release = (): void => {
        activeNotifications.delete(notif);
      };
      notif.on('click', () => {
        release();
        focusAccountFromNotification(accountId, tabId);
      });
      notif.on('close', release);
      notif.show();
    };

    const attachMainWindowLifecycle = (win: BrowserWindow): void => {
      win.on('focus', () => {
        const activeId = windowManager.getActiveEmbeddedAccountId();
        if (
          activeId &&
          windowManager.isAccountActivelyViewed(activeId, true) &&
          museTaskTracker.markAccountViewed(activeId)
        ) {
          broadcastState();
        }
      });

      win.on('close', (event) => {
        if (isQuitting) return;
        if (projects.desk.keepRunning) {
          event.preventDefault();
          win.hide();
          return;
        }
        const activeCount = downloadManager.getActiveDownloadCount();
        if (activeCount > 0) {
          event.preventDefault();
          void dialog
            .showMessageBox(win, {
              type: 'warning',
              title: '仍有素材正在下载',
              message: `当前共有 ${activeCount} 个素材正在下载`,
              detail: '关闭软件会立即终止所有下载并关闭所有账号与代理引擎，确定要完全退出吗？',
              buttons: ['继续保留运行', '取消下载并完全退出'],
              defaultId: 0,
              cancelId: 0,
            })
            .then(({ response }) => {
              if (response === 1) {
                isQuitting = true;
                app.quit();
              }
            });
          return;
        }
        // 关闭主窗口即完全退出整个应用（连同所有独立窗口与内置代理进程），不在后台残留占用
        isQuitting = true;
        app.quit();
      });
    };

    let isPollingMuseTasks = false;
    const uploadPrompts = new Map<string, string>();
    const pollMuseTasks = async (): Promise<void> => {
      if (isQuitting || isPollingMuseTasks) return;
      isPollingMuseTasks = true;
      try {
        const openTabsByAccount = windowManager.getOpenTabIdsByAccount();
        const openTabs = new Set([...openTabsByAccount.values()].flatMap(ids => [...ids]));
        for (const id of uploadPrompts.keys()) if (!openTabs.has(id)) uploadPrompts.delete(id);
        for (const id of seenQuotaByTab.keys()) if (!openTabs.has(id)) seenQuotaByTab.delete(id);
        let anyChanged = museTaskTracker.pruneClosedAccounts(new Set(openTabsByAccount.keys()));
        for (const [accountId, tabIds] of openTabsByAccount.entries()) {
          if (museTaskTracker.pruneAccountTabs(accountId, tabIds)) {
            anyChanged = true;
          }
        }

        const isMainFocused = Boolean(mainWindow && !mainWindow.isDestroyed() && mainWindow.isFocused());
        const targets = windowManager.getMonitorableMuseTabs(isMainFocused);
        if (targets.length === 0) {
          if (anyChanged) broadcastState();
          return;
        }

        const settled = await Promise.allSettled(
          targets.map(async (target) => {
            const snapshot = await Promise.race([
              target.view.probeMuseTaskStatus!(),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), 2200)),
            ]);
            return { target, snapshot };
          }),
        );

        if (isQuitting) return;
        const pendingNotifications: Array<{ accountId: string; tabId: string; summary: string }> = [];
        for (const item of settled) {
          if (item.status !== 'fulfilled' || !item.value.snapshot) continue;
          const { target, snapshot } = item.value;
          if (snapshot.approval) {
            projects.desk.reportBrowserApproval(target.accountId, snapshot.approval);
            const file = snapshot.approval.file;
            const notified = uploadPrompts.get(target.tabId);
            if (!target.isViewedNow && (notified === undefined || (file && notified && notified !== file))) {
              notifyMuseTask(target.accountId, target.tabId, 'Muse 请求上传文件并创建公开链接，可在工作台卡片直批或回到原页查看。', true);
              uploadPrompts.set(target.tabId, file);
            }
          } else {
            projects.desk.reportBrowserApproval(target.accountId, null);
            uploadPrompts.delete(target.tabId);
          }
          const res = museTaskTracker.ingest(target.accountId, snapshot, {
            isViewedNow: target.isViewedNow,
            tabId: target.tabId,
          });
          if (res.changed) anyChanged = true;
          if (snapshot.pendingLoginEmail) {
            pendingLoginEmails.set(target.accountId, {
              email: snapshot.pendingLoginEmail,
              at: Date.now(),
            });
          } else {
            const curAcc = repos.getAccount(target.accountId);
            const isLoginUrl = /\/(?:login|sign-in|signin|oidc\/logged-out|auth)\b/i.test(snapshot.url);
            if (!isLoginUrl) {
              const committedPending = takeFreshPendingLoginEmail(target.accountId);
              const candidateEmail = committedPending ?? snapshot.detectedEmail ?? null;
              if (candidateEmail && shouldUpgradeMuseEmail(curAcc?.museEmail, candidateEmail)) {
                repos.updateAccountMuseEmail(target.accountId, candidateEmail);
                anyChanged = true;
              }
            }
          }
          // 全场景视频/额度联动：前台窗口触发 quota（含对话流原生升级卡片或报错横幅）
          // 按 tab+卡片计数去重记录，避免用户手动解除冷却后因停留在原页面而被反复重锁；
          // 前台成功产出新视频时立即解除该号视频额度冷却并刷新周用量。
          const quotaHitCount = snapshot.quotaBannerCount ?? 0;
          const quotaHit = quotaHitCount > 0 || (snapshot.isError && snapshot.limitKind === 'quota');
          if (quotaHit) {
            const rawQuotaText = (snapshot.quotaBannerText || snapshot.errorLabel || '').trim();
            const parsedRecoveryTs = parseQuotaRetryAtFromText(rawQuotaText) ?? '';
            const quotaSig = `${snapshot.url}#${quotaHitCount}#${snapshot.isError && snapshot.limitKind === 'quota' ? 'err' : 'card'}#${parsedRecoveryTs}#${rawQuotaText.slice(0, 80)}`;
            if (seenQuotaByTab.get(target.tabId)?.sig !== quotaSig) {
              seenQuotaByTab.set(target.tabId, { accountId: target.accountId, sig: quotaSig });
              if (
                projects.desk.recordQuotaLimit(target.accountId, {
                  source: 'browser',
                  errorText: rawQuotaText || undefined,
                })
              ) {
                anyChanged = true;
              }
            }
          } else {
            seenQuotaByTab.delete(target.tabId);
          }
          if (res.completedEvent) {
            if (res.completedEvent.newVideoCount > 0) {
              if (projects.desk.clearPoolCooldown(target.accountId, ['quota'])) {
                anyChanged = true;
              }
              void quotaManager.refreshAccount(target.accountId).catch(() => undefined);
            }
            if (res.completedEvent.shouldNotify) {
              pendingNotifications.push({
                accountId: res.completedEvent.accountId,
                tabId: res.completedEvent.tabId,
                summary: res.completedEvent.summary,
              });
            }
          }
        }

        if (anyChanged) broadcastState();
        for (const evt of pendingNotifications) {
          notifyMuseTask(evt.accountId, evt.tabId, evt.summary);
        }
      } finally {
        isPollingMuseTasks = false;
      }
    };

    const museMonitorTimer = setInterval(() => {
      void pollMuseTasks();
    }, 3000);

    mainWindow = createMainWindow(preloadPath);
    attachMainWindowLifecycle(mainWindow);
    backendAdapter.attachMainWindow(mainWindow, {
      onDock: (accountId) => {
        windowManager.dockAccountBack(accountId);
        museTaskTracker.markAccountViewed(accountId);
        broadcastState();
      },
      onForceHibernate: async (accountId) => {
        await windowManager.hibernateAccount(accountId, true);
        museTaskTracker.resetAccount(accountId);
        broadcastState();
      },
    });

    app.on('activate', () => {
      if (mainWindow && !mainWindow.isVisible()) mainWindow.show();
      if (BrowserWindow.getAllWindows().length === 0) {
        mainWindow = createMainWindow(preloadPath);
        attachMainWindowLifecycle(mainWindow);
        backendAdapter.attachMainWindow(mainWindow, {
          onDock: (accountId) => {
            windowManager.dockAccountBack(accountId);
            museTaskTracker.markAccountViewed(accountId);
            broadcastState();
          },
          onForceHibernate: async (accountId) => {
            await windowManager.hibernateAccount(accountId, true);
            museTaskTracker.resetAccount(accountId);
            broadcastState();
          },
        });
        windowManager.reattachMainViews();
      }
    });

    let cleanupStarted = false;
    app.on('before-quit', (event) => {
      isQuitting = true;
      clearInterval(museMonitorTimer);
      authWatcher.disposeAll();
      autoLoginManager.disposeAll();
      projects.dispose();
      activeNotifications.clear();
      if (cleanupStarted) return;
      cleanupStarted = true;
      thumbnailWorker.dispose();
      const validIds = repos.listAccounts().map((a) => a.id);
      if (mihomo.isRunning()) {
        event.preventDefault();
        windowManager.disposeAll();
        pruneOrphanedAccountPartitions(userDataDir, validIds);
        void mihomo.stop().finally(() => {
          db.close();
          app.exit(0);
        });
      } else {
        windowManager.disposeAll();
        pruneOrphanedAccountPartitions(userDataDir, validIds);
        mihomo.cleanupRuntimeFileSync();
        db.close();
      }
    });
  });

  app.on('window-all-closed', () => {
    app.quit();
  });
}
