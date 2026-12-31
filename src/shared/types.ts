import type {
  AccountPoolMemberStatus,
  GlobalAccountPoolConfig,
  MuseQuotaSnapshot,
  QuotaBatchRefreshState,
} from './museQuota';

export type AccountRuntimeState = 'hibernated' | 'embedded' | 'popped_out';

export type ProxyBindingMode = 'node' | 'manual' | 'system';

export type ProxyProtocol = 'http' | 'https' | 'socks5';

export type ProxyHealthStatus =
  | 'idle'
  | 'ok'
  | 'node_missing'
  | 'decrypt_failed'
  | 'engine_down'
  | 'error';

export type ArchiveLayoutRule = 'date_account' | 'account_date' | 'flat';

export type ExportNamingMode = 'original' | 'account_prefix';

export type MediaType = 'video' | 'image' | 'audio' | 'other';

export type TranslateTargetLang = 'zh-CN' | 'en' | 'ja' | 'zh-TW';

export type MuseWorkPhase = 'idle' | 'working' | 'completed' | 'paused' | 'error';

export interface AccountMuseTaskState {
  phase: MuseWorkPhase;
  statusText: string | null;
  unreadCompletedCount: number;
  lastCompletedAt: string | null;
  updatedAt: string;
}

export type DownloadStatus = 'downloading' | 'completed' | 'failed' | 'interrupted' | 'cancelled';

export interface ScreenProfile {
  width: number;
  height: number;
  availWidth: number;
  availHeight: number;
  colorDepth: number;
  deviceScaleFactor: number;
}

export interface SyntheticMediaDevice {
  deviceId: string;
  groupId: string;
  kind: 'audioinput' | 'videoinput' | 'audiooutput';
  label: string;
}

export interface AccountFingerprintProfile {
  seed: string;
  timezoneMode: 'auto' | 'manual';
  manualTimezone: string | null;
  localeMode: 'auto' | 'manual';
  manualLocale: string | null;
  hardwareConcurrency: number;
  deviceMemory: number;
  screen: ScreenProfile;
  webglVendor: string;
  webglRenderer: string;
  macOsVersion: string;
  mediaDevices: SyntheticMediaDevice[];
  canvasNoise: boolean;
  webglNoise: boolean;
  audioNoise: boolean;
  clientRectsNoise: boolean;
}

export interface ResolvedGeoFingerprint {
  timezoneId: string;
  locale: string;
  languages: string[];
  acceptLanguage: string;
}

export interface AccountRecord {
  id: string;
  name: string;
  groupName: string;
  notes: string;
  colorTag: string;
  proxyMode: ProxyBindingMode;
  boundNodeName: string | null;
  manualProxyId: string | null;
  downloadDir: string | null;
  museEmail?: string | null;
  lastExitIp: string | null;
  lastExitCountry: string | null;
  lastExitTimezone: string | null;
  lastLatencyMs: number | null;
  lastCheckedAt: string | null;
  healthStatus: ProxyHealthStatus;
  healthMessage: string | null;
  runtimeState: AccountRuntimeState;
  fingerprint: AccountFingerprintProfile;
  sortOrder: number;
  createdAt: string;
  lastActiveAt: string | null;
}

export interface AccountUpsertInput {
  id?: string;
  name: string;
  groupName?: string;
  notes?: string;
  colorTag?: string;
  proxyMode: ProxyBindingMode;
  boundNodeName?: string | null;
  manualProxyId?: string | null;
  downloadDir?: string | null;
  museEmail?: string | null;
  fingerprint?: Partial<AccountFingerprintProfile>;
  regenerateFingerprint?: boolean;
  sortOrder?: number;
}

export interface ProxyNodeSummary {
  name: string;
  type: string;
  server: string;
  port: number;
  source: 'yaml' | 'manual';
  sourceId?: string;
  sourceName?: string;
  manualProxyId?: string;
  delayMs?: number | null;
}

export interface ManualProxyInput {
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username?: string;
  password?: string;
}

export interface ManualProxyRecord {
  id: string;
  name: string;
  protocol: ProxyProtocol;
  host: string;
  port: number;
  username: string | null;
  hasPassword: boolean;
  decryptFailed?: boolean;
  createdAt: string;
}

export interface NodeSourceMeta {
  id: string;
  kind: 'yaml' | 'subscription';
  name: string;
  nodeCount: number;
  updatedAt: string;
  decryptFailed?: boolean;
}

export interface DownloadProgressEvent {
  id: string;
  accountId: string;
  accountName: string;
  filename: string;
  finalPath: string;
  receivedBytes: number;
  totalBytes: number;
  percent: number;
  bytesPerSecond: number;
  status: DownloadStatus;
  accelerated?: boolean;
  instant?: boolean;
  errorMessage?: string;
  startedAt: string;
  completedAt?: string;
}

export interface AssetRecord {
  id: string;
  accountId: string;
  accountNameSnapshot: string;
  groupNameSnapshot: string;
  filename: string;
  filePath: string;
  mimeType: string;
  mediaType: MediaType;
  fileSizeBytes: number;
  sourceUrl: string;
  thumbnailPath: string | null;
  tags: string[];
  note: string;
  missingOnDisk: boolean;
  createdAt: string;
}

export interface AssetFilter {
  accountId?: string;
  groupName?: string;
  mediaType?: MediaType | 'all';
  query?: string;
  dateFrom?: string;
  dateTo?: string;
}

export interface CapturedMediaItem {
  id: string;
  accountId: string;
  url: string;
  filename: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number;
  referer: string;
  capturedAt: string;
  sourceKind?: 'network' | 'blob' | 'dom';
  precisionTier?: 'primary' | 'secondary';
  previewDataUrl?: string | null;
  width?: number;
  height?: number;
  durationSec?: number;
}

export interface CapturedMediaDownloadInput {
  url: string;
  referer?: string;
  filename?: string;
  mimeType?: string;
  sizeBytes?: number;
}

export interface AppSettings {
  archiveRoot: string;
  archiveLayout: ArchiveLayoutRule;
  customMihomoPath: string | null;
  subscriptionFetchProxy: string | null;
  downloadProxyNodeName: string | null;
  bundleId: string;
}

export interface BoundsRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ActivePageStatus {
  accountId: string;
  tabId?: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
}

export interface AccountTabSummary {
  tabId: string;
  url: string;
  title: string;
  isLoading: boolean;
  canGoBack: boolean;
  canGoForward: boolean;
  isBlank: boolean;
  translateEnabled?: boolean;
  translateTargetLang?: TranslateTargetLang;
  isTranslating?: boolean;
}

export interface AccountTabsState {
  tabs: AccountTabSummary[];
  activeTabId: string | null;
}

export interface WorkbenchBootstrapState {
  accounts: AccountRecord[];
  nodes: ProxyNodeSummary[];
  nodeSource: NodeSourceMeta | null;
  nodeSources: NodeSourceMeta[];
  manualProxies: ManualProxyRecord[];
  settings: AppSettings;
  engineRunning: boolean;
  engineError: string | null;
  vaultDecryptFailed: boolean;
  duplicateNodes: Record<string, string[]>;
  activeAccountId: string | null;
  accountTabs: Record<string, AccountTabsState>;
  museTaskStates?: Record<string, AccountMuseTaskState>;
  museQuotas?: Record<string, MuseQuotaSnapshot>;
  quotaBatchState?: QuotaBatchRefreshState;
  globalAccountPool?: GlobalAccountPoolConfig;
  globalPoolMembers?: Record<string, AccountPoolMemberStatus>;
  importedOtpKeys?: string[];
  importedOtpBindings?: Record<string, string>;
  downloads: DownloadProgressEvent[];
}
