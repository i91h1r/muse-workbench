import type { DeskAction, DeskState, DialogueProbe, DialogueTarget, ProjectChoice } from './collaboration';
import type {
  MuseAutoLoginEvent,
  MuseAutoLoginResult,
  MuseAutoLoginStartInput,
} from './museBatchImport';
import type {
  GlobalAccountPoolConfig,
  GlobalAccountPoolPatch,
  MuseQuotaSnapshot,
} from './museQuota';
import type {
  AccountRecord,
  AccountUpsertInput,
  ActivePageStatus,
  AppSettings,
  AssetFilter,
  AssetRecord,
  BoundsRect,
  CapturedMediaDownloadInput,
  CapturedMediaItem,
  DownloadProgressEvent,
  ExportNamingMode,
  ManualProxyInput,
  ManualProxyRecord,
  ProxyNodeSummary,
  TranslateTargetLang,
  WorkbenchBootstrapState,
} from './types';

export const IPC_CHANNELS = {
  BOOTSTRAP_GET: 'bootstrap:get',
  PROJECT_PICK: 'projects:pick',
  RESULT_PICK: 'projects:pick-result',
  PROJECT_ACTION: 'projects:action',
  DIALOGUE_PREVIEW: 'projects:preview-dialogue',
  EVENT_PROJECTS: 'event:projects',

  ACCOUNTS_LIST: 'accounts:list',
  ACCOUNTS_SAVE: 'accounts:save',
  ACCOUNTS_BATCH_CREATE: 'accounts:batch-create',
  ACCOUNTS_BATCH_SET_DOWNLOAD_DIR: 'accounts:batch-set-download-dir',
  ACCOUNTS_DELETE: 'accounts:delete',
  ACCOUNTS_DELETE_BATCH: 'accounts:delete-batch',
  ACCOUNTS_OPEN: 'accounts:open',
  ACCOUNTS_POPOUT: 'accounts:popout',
  ACCOUNTS_DOCK: 'accounts:dock',
  ACCOUNTS_HIBERNATE: 'accounts:hibernate',
  ACCOUNTS_HIBERNATE_OTHERS: 'accounts:hibernate-others',
  ACCOUNTS_CLEAR_CACHE: 'accounts:clear-cache',
  ACCOUNTS_RESET_ENV: 'accounts:reset-env',
  ACCOUNTS_TEST_EXIT_IP: 'accounts:test-exit-ip',
  ACCOUNTS_TEST_EXIT_IP_BATCH: 'accounts:test-exit-ip-batch',
  ACCOUNTS_AUTO_ASSIGN: 'accounts:auto-assign',
  ACCOUNTS_MARK_TASK_VIEWED: 'accounts:mark-task-viewed',
  ACCOUNTS_REFRESH_QUOTA: 'accounts:refresh-quota',
  ACCOUNTS_REFRESH_QUOTA_ALL: 'accounts:refresh-quota-all',
  ACCOUNTS_GLOBAL_POOL_UPDATE: 'accounts:global-pool-update',
  ACCOUNTS_POOL_CLEAR_COOLDOWN: 'accounts:pool-clear-cooldown',
  ACCOUNTS_OTP_START: 'accounts:otp-start',
  ACCOUNTS_OTP_SHOW_WINDOW: 'accounts:otp-show-window',
  ACCOUNTS_OTP_CANCEL: 'accounts:otp-cancel',

  NODES_LIST: 'nodes:list',
  NODES_IMPORT_YAML: 'nodes:import-yaml',
  NODES_IMPORT_YAML_DIALOG: 'nodes:import-yaml-dialog',
  NODES_IMPORT_SUBSCRIPTION: 'nodes:import-subscription',
  NODES_REFRESH_SUBSCRIPTION: 'nodes:refresh-subscription',
  NODES_DELETE_SOURCE: 'nodes:delete-source',
  NODES_TEST_DELAY: 'nodes:test-delay',
  NODES_TEST_DELAY_ALL: 'nodes:test-delay-all',
  ENGINE_RESTART: 'engine:restart',
  MANUAL_PROXIES_SAVE: 'manual-proxies:save',
  MANUAL_PROXIES_DELETE: 'manual-proxies:delete',

  WORKSPACE_SET_BOUNDS: 'workspace:set-bounds',
  WORKSPACE_SET_OVERLAY_VISIBLE: 'workspace:set-overlay-visible',
  WORKSPACE_SET_POPOUT_OVERLAY_VISIBLE: 'workspace:set-popout-overlay-visible',
  WORKSPACE_NAVIGATE: 'workspace:navigate',
  WORKSPACE_SET_TRANSLATION: 'workspace:set-translation',

  TABS_CREATE: 'tabs:create',
  TABS_SWITCH: 'tabs:switch',
  TABS_CLOSE: 'tabs:close',

  DOWNLOADS_LIST: 'downloads:list',
  MEDIA_CAPTURED_LIST: 'media:captured-list',
  MEDIA_SCAN_PAGE: 'media:scan-page',
  MEDIA_CAPTURED_CLEAR: 'media:captured-clear',
  MEDIA_DOWNLOAD_URLS: 'media:download-urls',

  ASSETS_LIST: 'assets:list',
  ASSETS_SCAN_MISSING: 'assets:scan-missing',
  ASSETS_RENAME: 'assets:rename',
  ASSETS_UPDATE_META: 'assets:update-meta',
  ASSETS_DELETE: 'assets:delete',
  ASSETS_DELETE_BATCH: 'assets:delete-batch',
  ASSETS_REVEAL_IN_FINDER: 'assets:reveal-in-finder',
  ASSETS_COPY_PATH: 'assets:copy-path',
  ASSETS_EXPORT_BATCH: 'assets:export-batch',

  SETTINGS_GET: 'settings:get',
  SETTINGS_UPDATE: 'settings:update',
  SETTINGS_PICK_ARCHIVE_DIR: 'settings:pick-archive-dir',
  SETTINGS_PICK_MIHOMO_BIN: 'settings:pick-mihomo-bin',

  BACKUP_EXPORT: 'backup:export',
  BACKUP_IMPORT: 'backup:import',

  EVENT_STATE_CHANGED: 'event:state-changed',
  EVENT_DOWNLOAD_PROGRESS: 'event:download-progress',
  EVENT_ASSET_ADDED: 'event:asset-added',
  EVENT_PAGE_STATUS: 'event:page-status',
  EVENT_MEDIA_CAPTURED: 'event:media-captured',
  EVENT_FOCUS_ACCOUNT: 'event:focus-account',
  EVENT_QUOTA_PROGRESS: 'event:quota-progress',
  EVENT_OTP_PROGRESS: 'event:otp-progress',
} as const;

export interface MuseWorkbenchApi {
  getBootstrapState(): Promise<WorkbenchBootstrapState>;
  pickProject(): Promise<ProjectChoice | null>;
  pickProjectResult(): Promise<string | null>;
  projectAction(action: DeskAction): Promise<DeskState>;
  previewDialogue(target: DialogueTarget): Promise<DialogueProbe>;
  onProjectState(listener: (state: DeskState) => void): () => void;

  listAccounts(): Promise<AccountRecord[]>;
  saveAccount(input: AccountUpsertInput): Promise<{ ok: boolean; account?: AccountRecord; error?: string }>;
  batchCreateAccounts(
    items: Array<{ name: string; groupName?: string; notes?: string }>,
    autoAssignFilter?: string,
  ): Promise<{ ok: boolean; created: number; error?: string }>;
  batchSetAccountDownloadDirs(
    updates: Array<{ accountId: string; downloadDir: string | null }>,
  ): Promise<{ ok: boolean; updated: number; error?: string }>;
  deleteAccount(accountId: string, clearSessionData: boolean): Promise<{ ok: boolean }>;
  batchDeleteAccounts(
    accountIds: string[],
    clearSessionData: boolean,
  ): Promise<{ ok: boolean; deleted: number }>;
  openAccount(accountId: string): Promise<{ ok: boolean; error?: string }>;
  popOutAccount(accountId: string): Promise<{ ok: boolean; error?: string }>;
  dockAccountBack(accountId: string): Promise<{ ok: boolean }>;
  hibernateAccount(
    accountId: string,
    force?: boolean,
  ): Promise<{ ok: boolean; blockedByActiveDownloads?: number }>;
  hibernateOthers(activeAccountId: string | null): Promise<{ hibernatedIds: string[]; skippedActiveDownloads: string[] }>;
  clearAccountCache(accountId: string): Promise<{ ok: boolean }>;
  resetAccountEnvironment(options: {
    accountId: string;
    regenerateFingerprint: boolean;
    clearSessionData: boolean;
    force?: boolean;
  }): Promise<{
    ok: boolean;
    account?: AccountRecord;
    blockedByActiveDownloads?: number;
    error?: string;
  }>;
  testAccountExitIp(accountId: string): Promise<{
    ok: boolean;
    ip?: string;
    country?: string;
    timezone?: string;
    latencyMs?: number;
    error?: string;
  }>;
  testAllAccountsExitIp(): Promise<{ completed: number }>;
  autoAssignNodes(accountIds: string[], keywordFilter?: string): Promise<{ ok: boolean; assignedCount: number }>;
  markAccountTaskViewed(accountId: string): Promise<{ ok: boolean }>;
  refreshAccountQuota(accountId: string): Promise<MuseQuotaSnapshot>;
  refreshAllAccountsQuota(accountIds?: string[]): Promise<{
    completed: number;
    snapshots: Record<string, MuseQuotaSnapshot>;
  }>;
  updateGlobalAccountPool(
    patch: GlobalAccountPoolPatch,
  ): Promise<{ ok: boolean; config: GlobalAccountPoolConfig }>;
  clearAccountPoolCooldown(accountId: string): Promise<{ ok: boolean }>;
  startOtpAutoLogin(input: MuseAutoLoginStartInput): Promise<MuseAutoLoginResult>;
  showOtpAutoLoginWindow(accountId: string): Promise<{ ok: boolean }>;
  cancelOtpAutoLogin(idOrRequestId: string): Promise<{ ok: boolean }>;

  listNodes(): Promise<ProxyNodeSummary[]>;
  importYamlText(yamlText: string, sourceName?: string): Promise<{ ok: boolean; nodeCount?: number; error?: string }>;
  importYamlFromDialog(): Promise<{ ok: boolean; cancelled?: boolean; nodeCount?: number; error?: string }>;
  importSubscription(
    url: string,
    options?: { proxyUrl?: string; name?: string; sourceId?: string },
  ): Promise<{ ok: boolean; sourceId?: string; nodeCount?: number; error?: string }>;
  refreshSubscription(options?: {
    sourceId?: string;
    proxyUrl?: string;
  }): Promise<{
    ok: boolean;
    nodeCount?: number;
    refreshedCount?: number;
    failedSources?: string[];
    missingAccountIds?: string[];
    error?: string;
  }>;
  deleteNodeSource(
    sourceId: string,
  ): Promise<{ ok: boolean; cancelled?: boolean; missingAccountIds?: string[]; error?: string }>;
  testNodeDelay(nodeName: string): Promise<{ delayMs: number | null }>;
  testAllNodeDelays(): Promise<Record<string, number | null>>;
  restartProxyEngine(): Promise<{ ok: boolean; error?: string }>;
  saveManualProxy(
    input: { id?: string; name: string } & ManualProxyInput,
  ): Promise<{ ok: boolean; proxy?: ManualProxyRecord; error?: string }>;
  deleteManualProxy(id: string): Promise<{ ok: boolean }>;

  setWorkspaceBounds(bounds: BoundsRect): Promise<void>;
  setOverlayVisible(visible: boolean): Promise<void>;
  setPopoutOverlayVisible(accountId: string, visible: boolean): Promise<void>;
  navigateAccount(
    accountId: string,
    action: 'back' | 'forward' | 'reload' | 'home' | 'fingerprint-check' | 'url',
    url?: string,
  ): Promise<void>;
  setAccountTranslation(
    accountId: string,
    enabled: boolean,
    targetLang?: TranslateTargetLang,
  ): Promise<{ ok: boolean; error?: string }>;

  createAccountTab(
    accountId: string,
    initialUrl?: string,
  ): Promise<{ ok: boolean; tabId?: string; error?: string }>;
  switchAccountTab(accountId: string, tabId: string): Promise<{ ok: boolean }>;
  closeAccountTab(
    accountId: string,
    tabId: string,
    force?: boolean,
  ): Promise<{ ok: boolean; blockedByActiveDownloads?: number }>;

  listDownloads(): Promise<DownloadProgressEvent[]>;
  listCapturedMedia(accountId: string): Promise<CapturedMediaItem[]>;
  scanAccountPageMedia(accountId: string): Promise<CapturedMediaItem[]>;
  clearCapturedMedia(accountId: string): Promise<{ ok: boolean }>;
  downloadCapturedMedia(
    accountId: string,
    items: CapturedMediaDownloadInput[],
  ): Promise<{ ok: boolean; started: number; error?: string }>;

  listAssets(filter?: AssetFilter): Promise<AssetRecord[]>;
  scanMissingAssets(): Promise<{ missingIds: string[] }>;
  renameAsset(assetId: string, newFilename: string): Promise<{ ok: boolean; asset?: AssetRecord; error?: string }>;
  updateAssetMeta(assetId: string, patch: { tags?: string[]; note?: string }): Promise<{ ok: boolean; asset?: AssetRecord }>;
  deleteAsset(assetId: string, moveToTrash: boolean): Promise<{ ok: boolean; error?: string }>;
  batchDeleteAssets(
    assetIds: string[],
    moveToTrash: boolean,
  ): Promise<{ ok: boolean; deleted: number; failed?: number; error?: string }>;
  revealAssetInFinder(filePath: string): Promise<void>;
  copyAssetPath(filePath: string): Promise<void>;
  batchExportAssets(
    assetIds: string[],
    namingMode: ExportNamingMode,
    removeSourceAfterExport?: boolean,
  ): Promise<{
    ok: boolean;
    cancelled?: boolean;
    exported?: number;
    removedSources?: number;
    skippedMissing?: string[];
    destinationDir?: string;
    error?: string;
  }>;

  getSettings(): Promise<AppSettings>;
  updateSettings(patch: Partial<AppSettings>): Promise<AppSettings>;
  pickArchiveDir(): Promise<string | null>;
  pickMihomoBinary(): Promise<string | null>;

  exportBackup(options: { includeSecrets: boolean; passphrase?: string }): Promise<{ ok: boolean; cancelled?: boolean; filePath?: string; error?: string }>;
  importBackup(options: { passphrase?: string }): Promise<{
    ok: boolean;
    cancelled?: boolean;
    importedAccounts?: number;
    importedNodeSource?: boolean;
    importedManualProxies?: number;
    error?: string;
  }>;

  onStateChanged(listener: (state: WorkbenchBootstrapState) => void): () => void;
  onDownloadProgress(listener: (evt: DownloadProgressEvent) => void): () => void;
  onAssetAdded(listener: (asset: AssetRecord) => void): () => void;
  onPageStatus(listener: (status: ActivePageStatus) => void): () => void;
  onMediaCaptured(
    listener: (payload: { accountId: string; items: CapturedMediaItem[] }) => void,
  ): () => void;
  onFocusAccount(listener: (accountId: string) => void): () => void;
  onQuotaProgress(
    listener: (payload: { completed: number; total: number; accountId: string }) => void,
  ): () => void;
  onOtpProgress(listener: (event: MuseAutoLoginEvent) => void): () => void;
}
