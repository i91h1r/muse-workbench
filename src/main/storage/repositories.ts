import { randomUUID } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { GlobalAccountPoolConfig, GlobalAccountPoolPatch } from '../../shared/museQuota';
import type {
  AccountFingerprintProfile,
  AccountRecord,
  AccountUpsertInput,
  AppSettings,
  AssetFilter,
  AssetRecord,
  ManualProxyInput,
  ManualProxyRecord,
  MediaType,
  NodeSourceMeta,
  ProxyBindingMode,
  ProxyHealthStatus,
  ProxyProtocol,
} from '../../shared/types';
import { generateAccountFingerprint } from '../browser/fingerprintProfile';
import type { DecryptResult, SecretVault } from './vault';

interface AccountRow {
  id: string;
  name: string;
  group_name: string;
  notes: string;
  color_tag: string;
  proxy_mode: string;
  bound_node_name: string | null;
  manual_proxy_id: string | null;
  download_dir: string | null;
  muse_email: string | null;
  last_exit_ip: string | null;
  last_exit_country: string | null;
  last_exit_timezone: string | null;
  last_latency_ms: number | null;
  last_checked_at: string | null;
  health_status: string;
  health_message: string | null;
  fingerprint_json: string | null;
  sort_order: number;
  created_at: string;
  last_active_at: string | null;
}

interface AssetRow {
  id: string;
  account_id: string;
  account_name_snapshot: string;
  group_name_snapshot: string;
  filename: string;
  file_path: string;
  mime_type: string;
  media_type: string;
  file_size_bytes: number;
  source_url: string;
  thumbnail_path: string | null;
  tags_json: string;
  note: string;
  missing_on_disk: number;
  created_at: string;
}

interface NodeSourceRow {
  id: string;
  kind: string;
  name: string;
  encrypted_subscription_url: string | null;
  encrypted_raw_yaml: string;
  node_count: number;
  updated_at: string;
}

interface ManualProxyRow {
  id: string;
  name: string;
  protocol: string;
  host: string;
  port: number;
  username: string | null;
  encrypted_password: string | null;
  created_at: string;
}

export interface DecryptedNodeSource {
  meta: NodeSourceMeta;
  yamlResult: DecryptResult;
  subscriptionUrlResult: DecryptResult | null;
}

export interface InsertAssetInput {
  id?: string;
  accountId: string;
  accountNameSnapshot: string;
  groupNameSnapshot: string;
  filename: string;
  filePath: string;
  mimeType: string;
  mediaType: MediaType;
  fileSizeBytes: number;
  sourceUrl: string;
  thumbnailPath?: string | null;
}

const DEFAULT_ARCHIVE_ROOT = path.join(os.homedir(), 'Documents', 'MuseWorkbenchAssets');
const DEFAULT_BUNDLE_ID = 'com.museworkbench.app';

export class AppRepositories {
  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: SecretVault,
  ) {}

  listAccounts(): AccountRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM accounts ORDER BY sort_order ASC, created_at ASC')
      .all() as unknown as AccountRow[];
    return rows.map((row) => this.mapAccountRow(row));
  }

  getAccount(id: string): AccountRecord | null {
    const row = this.db.prepare('SELECT * FROM accounts WHERE id = ?').get(id) as unknown as AccountRow | undefined;
    return row ? this.mapAccountRow(row) : null;
  }

  upsertAccount(input: AccountUpsertInput): AccountRecord {
    const now = new Date().toISOString();
    const existing = input.id ? this.getAccount(input.id) : null;

    if (existing) {
      let nextFp: AccountFingerprintProfile = input.regenerateFingerprint
        ? generateAccountFingerprint()
        : { ...existing.fingerprint };
      if (input.fingerprint) {
        nextFp = {
          ...nextFp,
          ...input.fingerprint,
          screen: input.fingerprint.screen ? { ...nextFp.screen, ...input.fingerprint.screen } : nextFp.screen,
        };
      }
      const nodeChanged =
        input.proxyMode !== existing.proxyMode ||
        (input.boundNodeName ?? null) !== existing.boundNodeName ||
        (input.manualProxyId ?? null) !== existing.manualProxyId;

      const nextDownloadDir =
        input.downloadDir !== undefined ? input.downloadDir?.trim() || null : existing.downloadDir;
      const nextMuseEmail =
        input.museEmail !== undefined
          ? this.normalizeMuseEmailValue(input.museEmail)
          : existing.museEmail ?? null;

      this.db
        .prepare(
          `UPDATE accounts
           SET name = ?, group_name = ?, notes = ?, color_tag = ?,
               proxy_mode = ?, bound_node_name = ?, manual_proxy_id = ?, download_dir = ?,
               muse_email = ?, fingerprint_json = ?, sort_order = ?,
               last_exit_ip = ?, last_exit_country = ?, last_exit_timezone = ?,
               last_latency_ms = ?, last_checked_at = ?
           WHERE id = ?`,
        )
        .run(
          input.name.trim(),
          input.groupName?.trim() || existing.groupName,
          input.notes ?? existing.notes,
          input.colorTag ?? existing.colorTag,
          input.proxyMode,
          input.boundNodeName ?? null,
          input.manualProxyId ?? null,
          nextDownloadDir,
          nextMuseEmail,
          JSON.stringify(nextFp),
          input.sortOrder ?? existing.sortOrder,
          nodeChanged ? null : existing.lastExitIp,
          nodeChanged ? null : existing.lastExitCountry,
          nodeChanged ? null : existing.lastExitTimezone,
          nodeChanged ? null : existing.lastLatencyMs,
          nodeChanged ? null : existing.lastCheckedAt,
          existing.id,
        );
      return this.getAccount(existing.id)!;
    }

    const id = input.id || randomUUID();
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM accounts').get() as { c: number };
    const sortOrder = input.sortOrder ?? Number(countRow.c);
    const baseFp = generateAccountFingerprint();
    const finalFp: AccountFingerprintProfile = input.fingerprint
      ? {
          ...baseFp,
          ...input.fingerprint,
          screen: input.fingerprint.screen ? { ...baseFp.screen, ...input.fingerprint.screen } : baseFp.screen,
        }
      : baseFp;

    this.db
      .prepare(
        `INSERT INTO accounts (
          id, name, group_name, notes, color_tag, proxy_mode, bound_node_name, manual_proxy_id,
          download_dir, muse_email, health_status, fingerprint_json, sort_order, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', ?, ?, ?)`,
      )
      .run(
        id,
        input.name.trim(),
        input.groupName?.trim() || '默认分组',
        input.notes ?? '',
        input.colorTag ?? '#3b82f6',
        input.proxyMode,
        input.boundNodeName ?? null,
        input.manualProxyId ?? null,
        input.downloadDir?.trim() || null,
        this.normalizeMuseEmailValue(input.museEmail),
        JSON.stringify(finalFp),
        sortOrder,
        now,
      );
    return this.getAccount(id)!;
  }

  updateAccountHealth(
    id: string,
    patch: {
      healthStatus?: ProxyHealthStatus;
      healthMessage?: string | null;
      lastExitIp?: string | null;
      lastExitCountry?: string | null;
      lastExitTimezone?: string | null;
      lastLatencyMs?: number | null;
      lastCheckedAt?: string | null;
      lastActiveAt?: string | null;
    },
  ): void {
    const existing = this.getAccount(id);
    if (!existing) return;
    this.db
      .prepare(
        `UPDATE accounts
         SET health_status = ?, health_message = ?, last_exit_ip = ?, last_exit_country = ?,
             last_exit_timezone = ?, last_latency_ms = ?, last_checked_at = ?, last_active_at = ?
         WHERE id = ?`,
      )
      .run(
        patch.healthStatus ?? existing.healthStatus,
        patch.healthMessage !== undefined ? patch.healthMessage : existing.healthMessage,
        patch.lastExitIp !== undefined ? patch.lastExitIp : existing.lastExitIp,
        patch.lastExitCountry !== undefined ? patch.lastExitCountry : existing.lastExitCountry,
        patch.lastExitTimezone !== undefined ? patch.lastExitTimezone : existing.lastExitTimezone,
        patch.lastLatencyMs !== undefined ? patch.lastLatencyMs : existing.lastLatencyMs,
        patch.lastCheckedAt !== undefined ? patch.lastCheckedAt : existing.lastCheckedAt,
        patch.lastActiveAt !== undefined ? patch.lastActiveAt : existing.lastActiveAt,
        id,
      );
  }

  deleteAccount(id: string): void {
    this.db.prepare('DELETE FROM accounts WHERE id = ?').run(id);
  }

  private normalizeMuseEmailValue(email: string | null | undefined): string | null {
    const trimmed = email?.trim() || '';
    if (!trimmed) return null;
    return trimmed.includes('@') ? trimmed.toLowerCase() : trimmed;
  }

  updateAccountMuseEmail(id: string, email: string | null): void {
    const normalized = this.normalizeMuseEmailValue(email);
    this.db.prepare('UPDATE accounts SET muse_email = ? WHERE id = ?').run(normalized, id);
  }

  batchSetAccountDownloadDirs(
    updates: Array<{ accountId: string; downloadDir: string | null }>,
  ): number {
    if (updates.length === 0) return 0;
    const stmt = this.db.prepare('UPDATE accounts SET download_dir = ? WHERE id = ?');
    let updated = 0;
    this.db.exec('BEGIN');
    try {
      for (const item of updates) {
        if (!item?.accountId) continue;
        const normalized = item.downloadDir?.trim() || null;
        const info = stmt.run(normalized, item.accountId);
        if (Number(info.changes) > 0) updated += 1;
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
    return updated;
  }

  saveNodeSource(input: {
    id?: string;
    kind: 'yaml' | 'subscription';
    name: string;
    rawYaml: string;
    subscriptionUrl?: string | null;
    nodeCount: number;
  }): NodeSourceMeta {
    const normalizedSubUrl = input.subscriptionUrl?.trim() || null;
    let id = input.id?.trim() || '';
    if (!id && input.kind === 'subscription' && normalizedSubUrl) {
      const existingByUrl = this.findSubscriptionSourceByUrl(normalizedSubUrl);
      if (existingByUrl) {
        id = existingByUrl.meta.id;
      }
    }
    if (!id) {
      id = randomUUID();
    }

    const now = new Date().toISOString();
    const encYaml = this.vault.encrypt(input.rawYaml);
    const encSubUrl = normalizedSubUrl ? this.vault.encrypt(normalizedSubUrl) : null;

    this.db
      .prepare(
        `INSERT INTO node_sources (id, kind, name, encrypted_subscription_url, encrypted_raw_yaml, node_count, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           kind = excluded.kind,
           name = excluded.name,
           encrypted_subscription_url = excluded.encrypted_subscription_url,
           encrypted_raw_yaml = excluded.encrypted_raw_yaml,
           node_count = excluded.node_count,
           updated_at = excluded.updated_at`,
      )
      .run(id, input.kind, input.name, encSubUrl, encYaml, input.nodeCount, now);

    return {
      id,
      kind: input.kind,
      name: input.name,
      nodeCount: input.nodeCount,
      updatedAt: now,
      decryptFailed: false,
    };
  }

  private mapNodeSourceRow(row: NodeSourceRow): DecryptedNodeSource {
    const yamlResult = this.vault.decrypt(row.encrypted_raw_yaml);
    const subscriptionUrlResult = row.encrypted_subscription_url
      ? this.vault.decrypt(row.encrypted_subscription_url)
      : null;

    const decryptFailed = !yamlResult.ok || (subscriptionUrlResult !== null && !subscriptionUrlResult.ok);

    return {
      meta: {
        id: row.id,
        kind: row.kind === 'subscription' ? 'subscription' : 'yaml',
        name: row.name,
        nodeCount: row.node_count,
        updatedAt: row.updated_at,
        decryptFailed,
      },
      yamlResult,
      subscriptionUrlResult,
    };
  }

  listNodeSourcesRaw(): DecryptedNodeSource[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM node_sources
         ORDER BY CASE WHEN id = 'primary' THEN 0 ELSE 1 END ASC, rowid ASC`,
      )
      .all() as unknown as NodeSourceRow[];
    return rows.map((row) => this.mapNodeSourceRow(row));
  }

  listNodeSourcesMeta(): NodeSourceMeta[] {
    return this.listNodeSourcesRaw().map((item) => item.meta);
  }

  getNodeSourceRaw(id: string): DecryptedNodeSource | null {
    const row = this.db
      .prepare('SELECT * FROM node_sources WHERE id = ?')
      .get(id) as unknown as NodeSourceRow | undefined;
    return row ? this.mapNodeSourceRow(row) : null;
  }

  findSubscriptionSourceByUrl(url: string): DecryptedNodeSource | null {
    const target = url.trim();
    if (!target) return null;
    for (const src of this.listNodeSourcesRaw()) {
      if (
        src.meta.kind === 'subscription' &&
        src.subscriptionUrlResult?.ok &&
        src.subscriptionUrlResult.value.trim() === target
      ) {
        return src;
      }
    }
    return null;
  }

  deleteNodeSource(id: string): void {
    this.db.prepare('DELETE FROM node_sources WHERE id = ?').run(id);
  }

  getActiveNodeSourceRaw(): DecryptedNodeSource | null {
    return this.listNodeSourcesRaw()[0] ?? null;
  }

  getActiveNodeSourceMeta(): NodeSourceMeta | null {
    const res = this.getActiveNodeSourceRaw();
    return res ? res.meta : null;
  }

  upsertManualProxy(input: { id?: string; name: string } & ManualProxyInput): ManualProxyRecord {
    const now = new Date().toISOString();
    const id = input.id || randomUUID();
    const existing = this.db.prepare('SELECT * FROM manual_proxies WHERE id = ?').get(id) as unknown as
      | ManualProxyRow
      | undefined;

    let encryptedPassword: string | null = existing?.encrypted_password ?? null;
    if (input.password !== undefined) {
      encryptedPassword = input.password ? this.vault.encrypt(input.password) : null;
    }

    this.db
      .prepare(
        `INSERT INTO manual_proxies (id, name, protocol, host, port, username, encrypted_password, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           name = excluded.name,
           protocol = excluded.protocol,
           host = excluded.host,
           port = excluded.port,
           username = excluded.username,
           encrypted_password = excluded.encrypted_password`,
      )
      .run(
        id,
        input.name.trim(),
        input.protocol,
        input.host.trim(),
        input.port,
        input.username?.trim() || null,
        encryptedPassword,
        existing?.created_at ?? now,
      );

    return {
      id,
      name: input.name.trim(),
      protocol: input.protocol,
      host: input.host.trim(),
      port: input.port,
      username: input.username?.trim() || null,
      hasPassword: Boolean(encryptedPassword),
      createdAt: existing?.created_at ?? now,
    };
  }

  listManualProxies(): ManualProxyRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM manual_proxies ORDER BY created_at ASC')
      .all() as unknown as ManualProxyRow[];
    return rows.map((r) => {
      let decryptFailed = false;
      if (r.encrypted_password) {
        const res = this.vault.decrypt(r.encrypted_password);
        if (!res.ok) decryptFailed = true;
      }
      return {
        id: r.id,
        name: r.name,
        protocol: r.protocol as ProxyProtocol,
        host: r.host,
        port: r.port,
        username: r.username,
        hasPassword: Boolean(r.encrypted_password),
        decryptFailed,
        createdAt: r.created_at,
      };
    });
  }

  listManualProxiesWithSecrets(): Array<{
    record: ManualProxyRecord;
    passwordResult: DecryptResult | null;
  }> {
    const rows = this.db
      .prepare('SELECT * FROM manual_proxies ORDER BY created_at ASC')
      .all() as unknown as ManualProxyRow[];
    return rows.map((r) => {
      const passwordResult = r.encrypted_password ? this.vault.decrypt(r.encrypted_password) : null;
      return {
        record: {
          id: r.id,
          name: r.name,
          protocol: r.protocol as ProxyProtocol,
          host: r.host,
          port: r.port,
          username: r.username,
          hasPassword: Boolean(r.encrypted_password),
          decryptFailed: passwordResult !== null && !passwordResult.ok,
          createdAt: r.created_at,
        },
        passwordResult,
      };
    });
  }

  deleteManualProxy(id: string): void {
    this.db.prepare('DELETE FROM manual_proxies WHERE id = ?').run(id);
  }

  insertAsset(input: InsertAssetInput): AssetRecord {
    const id = input.id || randomUUID();
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO assets (
          id, account_id, account_name_snapshot, group_name_snapshot,
          filename, file_path, mime_type, media_type, file_size_bytes,
          source_url, thumbnail_path, tags_json, note, missing_on_disk, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '[]', '', 0, ?)`,
      )
      .run(
        id,
        input.accountId,
        input.accountNameSnapshot,
        input.groupNameSnapshot,
        input.filename,
        input.filePath,
        input.mimeType,
        input.mediaType,
        input.fileSizeBytes,
        input.sourceUrl,
        input.thumbnailPath ?? null,
        now,
      );
    return this.getAsset(id)!;
  }

  getAsset(id: string): AssetRecord | null {
    const row = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(id) as unknown as AssetRow | undefined;
    return row ? this.mapAssetRow(row) : null;
  }

  listAssets(filter?: AssetFilter): AssetRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (filter?.accountId) {
      clauses.push('account_id = ?');
      params.push(filter.accountId);
    }
    if (filter?.groupName) {
      clauses.push('group_name_snapshot = ?');
      params.push(filter.groupName);
    }
    if (filter?.mediaType && filter.mediaType !== 'all') {
      clauses.push('media_type = ?');
      params.push(filter.mediaType);
    }
    if (filter?.dateFrom) {
      clauses.push('created_at >= ?');
      params.push(filter.dateFrom);
    }
    if (filter?.dateTo) {
      clauses.push('created_at <= ?');
      params.push(filter.dateTo);
    }
    if (filter?.query?.trim()) {
      const q = `%${filter.query.trim()}%`;
      clauses.push('(filename LIKE ? OR note LIKE ? OR tags_json LIKE ? OR account_name_snapshot LIKE ?)');
      params.push(q, q, q, q);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(`SELECT * FROM assets ${where} ORDER BY created_at DESC`)
      .all(...params) as unknown as AssetRow[];
    return rows.map((r) => this.mapAssetRow(r));
  }

  updateAsset(
    id: string,
    patch: {
      filename?: string;
      filePath?: string;
      thumbnailPath?: string | null;
      tags?: string[];
      note?: string;
      missingOnDisk?: boolean;
    },
  ): AssetRecord | null {
    const existing = this.getAsset(id);
    if (!existing) return null;
    this.db
      .prepare(
        `UPDATE assets
         SET filename = ?, file_path = ?, thumbnail_path = ?, tags_json = ?, note = ?, missing_on_disk = ?
         WHERE id = ?`,
      )
      .run(
        patch.filename ?? existing.filename,
        patch.filePath ?? existing.filePath,
        patch.thumbnailPath !== undefined ? patch.thumbnailPath : existing.thumbnailPath,
        JSON.stringify(patch.tags ?? existing.tags),
        patch.note ?? existing.note,
        (patch.missingOnDisk ?? existing.missingOnDisk) ? 1 : 0,
        id,
      );
    return this.getAsset(id);
  }

  deleteAssetRecord(id: string): void {
    this.db.prepare('DELETE FROM assets WHERE id = ?').run(id);
  }

  getSettings(): AppSettings {
    const rows = this.db.prepare('SELECT key, value FROM settings').all() as Array<{ key: string; value: string }>;
    const map = new Map(rows.map((r) => [r.key, r.value]));
    const layout = map.get('archiveLayout');
    return {
      archiveRoot: map.get('archiveRoot') || DEFAULT_ARCHIVE_ROOT,
      archiveLayout:
        layout === 'account_date' || layout === 'flat' || layout === 'date_account' ? layout : 'date_account',
      customMihomoPath: map.get('customMihomoPath') || null,
      subscriptionFetchProxy: map.get('subscriptionFetchProxy') || null,
      downloadProxyNodeName: map.get('downloadProxyNodeName') || null,
      bundleId: DEFAULT_BUNDLE_ID,
    };
  }

  updateSettings(patch: Partial<AppSettings>): AppSettings {
    const upsert = this.db.prepare(
      'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const del = this.db.prepare('DELETE FROM settings WHERE key = ?');

    const entries: Array<[keyof AppSettings, string | null | undefined]> = [
      ['archiveRoot', patch.archiveRoot],
      ['archiveLayout', patch.archiveLayout],
      ['customMihomoPath', patch.customMihomoPath],
      ['subscriptionFetchProxy', patch.subscriptionFetchProxy],
      ['downloadProxyNodeName', patch.downloadProxyNodeName],
    ];

    for (const [k, v] of entries) {
      if (v === undefined) continue;
      if (v === null || v === '') {
        del.run(k);
      } else {
        upsert.run(k, v);
      }
    }
    return this.getSettings();
  }

  getGlobalAccountPool(): GlobalAccountPoolConfig {
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'global_account_pool'")
      .get() as { value: string } | undefined;
    if (!row?.value) {
      return { enabledAccountIds: null, defaultParallel: 2 };
    }
    try {
      const parsed = JSON.parse(row.value) as Partial<GlobalAccountPoolConfig>;
      const defaultParallel =
        typeof parsed.defaultParallel === 'number' &&
        Number.isInteger(parsed.defaultParallel) &&
        parsed.defaultParallel >= 1 &&
        parsed.defaultParallel <= 4
          ? parsed.defaultParallel
          : 2;
      const enabledAccountIds =
        parsed.enabledAccountIds === null
          ? null
          : Array.isArray(parsed.enabledAccountIds)
            ? [...new Set(parsed.enabledAccountIds.filter((id): id is string => typeof id === 'string'))]
            : null;
      return { enabledAccountIds, defaultParallel };
    } catch {
      return { enabledAccountIds: null, defaultParallel: 2 };
    }
  }

  updateGlobalAccountPool(patch: GlobalAccountPoolPatch): GlobalAccountPoolConfig {
    const current = this.getGlobalAccountPool();
    const allIds = this.listAccounts().map((a) => a.id);
    const validIds = new Set(allIds);
    let nextEnabled: string[] | null;
    if (patch.enabledAccountIds !== undefined) {
      nextEnabled =
        patch.enabledAccountIds === null
          ? null
          : [...new Set(patch.enabledAccountIds.filter((id) => typeof id === 'string' && validIds.has(id)))];
    } else if (patch.addAccountIds?.length || patch.removeAccountIds?.length) {
      // 原子增删，避免并发开关触发过期闭包覆盖
      const set = new Set<string>(
        current.enabledAccountIds === null ? allIds : current.enabledAccountIds.filter((id) => validIds.has(id)),
      );
      for (const id of patch.addAccountIds ?? []) {
        if (typeof id === 'string' && validIds.has(id)) set.add(id);
      }
      for (const id of patch.removeAccountIds ?? []) {
        set.delete(id);
      }
      nextEnabled = [...set];
    } else {
      nextEnabled = current.enabledAccountIds;
    }
    const nextParallel =
      typeof patch.defaultParallel === 'number' &&
      Number.isInteger(patch.defaultParallel) &&
      patch.defaultParallel >= 1 &&
      patch.defaultParallel <= 4
        ? patch.defaultParallel
        : current.defaultParallel;
    const next: GlobalAccountPoolConfig = {
      enabledAccountIds: nextEnabled,
      defaultParallel: nextParallel,
    };
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('global_account_pool', ?)")
      .run(JSON.stringify(next));
    return next;
  }

  addAccountToGlobalPool(accountId: string): void {
    const current = this.getGlobalAccountPool();
    if (current.enabledAccountIds === null) return;
    if (current.enabledAccountIds.includes(accountId)) return;
    this.updateGlobalAccountPool({
      enabledAccountIds: [...current.enabledAccountIds, accountId],
    });
  }

  removeAccountFromGlobalPool(accountId: string): void {
    const current = this.getGlobalAccountPool();
    if (current.enabledAccountIds === null) return;
    if (!current.enabledAccountIds.includes(accountId)) return;
    this.updateGlobalAccountPool({
      enabledAccountIds: current.enabledAccountIds.filter((id) => id !== accountId),
    });
  }

  getImportedOtpBindings(): Record<string, string> {
    const validIds = new Set(
      (this.db.prepare('SELECT id FROM accounts').all() as Array<{ id: string }>).map((r) => r.id),
    );
    const out: Record<string, string> = {};
    const bindingRow = this.db
      .prepare("SELECT value FROM settings WHERE key = 'muse_otp_import_bindings'")
      .get() as { value: string } | undefined;
    let dirty = false;
    if (bindingRow?.value) {
      try {
        const parsed = JSON.parse(bindingRow.value);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          for (const [k, accId] of Object.entries(parsed as Record<string, unknown>)) {
            if (
              k === '__proto__' ||
              k === 'constructor' ||
              k === 'prototype' ||
              typeof accId !== 'string' ||
              !validIds.has(accId)
            ) {
              dirty = true;
              continue;
            }
            out[k] = accId;
          }
        }
      } catch {
        dirty = true;
      }
    }
    if (dirty) {
      this.db
        .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('muse_otp_import_bindings', ?)")
        .run(JSON.stringify(out));
    }
    return out;
  }

  bindImportedOtpKey(key: string, accountId: string): void {
    const cleanKey = key?.trim().toLowerCase();
    if (!cleanKey || !accountId?.trim()) return;
    const bindings = this.getImportedOtpBindings();
    // 同一槽位换绑新邮箱时，清除该槽位原有的旧邮箱哈希映射
    for (const [existingKey, existingAccId] of Object.entries(bindings)) {
      if (existingAccId === accountId && existingKey !== cleanKey) {
        delete bindings[existingKey];
      }
    }
    bindings[cleanKey] = accountId;
    const entries = Object.entries(bindings).slice(-500);
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('muse_otp_import_bindings', ?)")
      .run(JSON.stringify(Object.fromEntries(entries)));
    this.addImportedOtpKey(cleanKey);
  }

  unbindImportedOtpAccount(accountId: string): void {
    if (!accountId?.trim()) return;
    const bindings = this.getImportedOtpBindings();
    let changed = false;
    const removedKeys: string[] = [];
    for (const [k, accId] of Object.entries(bindings)) {
      if (accId === accountId) {
        delete bindings[k];
        removedKeys.push(k);
        changed = true;
      }
    }
    if (changed) {
      this.db
        .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('muse_otp_import_bindings', ?)")
        .run(JSON.stringify(bindings));
      const legacyKeys = this.listImportedOtpKeys().filter((k) => !removedKeys.includes(k));
      this.db
        .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('muse_otp_import_keys', ?)")
        .run(JSON.stringify(legacyKeys));
    }
  }

  listImportedOtpKeys(): string[] {
    const bindings = this.getImportedOtpBindings();
    const out = new Set<string>(Object.keys(bindings));
    const row = this.db
      .prepare("SELECT value FROM settings WHERE key = 'muse_otp_import_keys'")
      .get() as { value: string } | undefined;
    if (row?.value) {
      try {
        const parsed = JSON.parse(row.value);
        if (Array.isArray(parsed)) {
          for (const k of parsed) {
            if (typeof k === 'string' && k.length > 0) out.add(k);
          }
        }
      } catch {
        // ignore corrupted legacy list
      }
    }
    return [...out];
  }

  addImportedOtpKey(key: string): void {
    if (!key?.trim()) return;
    const existing = this.listImportedOtpKeys();
    if (existing.includes(key)) return;
    const next = [...existing, key].slice(-500);
    this.db
      .prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('muse_otp_import_keys', ?)")
      .run(JSON.stringify(next));
  }

  private mapAccountRow(row: AccountRow): AccountRecord {
    let fingerprint: AccountFingerprintProfile;
    if (row.fingerprint_json) {
      try {
        fingerprint = JSON.parse(row.fingerprint_json) as AccountFingerprintProfile;
      } catch {
        fingerprint = generateAccountFingerprint();
      }
    } else {
      fingerprint = generateAccountFingerprint();
      this.db
        .prepare('UPDATE accounts SET fingerprint_json = ? WHERE id = ?')
        .run(JSON.stringify(fingerprint), row.id);
    }

    return {
      id: row.id,
      name: row.name,
      groupName: row.group_name,
      notes: row.notes,
      colorTag: row.color_tag,
      proxyMode: row.proxy_mode as ProxyBindingMode,
      boundNodeName: row.bound_node_name,
      manualProxyId: row.manual_proxy_id,
      downloadDir: row.download_dir ?? null,
      museEmail: row.muse_email ?? null,
      lastExitIp: row.last_exit_ip,
      lastExitCountry: row.last_exit_country,
      lastExitTimezone: row.last_exit_timezone ?? null,
      lastLatencyMs: row.last_latency_ms,
      lastCheckedAt: row.last_checked_at,
      healthStatus: row.health_status as ProxyHealthStatus,
      healthMessage: row.health_message,
      runtimeState: 'hibernated',
      fingerprint,
      sortOrder: row.sort_order,
      createdAt: row.created_at,
      lastActiveAt: row.last_active_at,
    };
  }

  private mapAssetRow(row: AssetRow): AssetRecord {
    let tags: string[] = [];
    try {
      const parsed = JSON.parse(row.tags_json);
      if (Array.isArray(parsed)) tags = parsed.filter((t): t is string => typeof t === 'string');
    } catch {
      tags = [];
    }
    return {
      id: row.id,
      accountId: row.account_id,
      accountNameSnapshot: row.account_name_snapshot,
      groupNameSnapshot: row.group_name_snapshot,
      filename: row.filename,
      filePath: row.file_path,
      mimeType: row.mime_type,
      mediaType: row.media_type as MediaType,
      fileSizeBytes: row.file_size_bytes,
      sourceUrl: row.source_url,
      thumbnailPath: row.thumbnail_path,
      tags,
      note: row.note,
      missingOnDisk: row.missing_on_disk === 1,
      createdAt: row.created_at,
    };
  }
}
