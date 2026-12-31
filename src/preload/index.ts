import { contextBridge, ipcRenderer } from 'electron';
import { IPC_CHANNELS, type MuseWorkbenchApi } from '../shared/ipc';
import type {
  ActivePageStatus,
  AssetRecord,
  CapturedMediaItem,
  DownloadProgressEvent,
  WorkbenchBootstrapState,
} from '../shared/types';

function subscribe<T>(channel: string, listener: (payload: T) => void): () => void {
  const wrapped = (_evt: Electron.IpcRendererEvent, payload: T): void => {
    listener(payload);
  };
  ipcRenderer.on(channel, wrapped);
  return () => {
    ipcRenderer.removeListener(channel, wrapped);
  };
}

const api: MuseWorkbenchApi = {
  getBootstrapState: () => ipcRenderer.invoke(IPC_CHANNELS.BOOTSTRAP_GET),
  pickProject: () => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_PICK),
  pickProjectResult: () => ipcRenderer.invoke(IPC_CHANNELS.RESULT_PICK),
  projectAction: (action) => ipcRenderer.invoke(IPC_CHANNELS.PROJECT_ACTION, action),
  previewDialogue: (target) => ipcRenderer.invoke(IPC_CHANNELS.DIALOGUE_PREVIEW, target),
  onProjectState: (listener) => subscribe(IPC_CHANNELS.EVENT_PROJECTS, listener),

  listAccounts: () => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_LIST),
  saveAccount: (input) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_SAVE, input),
  batchCreateAccounts: (items, autoAssignFilter) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_BATCH_CREATE, items, autoAssignFilter),
  batchSetAccountDownloadDirs: (updates) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_BATCH_SET_DOWNLOAD_DIR, updates),
  deleteAccount: (accountId, clearSessionData) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_DELETE, accountId, clearSessionData),
  batchDeleteAccounts: (accountIds, clearSessionData) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_DELETE_BATCH, accountIds, clearSessionData),
  openAccount: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_OPEN, accountId),
  popOutAccount: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_POPOUT, accountId),
  dockAccountBack: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_DOCK, accountId),
  hibernateAccount: (accountId, force) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_HIBERNATE, accountId, force),
  hibernateOthers: (activeAccountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_HIBERNATE_OTHERS, activeAccountId),
  clearAccountCache: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_CLEAR_CACHE, accountId),
  resetAccountEnvironment: (options) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_RESET_ENV, options),
  testAccountExitIp: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_TEST_EXIT_IP, accountId),
  testAllAccountsExitIp: () => ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_TEST_EXIT_IP_BATCH),
  autoAssignNodes: (accountIds, keywordFilter) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_AUTO_ASSIGN, accountIds, keywordFilter),
  markAccountTaskViewed: (accountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_MARK_TASK_VIEWED, accountId),
  refreshAccountQuota: (accountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_REFRESH_QUOTA, accountId),
  refreshAllAccountsQuota: (accountIds) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_REFRESH_QUOTA_ALL, accountIds),
  updateGlobalAccountPool: (patch) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_GLOBAL_POOL_UPDATE, patch),
  clearAccountPoolCooldown: (accountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_POOL_CLEAR_COOLDOWN, accountId),
  startOtpAutoLogin: (input) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_OTP_START, input),
  showOtpAutoLoginWindow: (accountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_OTP_SHOW_WINDOW, accountId),
  cancelOtpAutoLogin: (accountId) =>
    ipcRenderer.invoke(IPC_CHANNELS.ACCOUNTS_OTP_CANCEL, accountId),

  listNodes: () => ipcRenderer.invoke(IPC_CHANNELS.NODES_LIST),
  importYamlText: (yamlText, sourceName) =>
    ipcRenderer.invoke(IPC_CHANNELS.NODES_IMPORT_YAML, yamlText, sourceName),
  importYamlFromDialog: () => ipcRenderer.invoke(IPC_CHANNELS.NODES_IMPORT_YAML_DIALOG),
  importSubscription: (url, options) =>
    ipcRenderer.invoke(IPC_CHANNELS.NODES_IMPORT_SUBSCRIPTION, url, options),
  refreshSubscription: (options) =>
    ipcRenderer.invoke(IPC_CHANNELS.NODES_REFRESH_SUBSCRIPTION, options),
  deleteNodeSource: (sourceId) => ipcRenderer.invoke(IPC_CHANNELS.NODES_DELETE_SOURCE, sourceId),
  testNodeDelay: (nodeName) => ipcRenderer.invoke(IPC_CHANNELS.NODES_TEST_DELAY, nodeName),
  testAllNodeDelays: () => ipcRenderer.invoke(IPC_CHANNELS.NODES_TEST_DELAY_ALL),
  restartProxyEngine: () => ipcRenderer.invoke(IPC_CHANNELS.ENGINE_RESTART),
  saveManualProxy: (input) => ipcRenderer.invoke(IPC_CHANNELS.MANUAL_PROXIES_SAVE, input),
  deleteManualProxy: (id) => ipcRenderer.invoke(IPC_CHANNELS.MANUAL_PROXIES_DELETE, id),

  setWorkspaceBounds: (bounds) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET_BOUNDS, bounds),
  setOverlayVisible: (visible) => ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET_OVERLAY_VISIBLE, visible),
  setPopoutOverlayVisible: (accountId, visible) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET_POPOUT_OVERLAY_VISIBLE, accountId, visible),
  navigateAccount: (accountId, action, url) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_NAVIGATE, accountId, action, url),
  setAccountTranslation: (accountId, enabled, targetLang) =>
    ipcRenderer.invoke(IPC_CHANNELS.WORKSPACE_SET_TRANSLATION, accountId, enabled, targetLang),

  createAccountTab: (accountId, initialUrl) =>
    ipcRenderer.invoke(IPC_CHANNELS.TABS_CREATE, accountId, initialUrl),
  switchAccountTab: (accountId, tabId) =>
    ipcRenderer.invoke(IPC_CHANNELS.TABS_SWITCH, accountId, tabId),
  closeAccountTab: (accountId, tabId, force) =>
    ipcRenderer.invoke(IPC_CHANNELS.TABS_CLOSE, accountId, tabId, force),

  listDownloads: () => ipcRenderer.invoke(IPC_CHANNELS.DOWNLOADS_LIST),
  listCapturedMedia: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.MEDIA_CAPTURED_LIST, accountId),
  scanAccountPageMedia: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.MEDIA_SCAN_PAGE, accountId),
  clearCapturedMedia: (accountId) => ipcRenderer.invoke(IPC_CHANNELS.MEDIA_CAPTURED_CLEAR, accountId),
  downloadCapturedMedia: (accountId, items) =>
    ipcRenderer.invoke(IPC_CHANNELS.MEDIA_DOWNLOAD_URLS, accountId, items),

  listAssets: (filter) => ipcRenderer.invoke(IPC_CHANNELS.ASSETS_LIST, filter),
  scanMissingAssets: () => ipcRenderer.invoke(IPC_CHANNELS.ASSETS_SCAN_MISSING),
  renameAsset: (assetId, newFilename) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASSETS_RENAME, assetId, newFilename),
  updateAssetMeta: (assetId, patch) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASSETS_UPDATE_META, assetId, patch),
  deleteAsset: (assetId, moveToTrash) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASSETS_DELETE, assetId, moveToTrash),
  batchDeleteAssets: (assetIds, moveToTrash) =>
    ipcRenderer.invoke(IPC_CHANNELS.ASSETS_DELETE_BATCH, assetIds, moveToTrash),
  revealAssetInFinder: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.ASSETS_REVEAL_IN_FINDER, filePath),
  copyAssetPath: (filePath) => ipcRenderer.invoke(IPC_CHANNELS.ASSETS_COPY_PATH, filePath),
  batchExportAssets: (assetIds, namingMode, removeSourceAfterExport) =>
    ipcRenderer.invoke(
      IPC_CHANNELS.ASSETS_EXPORT_BATCH,
      assetIds,
      namingMode,
      removeSourceAfterExport,
    ),

  getSettings: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_GET),
  updateSettings: (patch) => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_UPDATE, patch),
  pickArchiveDir: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PICK_ARCHIVE_DIR),
  pickMihomoBinary: () => ipcRenderer.invoke(IPC_CHANNELS.SETTINGS_PICK_MIHOMO_BIN),

  exportBackup: (options) => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_EXPORT, options),
  importBackup: (options) => ipcRenderer.invoke(IPC_CHANNELS.BACKUP_IMPORT, options),

  onStateChanged: (listener) => subscribe<WorkbenchBootstrapState>(IPC_CHANNELS.EVENT_STATE_CHANGED, listener),
  onDownloadProgress: (listener) =>
    subscribe<DownloadProgressEvent>(IPC_CHANNELS.EVENT_DOWNLOAD_PROGRESS, listener),
  onAssetAdded: (listener) => subscribe<AssetRecord>(IPC_CHANNELS.EVENT_ASSET_ADDED, listener),
  onPageStatus: (listener) => subscribe<ActivePageStatus>(IPC_CHANNELS.EVENT_PAGE_STATUS, listener),
  onMediaCaptured: (listener) =>
    subscribe<{ accountId: string; items: CapturedMediaItem[] }>(
      IPC_CHANNELS.EVENT_MEDIA_CAPTURED,
      listener,
    ),
  onFocusAccount: (listener) => subscribe<string>(IPC_CHANNELS.EVENT_FOCUS_ACCOUNT, listener),
  onQuotaProgress: (listener) =>
    subscribe<{ completed: number; total: number; accountId: string }>(
      IPC_CHANNELS.EVENT_QUOTA_PROGRESS,
      listener,
    ),
  onOtpProgress: (listener) => subscribe(IPC_CHANNELS.EVENT_OTP_PROGRESS, listener),
};

contextBridge.exposeInMainWorld('museApi', api);
