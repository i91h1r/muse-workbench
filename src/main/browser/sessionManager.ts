import { app, session as electronSession, type Session } from 'electron';
import type { AccountRecord, ProxyHealthStatus, ResolvedGeoFingerprint } from '../../shared/types';
import type { MihomoManager } from '../proxy/mihomoManager';
import { applySessionHeaderAndPermissionIsolation, releaseSessionHeaderIsolation } from './cdpFingerprint';
import { resolveEffectiveLocaleAndTimezone } from './fingerprintProfile';
import { removeAccountPartitionDir } from './partitionCleanup';

export type EnsureSessionResult =
  | {
      ok: true;
      session: Session;
      partition: string;
      proxyPort: number | null;
      resolvedGeo: ResolvedGeoFingerprint;
    }
  | { ok: false; reason: ProxyHealthStatus; message: string };

export function getAccountPartition(accountId: string): string {
  return `persist:account-${accountId}`;
}

export class AccountSessionManager {
  constructor(
    private readonly mihomo: MihomoManager,
    private readonly onBindDownload: (accountId: string, ses: Session) => void,
  ) {}

  async ensureAccountSession(account: AccountRecord): Promise<EnsureSessionResult> {
    const partition = getAccountPartition(account.id);
    const ses = electronSession.fromPartition(partition);
    const resolvedGeo = resolveEffectiveLocaleAndTimezone(account.fingerprint, {
      country: account.lastExitCountry,
      timezone: account.lastExitTimezone,
      nodeName: account.boundNodeName,
    });
    const baseUa = app.userAgentFallback || '';

    if (account.proxyMode === 'system') {
      await ses.setProxy({ mode: 'system' });
      applySessionHeaderAndPermissionIsolation(
        partition,
        ses,
        resolvedGeo,
        baseUa,
        account.fingerprint.macOsVersion,
      );
      this.onBindDownload(account.id, ses);
      return { ok: true, session: ses, partition, proxyPort: null, resolvedGeo };
    }

    // Fail-Closed gate for node / manual proxy modes
    const slotLookup = this.mihomo.getAccountSlotPort(account.id);
    if (!slotLookup.ok) {
      const reason: ProxyHealthStatus =
        slotLookup.reason === 'engine_down'
          ? 'engine_down'
          : slotLookup.reason === 'node_missing'
            ? 'node_missing'
            : 'error';
      const message =
        slotLookup.reason === 'engine_down'
          ? '代理引擎未运行，已阻断访问以防止真实 IP 泄漏'
          : slotLookup.reason === 'node_missing'
            ? '当前账号绑定的代理节点已失效，请重新分配节点后再打开'
            : '该账号尚未绑定独立代理节点，请先在账号设置中分配节点（或显式切为系统网络）';
      return { ok: false, reason, message };
    }

    await ses.setProxy({
      mode: 'fixed_servers',
      proxyRules: `http://127.0.0.1:${slotLookup.port}`,
      proxyBypassRules: '<local>',
    });
    applySessionHeaderAndPermissionIsolation(
      partition,
      ses,
      resolvedGeo,
      baseUa,
      account.fingerprint.macOsVersion,
    );
    this.onBindDownload(account.id, ses);
    return { ok: true, session: ses, partition, proxyPort: slotLookup.port, resolvedGeo };
  }

  async clearAccountSessionData(accountId: string): Promise<void> {
    const partition = getAccountPartition(accountId);
    const ses = electronSession.fromPartition(partition);
    await ses.closeAllConnections().catch(() => {});
    await ses.clearStorageData();
    await ses.clearCache();
    await ses.clearAuthCache();
    await ses.clearCodeCaches({}).catch(() => {});
    await ses.clearHostResolverCache().catch(() => {});
  }

  async destroyAccountPartition(accountId: string): Promise<void> {
    const partition = getAccountPartition(accountId);
    const ses = electronSession.fromPartition(partition);
    const storagePath = ses.storagePath;
    await this.clearAccountSessionData(accountId);
    releaseSessionHeaderIsolation(partition);
    removeAccountPartitionDir(app.getPath('userData'), accountId, storagePath);
  }
}
