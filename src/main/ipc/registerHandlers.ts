import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, clipboard, dialog, ipcMain, shell } from 'electron';
import { compareAccountNamesNaturally } from '../../shared/accountNaming';
import type { MemberState } from '../../shared/collaboration';
import { IPC_CHANNELS } from '../../shared/ipc';
import { formatShortNodeName } from '../../shared/nodeDisplay';
import { normalizeBase32Secret, type MuseAutoLoginStartInput } from '../../shared/museBatchImport';
import type {
  AccountPoolMemberStatus,
  GlobalAccountPoolPatch,
} from '../../shared/museQuota';
import type {
  AccountRecord,
  AccountUpsertInput,
  AppSettings,
  AssetFilter,
  BoundsRect,
  CapturedMediaDownloadInput,
  ExportNamingMode,
  ManualProxyInput,
  ProxyNodeSummary,
  TranslateTargetLang,
  WorkbenchBootstrapState,
} from '../../shared/types';
import type { MuseAutoLoginManager } from '../browser/museAutoLogin';
import type { MuseTaskTracker } from '../browser/museTaskMonitor';
import type { AccountSessionManager } from '../browser/sessionManager';
import type { WorkspaceWindowManager } from '../browser/windowManager';
import type { AssetMaintenanceService } from '../downloads/assetService';
import type { UnifiedDownloadManager } from '../downloads/downloadManager';
import type { AccountMediaSniffer } from '../downloads/mediaSniffer';
import { normalizeScannedPageMedia } from '../downloads/pageMediaScanner';
import type { MuseAuthWatcher } from '../protocol/museAuthWatcher';
import type { MuseQuotaManager } from '../protocol/museQuotaManager';
import { DOWNLOAD_ACCELERATOR_SLOT_ID, type MihomoManager } from '../proxy/mihomoManager';
import { autoAssignDistinctNodes, findDuplicateNodeBindings } from '../proxy/batchAssign';
import { formatManualProxyNodeName, parseClashYamlProxies } from '../proxy/proxyParser';
import { fetchSubscriptionYaml } from '../proxy/subscriptionFetcher';
import { exportConfigToFile, importConfigFromFile } from '../storage/backupService';
import type { AppRepositories } from '../storage/repositories';

export interface MainHandlerContext {
  repos: AppRepositories;
  mihomo: MihomoManager;
  sessionManager: AccountSessionManager;
  windowManager: WorkspaceWindowManager;
  downloadManager: UnifiedDownloadManager;
  mediaSniffer: AccountMediaSniffer;
  assetService: AssetMaintenanceService;
  museTaskTracker: MuseTaskTracker;
  quotaManager?: MuseQuotaManager;
  authWatcher?: MuseAuthWatcher;
  autoLoginManager?: MuseAutoLoginManager;
  getGlobalPoolMembers?: (accountIds: string[]) => Record<string, AccountPoolMemberStatus>;
  clearPoolCooldown?: (accountId: string, onlyStates?: readonly MemberState[]) => boolean;
  onAccountSessionReset?: (accountId: string) => void;
  getMainWindow: () => BrowserWindow | null;
  getMihomoBinaryPath: () => string;
  getRuntimeDir: () => string;
  stateCache: {
    nodes: ProxyNodeSummary[];
    rawYamlProxies: Record<string, unknown>[];
    manualNodeNames: Map<string, string>;
    engineError: string | null;
    vaultDecryptFailed: boolean;
  };
  reloadEngineFromStorage: () => Promise<{ missingAccountIds: string[] }>;
  broadcastState: () => void;
  onAccountDeleted?: (accountId: string) => void;
}

export function buildBootstrapState(ctx: MainHandlerContext): WorkbenchBootstrapState {
  const runtimeStates = ctx.windowManager.getRuntimeStates();
  const provisionalIds = ctx.autoLoginManager?.getProvisionalAccountIds();
  const accounts = ctx.repos
    .listAccounts()
    .filter((a) => !provisionalIds?.has(a.id))
    .map((a) => ({
      ...a,
      runtimeState: runtimeStates[a.id] ?? 'hibernated',
    }))
    .sort((a, b) => compareAccountNamesNaturally(a.name, b.name));

  const dupesMap = findDuplicateNodeBindings(accounts);
  const duplicateNodes: Record<string, string[]> = {};
  for (const [nodeName, ids] of dupesMap.entries()) {
    duplicateNodes[nodeName] = ids;
  }

  const nodeSources = ctx.repos.listNodeSourcesMeta();
  const accountIds = accounts.map((a) => a.id);

  return {
    accounts,
    nodes: ctx.stateCache.nodes,
    nodeSource: nodeSources[0] ?? null,
    nodeSources,
    manualProxies: ctx.repos.listManualProxies(),
    settings: ctx.repos.getSettings(),
    engineRunning: ctx.mihomo.isRunning(),
    engineError: ctx.stateCache.engineError,
    vaultDecryptFailed: ctx.stateCache.vaultDecryptFailed,
    duplicateNodes,
    activeAccountId: ctx.windowManager.getActiveEmbeddedAccountId(),
    accountTabs: ctx.windowManager.getAccountTabs(),
    downloads: ctx.downloadManager.listDownloads(),
    museTaskStates: ctx.museTaskTracker.snapshotAll(),
    museQuotas: ctx.quotaManager?.getAllSnapshots() ?? {},
    quotaBatchState: ctx.quotaManager?.getBatchState() ?? { running: false, completed: 0, total: 0 },
    globalAccountPool: ctx.repos.getGlobalAccountPool(),
    globalPoolMembers: ctx.getGlobalPoolMembers?.(accountIds) ?? {},
    importedOtpKeys: ctx.repos.listImportedOtpKeys(),
    importedOtpBindings: ctx.repos.getImportedOtpBindings(),
  };
}

export function resolveAccountTargetNodeName(
  account: AccountRecord,
  manualProxies: Array<{ id: string; name: string }>,
  manualNodeNameMap?: ReadonlyMap<string, string>,
): string | null {
  if (account.proxyMode === 'node') {
    return account.boundNodeName;
  }
  if (account.proxyMode === 'manual' && account.manualProxyId) {
    const mapped = manualNodeNameMap?.get(account.manualProxyId);
    if (mapped) return mapped;
    const found = manualProxies.find((m) => m.id === account.manualProxyId);
    return found ? formatManualProxyNodeName(found.name) : null;
  }
  return null;
}

async function confirmReloadIfDownloading(ctx: MainHandlerContext): Promise<boolean> {
  const activeCount = ctx.downloadManager.getActiveDownloadCount();
  if (activeCount <= 0) return true;
  const win = ctx.getMainWindow();
  const res = await dialog.showMessageBox(win ?? undefined!, {
    type: 'warning',
    title: '当前有下载任务正在进行',
    message: `当前共有 ${activeCount} 个素材正在下载`,
    detail: '重载代理配置需要重启内置代理引擎，会中断当前正在下载的任务，确定继续吗？',
    buttons: ['取消操作', '仍要重载引擎'],
    defaultId: 0,
    cancelId: 0,
  });
  return res.response === 1;
}

export function registerIpcHandlers(ctx: MainHandlerContext): void {
  ipcMain.handle(IPC_CHANNELS.BOOTSTRAP_GET, () => buildBootstrapState(ctx));

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_LIST, () => buildBootstrapState(ctx).accounts);

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_SAVE, async (_evt, input: AccountUpsertInput) => {
    try {
      if (!input.name?.trim()) {
        return { ok: false, error: '账号名称不能为空' };
      }
      const isNew = !input.id;
      const prevAccount = input.id ? ctx.repos.getAccount(input.id) : null;
      const saved = ctx.repos.upsertAccount(input);
      if (isNew) {
        ctx.repos.addAccountToGlobalPool(saved.id);
      }
      const proxyChanged =
        Boolean(prevAccount) &&
        (prevAccount!.proxyMode !== saved.proxyMode ||
          prevAccount!.boundNodeName !== saved.boundNodeName ||
          prevAccount!.manualProxyId !== saved.manualProxyId);
      if (proxyChanged) {
        ctx.clearPoolCooldown?.(saved.id, ['blocked', 'offline']);
      }
      const manualProxies = ctx.repos.listManualProxies();
      const targetNode = resolveAccountTargetNodeName(
        saved,
        manualProxies,
        ctx.stateCache.manualNodeNames,
      );

      let engineReloaded = false;
      if (saved.proxyMode === 'system') {
        await ctx.mihomo.releaseAccountSlot(saved.id);
        ctx.repos.updateAccountHealth(saved.id, { healthStatus: 'idle', healthMessage: null });
      } else {
        const res = await ctx.mihomo.assignAccountNode(saved.id, targetNode);
        engineReloaded = Boolean(res.reloaded);
        if (res.ok && targetNode) {
          ctx.repos.updateAccountHealth(saved.id, { healthStatus: 'ok', healthMessage: null });
        } else if (!targetNode) {
          ctx.repos.updateAccountHealth(saved.id, {
            healthStatus: 'idle',
            healthMessage: '尚未绑定节点',
          });
        } else {
          ctx.repos.updateAccountHealth(saved.id, {
            healthStatus: res.reason === 'node_missing' ? 'node_missing' : 'engine_down',
            healthMessage: res.reason === 'node_missing' ? '绑定节点不存在' : '代理引擎未运行',
          });
        }
      }

      if (engineReloaded) {
        await ctx.windowManager.rebindActiveSessions(ctx.repos.listAccounts());
      } else {
        const updatedAcc = ctx.repos.getAccount(saved.id) ?? saved;
        await ctx.windowManager.refreshAccountFingerprint(updatedAcc);
      }
      const latestAcc = ctx.repos.getAccount(saved.id) ?? saved;
      ctx.broadcastState();
      return { ok: true, account: latestAcc };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '保存账号失败' };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_BATCH_SET_DOWNLOAD_DIR,
    async (_evt, updates: Array<{ accountId: string; downloadDir: string | null }>) => {
      try {
        if (!Array.isArray(updates) || updates.length === 0) {
          return { ok: false, updated: 0, error: '请先勾选要修改的账号' };
        }
        const updated = ctx.repos.batchSetAccountDownloadDirs(updates);
        ctx.broadcastState();
        return { ok: true, updated };
      } catch (err) {
        return {
          ok: false,
          updated: 0,
          error: err instanceof Error ? err.message : '批量更新下载目录失败',
        };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_BATCH_CREATE,
    async (
      _evt,
      items: Array<{ name: string; groupName?: string; notes?: string }>,
      autoAssignFilter?: string,
    ) => {
      try {
        const createdIds: string[] = [];
        const colors = ['#f4b8c7', '#f7c99b', '#cfc7fa', '#b2ecc8', '#b9e0fd', '#fbe396'];
        const existingCount = ctx.repos.listAccounts().length;

        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          if (!item?.name?.trim()) continue;
          const acc = ctx.repos.upsertAccount({
            name: item.name.trim(),
            groupName: item.groupName?.trim() || '默认分组',
            notes: item.notes?.trim() || '',
            colorTag: colors[(existingCount + i) % colors.length],
            proxyMode: 'node',
            boundNodeName: null,
          });
          createdIds.push(acc.id);
          ctx.repos.addAccountToGlobalPool(acc.id);
        }

        if (createdIds.length > 0 && ctx.stateCache.nodes.length > 0) {
          const keyword = (autoAssignFilter ?? '').trim().toLowerCase();
          const matchesKeyword = (name: string) =>
            !keyword ||
            name.toLowerCase().includes(keyword) ||
            formatShortNodeName(name).shortName.toLowerCase().includes(keyword);
          const aliveYamlNodes = ctx.stateCache.nodes.filter(
            (n) => n.source === 'yaml' && n.delayMs !== -1 && matchesKeyword(n.name),
          );
          const candidates = (aliveYamlNodes.length > 0 ? aliveYamlNodes : ctx.stateCache.nodes)
            .filter((n) => matchesKeyword(n.name))
            .map((n) => n.name);

          const existingBindings = new Map(
            ctx.repos.listAccounts().map((a) => [a.id, a.boundNodeName]),
          );
          const assigned = autoAssignDistinctNodes(createdIds, candidates, existingBindings);
          let anyReloaded = false;
          for (const [accId, nodeName] of assigned.entries()) {
            const acc = ctx.repos.getAccount(accId);
            if (!acc) continue;
            ctx.repos.upsertAccount({
              id: acc.id,
              name: acc.name,
              groupName: acc.groupName,
              notes: acc.notes,
              colorTag: acc.colorTag,
              proxyMode: 'node',
              boundNodeName: nodeName,
            });
            const assignRes = await ctx.mihomo.assignAccountNode(accId, nodeName);
            if (assignRes.reloaded) anyReloaded = true;
            if (assignRes.ok) {
              ctx.repos.updateAccountHealth(accId, { healthStatus: 'ok', healthMessage: null });
            } else {
              ctx.repos.updateAccountHealth(accId, {
                healthStatus: assignRes.reason === 'node_missing' ? 'node_missing' : 'engine_down',
                healthMessage:
                  assignRes.reason === 'node_missing' ? '绑定节点不存在' : '代理引擎未运行',
              });
            }
          }
          if (anyReloaded) {
            await ctx.windowManager.rebindActiveSessions(ctx.repos.listAccounts());
          }
        }

        ctx.broadcastState();
        return { ok: true, created: createdIds.length };
      } catch (err) {
        return { ok: false, created: 0, error: err instanceof Error ? err.message : '批量建号失败' };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_AUTO_ASSIGN,
    async (_evt, accountIds: string[], keywordFilter?: string) => {
      const keyword = (keywordFilter ?? '').trim().toLowerCase();
      const matchesKeyword = (name: string) =>
        !keyword ||
        name.toLowerCase().includes(keyword) ||
        formatShortNodeName(name).shortName.toLowerCase().includes(keyword);
      const matching = ctx.stateCache.nodes.filter(
        (n) => n.source === 'yaml' && n.delayMs !== -1 && matchesKeyword(n.name),
      );
      const candidates = (matching.length > 0 ? matching : ctx.stateCache.nodes)
        .filter((n) => matchesKeyword(n.name))
        .map((n) => n.name);

      const existingBindings = new Map(ctx.repos.listAccounts().map((a) => [a.id, a.boundNodeName]));
      const assigned = autoAssignDistinctNodes(accountIds, candidates, existingBindings);

      let anyReloaded = false;
      for (const [accId, nodeName] of assigned.entries()) {
        const acc = ctx.repos.getAccount(accId);
        if (!acc) continue;
        const proxyChanged = acc.proxyMode !== 'node' || acc.boundNodeName !== nodeName;
        ctx.repos.upsertAccount({
          id: acc.id,
          name: acc.name,
          groupName: acc.groupName,
          notes: acc.notes,
          colorTag: acc.colorTag,
          proxyMode: 'node',
          boundNodeName: nodeName,
        });
        if (proxyChanged) {
          ctx.clearPoolCooldown?.(accId, ['blocked', 'offline']);
        }
        const assignRes = await ctx.mihomo.assignAccountNode(accId, nodeName);
        if (assignRes.reloaded) anyReloaded = true;
        if (assignRes.ok) {
          ctx.repos.updateAccountHealth(accId, { healthStatus: 'ok', healthMessage: null });
        } else {
          ctx.repos.updateAccountHealth(accId, {
            healthStatus: assignRes.reason === 'node_missing' ? 'node_missing' : 'engine_down',
            healthMessage:
              assignRes.reason === 'node_missing' ? '绑定节点不存在' : '代理引擎未运行',
          });
        }
        const refreshed = ctx.repos.getAccount(accId);
        if (refreshed && !assignRes.reloaded) {
          await ctx.windowManager.refreshAccountFingerprint(refreshed);
        }
      }
      if (anyReloaded) {
        await ctx.windowManager.rebindActiveSessions(ctx.repos.listAccounts());
      }

      ctx.broadcastState();
      return { ok: true, assignedCount: assigned.size };
    },
  );

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_TEST_EXIT_IP_BATCH, async () => {
    const accounts = ctx.repos.listAccounts().filter((a) => a.proxyMode !== 'system');
    let idx = 0;
    let completed = 0;
    const concurrency = 4;

    const worker = async (): Promise<void> => {
      while (idx < accounts.length) {
        const acc = accounts[idx++];
        const probe = await ctx.mihomo.probeSlotExitIp(acc.id);
        const now = new Date().toISOString();
        if (probe.ok) {
          ctx.repos.updateAccountHealth(acc.id, {
            healthStatus: 'ok',
            healthMessage: null,
            lastExitIp: probe.ip,
            lastExitCountry: probe.country ?? null,
            lastExitTimezone: probe.timezone ?? null,
            lastLatencyMs: probe.latencyMs,
            lastCheckedAt: now,
          });
          const refreshed = ctx.repos.getAccount(acc.id);
          if (refreshed) await ctx.windowManager.refreshAccountFingerprint(refreshed);
        } else {
          ctx.repos.updateAccountHealth(acc.id, {
            healthStatus: 'error',
            healthMessage: probe.error,
            lastCheckedAt: now,
          });
        }
        completed += 1;
        ctx.broadcastState();
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, accounts.length) }, () => worker()));
    return { completed };
  });

  const assertMainWindowSender = (evt: Electron.IpcMainInvokeEvent): void => {
    const win = ctx.getMainWindow();
    if (!win || win.isDestroyed() || evt.sender !== win.webContents || evt.senderFrame !== win.webContents.mainFrame) {
      throw new Error('仅允许在主窗口执行该操作');
    }
  };

  const deleteSingleAccount = async (accountId: string, clearSessionData: boolean): Promise<boolean> => {
    const existing = ctx.repos.getAccount(accountId);
    if (!existing) return false;
    await ctx.autoLoginManager?.cancel(accountId);
    ctx.onAccountDeleted?.(accountId);
    ctx.authWatcher?.detach(accountId);
    ctx.quotaManager?.removeAccount(accountId);
    ctx.repos.removeAccountFromGlobalPool(accountId);
    ctx.repos.unbindImportedOtpAccount(accountId);
    await ctx.windowManager.hibernateAccount(accountId, true);
    await ctx.mihomo.releaseAccountSlot(accountId);
    ctx.mediaSniffer.releaseSession(accountId);
    ctx.museTaskTracker.resetAccount(accountId);
    if (clearSessionData) {
      await ctx.sessionManager.destroyAccountPartition(accountId);
    }
    ctx.repos.deleteAccount(accountId);
    return true;
  };

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_DELETE,
    async (_evt, accountId: string, clearSessionData: boolean) => {
      await deleteSingleAccount(accountId, clearSessionData !== false);
      ctx.broadcastState();
      return { ok: true };
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_DELETE_BATCH,
    async (evt, accountIds: unknown, clearSessionData = true) => {
      assertMainWindowSender(evt);
      if (!Array.isArray(accountIds)) {
        throw new TypeError('无效的账号列表');
      }
      const uniqueIds = [
        ...new Set(accountIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)),
      ];
      let deleted = 0;
      const shouldClearSession = clearSessionData !== false;
      for (const id of uniqueIds) {
        if (await deleteSingleAccount(id, shouldClearSession)) {
          deleted += 1;
        }
      }
      if (deleted > 0) {
        ctx.broadcastState();
      }
      return { ok: true, deleted };
    },
  );

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_OPEN, async (_evt, accountId: string) => {
    let account = ctx.repos.getAccount(accountId);
    if (!account) return { ok: false, error: '账号不存在' };

    // Auto-probe exit IP timezone/country once before initial launch when in auto mode
    if (
      account.proxyMode !== 'system' &&
      (account.fingerprint.timezoneMode === 'auto' || account.fingerprint.localeMode === 'auto') &&
      !account.lastExitTimezone &&
      ctx.mihomo.getAccountSlotPort(accountId).ok
    ) {
      const quickProbe = await Promise.race([
        ctx.mihomo.probeSlotExitIp(accountId),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
      ]);
      if (quickProbe && quickProbe.ok) {
        ctx.repos.updateAccountHealth(accountId, {
          healthStatus: 'ok',
          healthMessage: null,
          lastExitIp: quickProbe.ip,
          lastExitCountry: quickProbe.country ?? null,
          lastExitTimezone: quickProbe.timezone ?? null,
          lastLatencyMs: quickProbe.latencyMs,
          lastCheckedAt: new Date().toISOString(),
        });
        account = ctx.repos.getAccount(accountId) ?? account;
      }
    }

    const res = await ctx.windowManager.openOrFocusAccount(account);
    if (res.ok) {
      ctx.museTaskTracker.markAccountViewed(accountId);
      ctx.repos.updateAccountHealth(accountId, {
        lastActiveAt: new Date().toISOString(),
        healthStatus: account.proxyMode === 'system' ? 'idle' : 'ok',
        healthMessage: null,
      });
    } else if (res.error) {
      ctx.repos.updateAccountHealth(accountId, {
        healthStatus: ctx.mihomo.isRunning() ? 'node_missing' : 'engine_down',
        healthMessage: res.error,
      });
    }
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_POPOUT, async (_evt, accountId: string) => {
    const account = ctx.repos.getAccount(accountId);
    if (!account) return { ok: false, error: '账号不存在' };
    const res = await ctx.windowManager.popOutAccount(account);
    if (res.ok) {
      ctx.museTaskTracker.markAccountViewed(accountId);
      ctx.repos.updateAccountHealth(accountId, { lastActiveAt: new Date().toISOString() });
    }
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_DOCK, (_evt, accountId: string) => {
    const ok = ctx.windowManager.dockAccountBack(accountId);
    if (ok) ctx.museTaskTracker.markAccountViewed(accountId);
    ctx.broadcastState();
    return { ok };
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_HIBERNATE, async (_evt, accountId: string, force = false) => {
    const res = await ctx.windowManager.hibernateAccount(accountId, force);
    if (res.ok) ctx.museTaskTracker.resetAccount(accountId);
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_HIBERNATE_OTHERS, async (_evt, activeAccountId: string | null) => {
    const res = await ctx.windowManager.hibernateAllExcept(activeAccountId);
    for (const id of res.hibernatedIds) {
      ctx.museTaskTracker.resetAccount(id);
    }
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_MARK_TASK_VIEWED, (_evt, accountId: string) => {
    if (ctx.museTaskTracker.markAccountViewed(accountId)) {
      ctx.broadcastState();
    }
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_REFRESH_QUOTA, async (evt, accountId: unknown) => {
    assertMainWindowSender(evt);
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('无效的账号 ID');
    }
    if (!ctx.quotaManager) {
      return {
        accountId,
        fetchedAt: Date.now(),
        stale: false,
        success: false,
        subscription: null,
        error: '额度查询服务未就绪',
        errorCode: 'aborted' as const,
      };
    }
    const snap = await ctx.quotaManager.refreshAccount(accountId);
    ctx.broadcastState();
    return snap;
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_REFRESH_QUOTA_ALL, async (evt, accountIds?: unknown) => {
    assertMainWindowSender(evt);
    if (accountIds !== undefined && !Array.isArray(accountIds)) {
      throw new TypeError('无效的账号列表');
    }
    const validIds = Array.isArray(accountIds)
      ? accountIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0)
      : undefined;
    if (!ctx.quotaManager) {
      return { completed: 0, snapshots: {} };
    }
    const result = await ctx.quotaManager.refreshAll(validIds);
    ctx.broadcastState();
    return result;
  });

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_GLOBAL_POOL_UPDATE,
    (evt, patch: unknown) => {
      assertMainWindowSender(evt);
      if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
        throw new TypeError('无效的账号池配置');
      }
      const config = ctx.repos.updateGlobalAccountPool(patch as GlobalAccountPoolPatch);
      ctx.broadcastState();
      return { ok: true, config };
    },
  );

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_POOL_CLEAR_COOLDOWN, (evt, accountId: unknown) => {
    assertMainWindowSender(evt);
    if (typeof accountId !== 'string' || !accountId.trim()) {
      throw new TypeError('无效的账号 ID');
    }
    const ok = ctx.clearPoolCooldown?.(accountId) ?? false;
    ctx.broadcastState();
    return { ok };
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_OTP_START, async (evt, input: unknown) => {
    assertMainWindowSender(evt);
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
      return { ok: false, reason: 'error' as const, errorMessage: '无效的导入参数' };
    }
    const raw = input as Record<string, unknown>;
    if (typeof raw.accountName !== 'string' || typeof raw.email !== 'string') {
      return { ok: false, reason: 'error' as const, errorMessage: '缺少账号名或邮箱' };
    }
    const inboxUrl =
      typeof raw.inboxUrl === 'string' && raw.inboxUrl.trim()
        ? raw.inboxUrl.trim().slice(0, 2048)
        : undefined;
    const password =
      typeof raw.password === 'string' && raw.password.length > 0
        ? raw.password.slice(0, 256)
        : undefined;
    const totpSecret =
      typeof raw.totpSecret === 'string' && raw.totpSecret.trim()
        ? (normalizeBase32Secret(raw.totpSecret.slice(0, 256)) ?? undefined)
        : undefined;
    if (!inboxUrl && !(password && totpSecret)) {
      return {
        ok: false,
        reason: 'missing-inbox' as const,
        errorMessage: '缺少收件箱链接，或密码与 2FA 密钥',
      };
    }
    const importKey =
      typeof raw.importKey === 'string' && /^[0-9a-f]{32}$/i.test(raw.importKey)
        ? raw.importKey.toLowerCase()
        : undefined;
    const sanitized: MuseAutoLoginStartInput = {
      clientRequestId: typeof raw.clientRequestId === 'string' ? raw.clientRequestId.slice(0, 128) : undefined,
      targetAccountId:
        typeof raw.targetAccountId === 'string' && raw.targetAccountId.trim()
          ? raw.targetAccountId.trim().slice(0, 128)
          : undefined,
      regenerateFingerprint: raw.regenerateFingerprint === true,
      accountName: raw.accountName.slice(0, 80),
      groupName: typeof raw.groupName === 'string' ? raw.groupName.slice(0, 60) : undefined,
      email: raw.email.slice(0, 254),
      ...(inboxUrl ? { inboxUrl } : {}),
      ...(password ? { password } : {}),
      ...(totpSecret ? { totpSecret } : {}),
      importKey,
      nodeKeywordFilter: typeof raw.nodeKeywordFilter === 'string' ? raw.nodeKeywordFilter.slice(0, 80) : undefined,
      proxyMode: raw.proxyMode === 'system' ? 'system' : 'node',
      addToGlobalPool: raw.addToGlobalPool !== false,
    };
    if (!ctx.autoLoginManager) {
      return { ok: false, reason: 'error' as const, errorMessage: '批量登录服务未就绪' };
    }
    return ctx.autoLoginManager.start(sanitized);
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_OTP_SHOW_WINDOW, (evt, accountId: unknown) => {
    assertMainWindowSender(evt);
    if (typeof accountId !== 'string' || !accountId.trim()) return { ok: false };
    return { ok: ctx.autoLoginManager?.showWindow(accountId) ?? false };
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_OTP_CANCEL, async (evt, idOrRequestId: unknown) => {
    assertMainWindowSender(evt);
    if (typeof idOrRequestId !== 'string' || !idOrRequestId.trim()) return { ok: false };
    await ctx.autoLoginManager?.cancel(idOrRequestId);
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_CLEAR_CACHE, async (_evt, accountId: string) => {
    ctx.clearPoolCooldown?.(accountId);
    ctx.onAccountSessionReset?.(accountId);
    ctx.quotaManager?.clearAccount(accountId);
    ctx.repos.updateAccountMuseEmail(accountId, null);
    if (ctx.authWatcher) {
      await ctx.authWatcher.runSuppressed(accountId, () =>
        ctx.sessionManager.clearAccountSessionData(accountId),
      );
      ctx.authWatcher.resetBaseline(accountId);
    } else {
      await ctx.sessionManager.clearAccountSessionData(accountId);
    }
    ctx.broadcastState();
    return { ok: true };
  });

  ipcMain.handle(
    IPC_CHANNELS.ACCOUNTS_RESET_ENV,
    async (
      _evt,
      options: {
        accountId: string;
        regenerateFingerprint: boolean;
        clearSessionData: boolean;
        force?: boolean;
      },
    ) => {
      try {
        const existing = ctx.repos.getAccount(options.accountId);
        if (!existing) return { ok: false, error: '账号不存在' };

        if (options.clearSessionData) {
          const hib = await ctx.windowManager.hibernateAccount(existing.id, Boolean(options.force));
          if (!hib.ok && hib.blockedByActiveDownloads) {
            return { ok: false, blockedByActiveDownloads: hib.blockedByActiveDownloads };
          }
          ctx.mediaSniffer.clear(existing.id);
          ctx.museTaskTracker.resetAccount(existing.id);
          ctx.clearPoolCooldown?.(existing.id);
          ctx.onAccountSessionReset?.(existing.id);
          ctx.quotaManager?.clearAccount(existing.id);
          ctx.repos.updateAccountMuseEmail(existing.id, null);
          if (ctx.authWatcher) {
            await ctx.authWatcher.runSuppressed(existing.id, () =>
              ctx.sessionManager.clearAccountSessionData(existing.id),
            );
            ctx.authWatcher.resetBaseline(existing.id);
          } else {
            await ctx.sessionManager.clearAccountSessionData(existing.id);
          }
        }

        let updated = existing;
        if (options.regenerateFingerprint) {
          updated = ctx.repos.upsertAccount({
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
          if (!options.clearSessionData) {
            await ctx.windowManager.refreshAccountFingerprint(updated);
          }
        }

        ctx.broadcastState();
        return { ok: true, account: updated };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '重置账号环境失败' };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ACCOUNTS_TEST_EXIT_IP, async (_evt, accountId: string) => {
    const account = ctx.repos.getAccount(accountId);
    if (!account) return { ok: false, error: '账号不存在' };
    if (account.proxyMode === 'system') {
      return { ok: false, error: '当前账号使用系统网络，不经过独立代理槽位' };
    }
    const probe = await ctx.mihomo.probeSlotExitIp(accountId);
    const now = new Date().toISOString();
    if (probe.ok) {
      ctx.repos.updateAccountHealth(accountId, {
        healthStatus: 'ok',
        healthMessage: null,
        lastExitIp: probe.ip,
        lastExitCountry: probe.country ?? null,
        lastExitTimezone: probe.timezone ?? null,
        lastLatencyMs: probe.latencyMs,
        lastCheckedAt: now,
      });
      const updated = ctx.repos.getAccount(accountId);
      if (updated) {
        await ctx.windowManager.refreshAccountFingerprint(updated);
      }
      ctx.broadcastState();
      return {
        ok: true,
        ip: probe.ip,
        country: probe.country,
        timezone: probe.timezone,
        latencyMs: probe.latencyMs,
      };
    }
    ctx.repos.updateAccountHealth(accountId, {
      healthStatus: 'error',
      healthMessage: probe.error,
      lastCheckedAt: now,
    });
    ctx.broadcastState();
    return { ok: false, error: probe.error };
  });

  ipcMain.handle(IPC_CHANNELS.NODES_LIST, () => ctx.stateCache.nodes);

  ipcMain.handle(IPC_CHANNELS.NODES_IMPORT_YAML, async (_evt, yamlText: string, sourceName?: string) => {
    const parsed = parseClashYamlProxies(yamlText);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (!(await confirmReloadIfDownloading(ctx))) {
      return { ok: false, error: '已取消导入（保留当前正在进行的下载）' };
    }
    ctx.repos.saveNodeSource({
      kind: 'yaml',
      name: sourceName?.trim() || '本地 YAML 配置',
      rawYaml: yamlText,
      subscriptionUrl: null,
      nodeCount: parsed.summaries.length,
    });
    ctx.stateCache.vaultDecryptFailed = false;
    await ctx.reloadEngineFromStorage();
    ctx.broadcastState();
    return { ok: true, nodeCount: parsed.summaries.length };
  });

  ipcMain.handle(IPC_CHANNELS.NODES_IMPORT_YAML_DIALOG, async () => {
    const win = ctx.getMainWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择 Clash / mihomo YAML 配置文件',
      properties: ['openFile'],
      filters: [{ name: 'YAML 配置文件', extensions: ['yaml', 'yml', 'txt'] }],
    });
    if (res.canceled || res.filePaths.length === 0) {
      return { ok: false, cancelled: true };
    }
    const filePath = res.filePaths[0];
    let yamlText: string;
    try {
      yamlText = fs.readFileSync(filePath, 'utf8');
    } catch (err) {
      return {
        ok: false,
        error: `读取 YAML 文件失败：${err instanceof Error ? err.message : '无法读取文件'}`,
      };
    }
    const parsed = parseClashYamlProxies(yamlText);
    if (!parsed.ok) {
      return { ok: false, error: parsed.error };
    }
    if (!(await confirmReloadIfDownloading(ctx))) {
      return { ok: false, cancelled: true };
    }
    ctx.repos.saveNodeSource({
      kind: 'yaml',
      name: path.basename(filePath),
      rawYaml: yamlText,
      subscriptionUrl: null,
      nodeCount: parsed.summaries.length,
    });
    ctx.stateCache.vaultDecryptFailed = false;
    await ctx.reloadEngineFromStorage();
    ctx.broadcastState();
    return { ok: true, nodeCount: parsed.summaries.length };
  });

  ipcMain.handle(
    IPC_CHANNELS.NODES_IMPORT_SUBSCRIPTION,
    async (_evt, url: string, options?: { proxyUrl?: string; name?: string; sourceId?: string }) => {
      try {
        const trimmedUrl = url.trim();
        const proxyUrl = options?.proxyUrl?.trim() || ctx.repos.getSettings().subscriptionFetchProxy || undefined;
        const yamlText = await fetchSubscriptionYaml(trimmedUrl, { proxyUrl });
        const parsed = parseClashYamlProxies(yamlText);
        if (!parsed.ok) {
          return { ok: false, error: parsed.error };
        }
        if (!(await confirmReloadIfDownloading(ctx))) {
          return { ok: false, error: '已取消导入（保留当前正在进行的下载）' };
        }
        if (options?.proxyUrl !== undefined) {
          ctx.repos.updateSettings({ subscriptionFetchProxy: options.proxyUrl.trim() || null });
        }

        const existingSources = ctx.repos.listNodeSourcesMeta();
        const existingByUrl = ctx.repos.findSubscriptionSourceByUrl(trimmedUrl);
        const existingSubCount = existingSources.filter((s) => s.kind === 'subscription').length;
        const defaultName =
          existingByUrl?.meta.name ||
          (existingSubCount === 0 ? 'Clash 订阅 1' : `Clash 订阅 ${existingSubCount + 1}`);

        const saved = ctx.repos.saveNodeSource({
          id: options?.sourceId || existingByUrl?.meta.id,
          kind: 'subscription',
          name: options?.name?.trim() || defaultName,
          rawYaml: yamlText,
          subscriptionUrl: trimmedUrl,
          nodeCount: parsed.summaries.length,
        });
        ctx.stateCache.vaultDecryptFailed = false;
        await ctx.reloadEngineFromStorage();
        ctx.broadcastState();
        return { ok: true, sourceId: saved.id, nodeCount: parsed.summaries.length };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '拉取订阅失败' };
      }
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.NODES_REFRESH_SUBSCRIPTION,
    async (_evt, options?: string | { sourceId?: string; proxyUrl?: string }) => {
      const normalizedOpts =
        typeof options === 'string' ? { proxyUrl: options } : (options ?? {});
      const effectiveProxy =
        normalizedOpts.proxyUrl?.trim() || ctx.repos.getSettings().subscriptionFetchProxy || undefined;

      const targetSources = normalizedOpts.sourceId
        ? (() => {
            const one = ctx.repos.getNodeSourceRaw(normalizedOpts.sourceId!);
            return one && one.meta.kind === 'subscription' ? [one] : [];
          })()
        : ctx.repos.listNodeSourcesRaw().filter((s) => s.meta.kind === 'subscription');

      if (targetSources.length === 0) {
        return { ok: false, error: '当前没有可刷新的订阅链接' };
      }

      if (!(await confirmReloadIfDownloading(ctx))) {
        return { ok: false, error: '已取消刷新（保留当前正在进行的下载）' };
      }

      let refreshedCount = 0;
      let totalNodes = 0;
      const failedSources: string[] = [];

      for (const raw of targetSources) {
        if (!raw.subscriptionUrlResult || !raw.subscriptionUrlResult.ok) {
          failedSources.push(`${raw.meta.name}（钥匙串无法解密订阅地址）`);
          continue;
        }
        try {
          const yamlText = await fetchSubscriptionYaml(raw.subscriptionUrlResult.value, {
            proxyUrl: effectiveProxy,
          });
          const parsed = parseClashYamlProxies(yamlText);
          if (!parsed.ok) {
            failedSources.push(`${raw.meta.name}（${parsed.error}）`);
            continue;
          }
          ctx.repos.saveNodeSource({
            id: raw.meta.id,
            kind: 'subscription',
            name: raw.meta.name,
            rawYaml: yamlText,
            subscriptionUrl: raw.subscriptionUrlResult.value,
            nodeCount: parsed.summaries.length,
          });
          refreshedCount += 1;
          totalNodes += parsed.summaries.length;
        } catch (err) {
          failedSources.push(
            `${raw.meta.name}（${err instanceof Error ? err.message : '拉取失败'}）`,
          );
        }
      }

      if (refreshedCount === 0) {
        return {
          ok: false,
          failedSources,
          error: failedSources[0] || '刷新订阅失败',
        };
      }

      const reloadRes = await ctx.reloadEngineFromStorage();
      ctx.broadcastState();
      return {
        ok: true,
        nodeCount: totalNodes,
        refreshedCount,
        failedSources: failedSources.length > 0 ? failedSources : undefined,
        missingAccountIds: reloadRes.missingAccountIds,
      };
    },
  );

  ipcMain.handle(IPC_CHANNELS.NODES_DELETE_SOURCE, async (_evt, sourceId: string) => {
    const existing = ctx.repos.getNodeSourceRaw(sourceId);
    if (!existing) {
      return { ok: false, error: '未找到要删除的节点源' };
    }
    if (!(await confirmReloadIfDownloading(ctx))) {
      return { ok: false, cancelled: true };
    }
    ctx.repos.deleteNodeSource(sourceId);
    const reloadRes = await ctx.reloadEngineFromStorage();
    ctx.broadcastState();
    return { ok: true, missingAccountIds: reloadRes.missingAccountIds };
  });

  ipcMain.handle(IPC_CHANNELS.NODES_TEST_DELAY, async (_evt, nodeName: string) => {
    const delayMs = await ctx.mihomo.testNodeDelay(nodeName);
    const node = ctx.stateCache.nodes.find((n) => n.name === nodeName);
    if (node) node.delayMs = delayMs ?? -1;
    ctx.broadcastState();
    return { delayMs };
  });

  ipcMain.handle(IPC_CHANNELS.NODES_TEST_DELAY_ALL, async () => {
    const results: Record<string, number | null> = {};
    const names = ctx.stateCache.nodes.map((n) => n.name);
    const concurrency = 6;
    let index = 0;

    const worker = async (): Promise<void> => {
      while (index < names.length) {
        const current = names[index++];
        const delayMs = await ctx.mihomo.testNodeDelay(current);
        results[current] = delayMs;
        const target = ctx.stateCache.nodes.find((n) => n.name === current);
        if (target) target.delayMs = delayMs ?? -1;
      }
    };

    await Promise.all(Array.from({ length: Math.min(concurrency, names.length) }, () => worker()));
    ctx.broadcastState();
    return results;
  });

  ipcMain.handle(IPC_CHANNELS.ENGINE_RESTART, async () => {
    await ctx.reloadEngineFromStorage();
    ctx.broadcastState();
    return {
      ok: ctx.mihomo.isRunning(),
      error: ctx.stateCache.engineError ?? undefined,
    };
  });

  ipcMain.handle(
    IPC_CHANNELS.MANUAL_PROXIES_SAVE,
    async (_evt, input: { id?: string; name: string } & ManualProxyInput) => {
      try {
        if (!(await confirmReloadIfDownloading(ctx))) {
          return { ok: false, error: '已取消保存（保留当前正在进行的下载）' };
        }
        const saved = ctx.repos.upsertManualProxy(input);
        await ctx.reloadEngineFromStorage();
        ctx.broadcastState();
        return { ok: true, proxy: saved };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '保存手动代理失败' };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.MANUAL_PROXIES_DELETE, async (_evt, id: string) => {
    if (!(await confirmReloadIfDownloading(ctx))) {
      return { ok: false };
    }
    ctx.repos.deleteManualProxy(id);
    await ctx.reloadEngineFromStorage();
    ctx.broadcastState();
    return { ok: true };
  });

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_SET_BOUNDS, (_evt, bounds: BoundsRect) => {
    ctx.windowManager.setContentBounds(bounds);
  });

  ipcMain.handle(IPC_CHANNELS.WORKSPACE_SET_OVERLAY_VISIBLE, (_evt, visible: boolean) => {
    ctx.windowManager.setEmbeddedOverlayVisible(visible);
    const mainWin = ctx.getMainWindow();
    if (visible && mainWin && !mainWin.isDestroyed() && mainWin.isFocused()) {
      const activeId = ctx.windowManager.getActiveEmbeddedAccountId();
      if (activeId && ctx.museTaskTracker.markAccountViewed(activeId)) {
        ctx.broadcastState();
      }
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SET_POPOUT_OVERLAY_VISIBLE,
    (_evt, accountId: string, visible: boolean) => {
      ctx.windowManager.setPopoutOverlayVisible(accountId, visible);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_NAVIGATE,
    (
      _evt,
      accountId: string,
      action: 'back' | 'forward' | 'reload' | 'home' | 'fingerprint-check' | 'url',
      url?: string,
    ) => {
      ctx.windowManager.navigate(accountId, action, url);
    },
  );

  ipcMain.handle(
    IPC_CHANNELS.WORKSPACE_SET_TRANSLATION,
    async (_evt, accountId: string, enabled: boolean, targetLang: TranslateTargetLang = 'zh-CN') => {
      return ctx.windowManager.setActiveTabTranslation(accountId, enabled, targetLang);
    },
  );

  ipcMain.handle(IPC_CHANNELS.TABS_CREATE, async (_evt, accountId: string, initialUrl?: string) => {
    const account = ctx.repos.getAccount(accountId);
    if (!account) return { ok: false, error: '账号不存在' };
    const res = await ctx.windowManager.createTab(account, initialUrl);
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.TABS_SWITCH, (_evt, accountId: string, tabId: string) => {
    const ok = ctx.windowManager.switchTab(accountId, tabId);
    ctx.broadcastState();
    return { ok };
  });

  ipcMain.handle(IPC_CHANNELS.TABS_CLOSE, async (_evt, accountId: string, tabId: string, force = false) => {
    const res = await ctx.windowManager.closeTab(accountId, tabId, force);
    ctx.broadcastState();
    return res;
  });

  ipcMain.handle(IPC_CHANNELS.DOWNLOADS_LIST, () => ctx.downloadManager.listDownloads());

  ipcMain.handle(IPC_CHANNELS.MEDIA_CAPTURED_LIST, (_evt, accountId: string) =>
    ctx.mediaSniffer.listCaptured(accountId),
  );

  ipcMain.handle(IPC_CHANNELS.MEDIA_SCAN_PAGE, async (_evt, accountId: string) => {
    const raw = await ctx.windowManager.scanAccountPageMedia(accountId);
    const normalized = normalizeScannedPageMedia(accountId, raw);
    return ctx.mediaSniffer.mergeScannedItems(accountId, normalized);
  });

  ipcMain.handle(IPC_CHANNELS.MEDIA_CAPTURED_CLEAR, (_evt, accountId: string) => {
    ctx.mediaSniffer.clear(accountId);
    return { ok: true };
  });

  ipcMain.handle(
    IPC_CHANNELS.MEDIA_DOWNLOAD_URLS,
    async (_evt, accountId: string, items: CapturedMediaDownloadInput[]) => {
      const account = ctx.repos.getAccount(accountId);
      if (!account) {
        return { ok: false, started: 0, error: '账号不存在' };
      }

      const blobItems = (items ?? []).filter(
        (item) =>
          item &&
          typeof item.url === 'string' &&
          (item.url.startsWith('blob:') || item.url.startsWith('data:')),
      );
      const httpItems = (items ?? []).filter(
        (item) =>
          item &&
          typeof item.url === 'string' &&
          (item.url.startsWith('https://') || item.url.startsWith('http://')),
      );

      if (blobItems.length === 0 && httpItems.length === 0) {
        return { ok: false, started: 0, error: '没有可下载的有效资源链接' };
      }

      // 仅对需要走网络的 http/https 下载执行 Fail-Closed 代理门禁；blob:/data: 仅读写本地内存，零网络请求
      if (httpItems.length > 0 && account.proxyMode !== 'system') {
        if (!ctx.mihomo.isRunning()) {
          return { ok: false, started: 0, error: '代理引擎未运行，已阻断直连下载' };
        }
        const dedicated = ctx.repos.getSettings().downloadProxyNodeName;
        const dedicatedOk =
          Boolean(dedicated) && ctx.mihomo.getAccountSlotPort(DOWNLOAD_ACCELERATOR_SLOT_ID).ok;
        const accountOk = ctx.mihomo.getAccountSlotPort(accountId).ok;
        if (!dedicatedOk && !accountOk) {
          return { ok: false, started: 0, error: '当前账号代理节点未就绪，已阻断直连下载' };
        }
      }

      // 1. 本地内存 blob:/data: 资源直接流式秒存归档
      if (blobItems.length > 0) {
        void (async () => {
          for (const item of blobItems) {
            const meta = await ctx.windowManager.getAccountBlobMeta(accountId, item.url);
            if (!meta.ok) {
              // 若 blob 已失效，通过 saveFromMemoryBlob 记录清晰失败原因
              await ctx.downloadManager.saveFromMemoryBlob({
                accountId,
                sourceUrl: item.url,
                suggestedFilename: item.filename,
                mimeType: item.mimeType,
                totalBytes: item.sizeBytes,
                streamChunks: async () => {
                  throw new Error(meta.error || '页面内存媒体已释放，请回到页面重新加载后扫描');
                },
              });
              continue;
            }
            await ctx.downloadManager.saveFromMemoryBlob({
              accountId,
              sourceUrl: item.url,
              suggestedFilename: item.filename,
              mimeType: meta.mimeType || item.mimeType,
              totalBytes: meta.size || item.sizeBytes,
              streamChunks: (writeChunk) =>
                ctx.windowManager.streamAccountBlob(
                  accountId,
                  item.url,
                  meta.size,
                  meta.tabId,
                  writeChunk,
                ),
            });
          }
        })();
      }

      // 2. http/https 资源走 8 线程并发下载（最多同时 2 个文件）
      if (httpItems.length > 0) {
        const concurrency = Math.min(2, httpItems.length);
        let cursor = 0;
        const runWorker = async (): Promise<void> => {
          while (cursor < httpItems.length) {
            const item = httpItems[cursor++]!;
            await ctx.downloadManager.startAcceleratedUrlDownload({
              accountId,
              url: item.url,
              referer: item.referer,
              suggestedFilename: item.filename,
              knownMimeType: item.mimeType,
              knownTotalBytes: item.sizeBytes,
            });
          }
        };
        void Promise.all(Array.from({ length: concurrency }, () => runWorker()));
      }

      return { ok: true, started: blobItems.length + httpItems.length };
    },
  );

  ipcMain.handle(IPC_CHANNELS.ASSETS_LIST, (_evt, filter?: AssetFilter) => ctx.repos.listAssets(filter));

  ipcMain.handle(IPC_CHANNELS.ASSETS_SCAN_MISSING, async () => {
    const missingIds = await ctx.assetService.scanMissingFiles();
    return { missingIds };
  });

  ipcMain.handle(IPC_CHANNELS.ASSETS_RENAME, async (_evt, assetId: string, newFilename: string) => {
    try {
      const asset = await ctx.assetService.renameAsset(assetId, newFilename);
      return { ok: true, asset };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '重命名失败' };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_UPDATE_META,
    (_evt, assetId: string, patch: { tags?: string[]; note?: string }) => {
      const asset = ctx.repos.updateAsset(assetId, patch);
      return { ok: Boolean(asset), asset: asset ?? undefined };
    },
  );

  ipcMain.handle(IPC_CHANNELS.ASSETS_DELETE, async (_evt, assetId: string, moveToTrash: boolean) => {
    try {
      await ctx.assetService.deleteAsset(assetId, moveToTrash);
      return { ok: true };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '删除素材失败' };
    }
  });

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_DELETE_BATCH,
    async (_evt, assetIds: string[], moveToTrash: boolean) => {
      try {
        const res = await ctx.assetService.batchDeleteAssets(assetIds ?? [], moveToTrash);
        return { ok: true, deleted: res.deleted, failed: res.failed };
      } catch (err) {
        return {
          ok: false,
          deleted: 0,
          error: err instanceof Error ? err.message : '批量删除素材失败',
        };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.ASSETS_REVEAL_IN_FINDER, (_evt, filePath: string) => {
    if (filePath && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
    }
  });

  ipcMain.handle(IPC_CHANNELS.ASSETS_COPY_PATH, (_evt, filePath: string) => {
    if (filePath) clipboard.writeText(filePath);
  });

  ipcMain.handle(
    IPC_CHANNELS.ASSETS_EXPORT_BATCH,
    async (
      _evt,
      assetIds: string[],
      namingMode: ExportNamingMode,
      removeSourceAfterExport = false,
    ) => {
      const win = ctx.getMainWindow();
      const pick = await dialog.showOpenDialog(win ?? undefined!, {
        title: '选择批量导出目标文件夹',
        properties: ['openDirectory', 'createDirectory'],
      });
      if (pick.canceled || pick.filePaths.length === 0) {
        return { ok: false, cancelled: true };
      }
      const destinationDir = pick.filePaths[0];
      try {
        const res = await ctx.assetService.batchExportAssets(
          assetIds,
          destinationDir,
          namingMode,
          Boolean(removeSourceAfterExport),
        );
        return { ok: true, ...res, destinationDir };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '批量导出失败' };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.SETTINGS_GET, () => ctx.repos.getSettings());

  ipcMain.handle(IPC_CHANNELS.SETTINGS_UPDATE, async (_evt, patch: Partial<AppSettings>) => {
    if (patch.customMihomoPath !== undefined && !(await confirmReloadIfDownloading(ctx))) {
      return ctx.repos.getSettings();
    }
    const updated = ctx.repos.updateSettings(patch);
    if (patch.customMihomoPath !== undefined) {
      await ctx.reloadEngineFromStorage();
    } else if (patch.downloadProxyNodeName !== undefined) {
      if (updated.downloadProxyNodeName) {
        const res = await ctx.mihomo.assignAccountNode(
          DOWNLOAD_ACCELERATOR_SLOT_ID,
          updated.downloadProxyNodeName,
        );
        if (res.reloaded) {
          await ctx.windowManager.rebindActiveSessions(ctx.repos.listAccounts());
        }
      } else {
        await ctx.mihomo.releaseAccountSlot(DOWNLOAD_ACCELERATOR_SLOT_ID);
      }
    }
    ctx.broadcastState();
    return updated;
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_PICK_ARCHIVE_DIR, async () => {
    const win = ctx.getMainWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择素材统一归档目录',
      properties: ['openDirectory', 'createDirectory'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle(IPC_CHANNELS.SETTINGS_PICK_MIHOMO_BIN, async () => {
    const win = ctx.getMainWindow();
    const res = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择自定义 mihomo 可执行文件',
      properties: ['openFile'],
    });
    return res.canceled || res.filePaths.length === 0 ? null : res.filePaths[0];
  });

  ipcMain.handle(
    IPC_CHANNELS.BACKUP_EXPORT,
    async (_evt, options: { includeSecrets: boolean; passphrase?: string }) => {
      const win = ctx.getMainWindow();
      const ext = options.includeSecrets ? 'musebackup' : 'json';
      const saveRes = await dialog.showSaveDialog(win ?? undefined!, {
        title: options.includeSecrets ? '导出加密备份 (.musebackup)' : '导出纯配置 JSON（不含密码）',
        defaultPath: `muse-workbench-backup-${new Date().toISOString().slice(0, 10)}.${ext}`,
        filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
      });
      if (saveRes.canceled || !saveRes.filePath) {
        return { ok: false, cancelled: true };
      }
      try {
        await exportConfigToFile(
          { repos: ctx.repos },
          {
            targetPath: saveRes.filePath,
            includeSecrets: options.includeSecrets,
            passphrase: options.passphrase,
          },
        );
        return { ok: true, filePath: saveRes.filePath };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : '导出备份失败' };
      }
    },
  );

  ipcMain.handle(IPC_CHANNELS.BACKUP_IMPORT, async (_evt, options: { passphrase?: string }) => {
    const win = ctx.getMainWindow();
    const openRes = await dialog.showOpenDialog(win ?? undefined!, {
      title: '选择配置备份文件 (.musebackup / .json)',
      properties: ['openFile'],
      filters: [{ name: 'Muse Workbench 备份', extensions: ['musebackup', 'json'] }],
    });
    if (openRes.canceled || openRes.filePaths.length === 0) {
      return { ok: false, cancelled: true };
    }
    try {
      if (!(await confirmReloadIfDownloading(ctx))) {
        return { ok: false, cancelled: true };
      }
      const result = await importConfigFromFile(
        { repos: ctx.repos },
        { sourcePath: openRes.filePaths[0], passphrase: options.passphrase },
      );
      await ctx.reloadEngineFromStorage();
      ctx.broadcastState();
      return { ok: true, ...result };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : '导入备份失败' };
    }
  });
}
