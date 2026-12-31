import fs from 'node:fs';
import { parseClashYamlProxies } from '../proxy/proxyParser';
import {
  decryptBackupPayload,
  encryptBackupPayload,
  sanitizeExportJson,
  type BackupManualProxyEntry,
  type BackupPayload,
  type PlainExportPayload,
} from './backupCrypto';
import type { AppRepositories } from './repositories';

export async function exportConfigToFile(
  deps: { repos: AppRepositories },
  options: { targetPath: string; includeSecrets: boolean; passphrase?: string },
): Promise<void> {
  const accounts = deps.repos.listAccounts();
  const manualWithSecrets = deps.repos.listManualProxiesWithSecrets();
  const manualIdToName = new Map(manualWithSecrets.map((m) => [m.record.id, m.record.name]));

  const allNodeSourcesRaw = deps.repos.listNodeSourcesRaw();
  if (options.includeSecrets) {
    const brokenSource = allNodeSourcesRaw.find(
      (s) => !s.yamlResult.ok || (s.subscriptionUrlResult && !s.subscriptionUrlResult.ok),
    );
    if (brokenSource) {
      throw new Error(
        `本地钥匙串无法解密节点源「${brokenSource.meta.name}」凭证，无法导出完整加密备份；请先重新导入节点配置，或改用不含敏感凭证的纯配置导出。`,
      );
    }
    const undecryptableManual = manualWithSecrets.find(
      (m) => m.passwordResult && !m.passwordResult.ok,
    );
    if (undecryptableManual) {
      throw new Error(
        `本地钥匙串无法解密手动代理「${undecryptableManual.record.name}」的密码，无法导出完整加密备份；请重新填写该代理密码后再导出。`,
      );
    }
  }

  const nodeSources = allNodeSourcesRaw
    .filter((s) => s.yamlResult.ok)
    .map((s) => ({
      kind: s.meta.kind,
      name: s.meta.name,
      subscriptionUrl:
        s.subscriptionUrlResult && s.subscriptionUrlResult.ok
          ? s.subscriptionUrlResult.value
          : null,
      rawYaml: s.yamlResult.ok ? s.yamlResult.value : '',
    }));

  const manualProxies: BackupManualProxyEntry[] = manualWithSecrets.map((m) => ({
    name: m.record.name,
    protocol: m.record.protocol,
    host: m.record.host,
    port: m.record.port,
    username: m.record.username,
    password: m.passwordResult && m.passwordResult.ok ? m.passwordResult.value : null,
  }));

  const payload: BackupPayload = {
    exportedAt: new Date().toISOString(),
    accounts: accounts.map((a) => ({
      name: a.name,
      groupName: a.groupName,
      notes: a.notes,
      colorTag: a.colorTag,
      proxyMode: a.proxyMode,
      boundNodeName: a.boundNodeName,
      manualProxyName: a.manualProxyId ? (manualIdToName.get(a.manualProxyId) ?? null) : null,
      downloadDir: a.downloadDir,
      fingerprint: a.fingerprint,
    })),
    nodeSource: nodeSources[0] ?? null,
    nodeSources,
    manualProxies,
  };

  if (options.includeSecrets) {
    const pass = options.passphrase?.trim() ?? '';
    if (!pass) {
      throw new Error('包含敏感凭证的备份必须设置加密口令');
    }
    const encrypted = encryptBackupPayload(payload, pass);
    fs.writeFileSync(options.targetPath, encrypted, { encoding: 'utf8', mode: 0o600 });
    return;
  }

  const plain = sanitizeExportJson(payload);
  fs.writeFileSync(options.targetPath, JSON.stringify(plain, null, 2), 'utf8');
}

export async function importConfigFromFile(
  deps: { repos: AppRepositories },
  options: { sourcePath: string; passphrase?: string },
): Promise<{
  importedAccounts: number;
  importedNodeSource: boolean;
  importedManualProxies: number;
}> {
  const rawText = fs.readFileSync(options.sourcePath, 'utf8');
  let parsedHeader: { format?: string };
  try {
    parsedHeader = JSON.parse(rawText) as { format?: string };
  } catch {
    throw new Error('所选文件不是有效的 JSON 或 .musebackup 备份文件');
  }

  if (parsedHeader.format === 'musebackup') {
    const pass = options.passphrase?.trim() ?? '';
    if (!pass) {
      throw new Error('导入加密备份需要输入备份口令');
    }
    const payload = decryptBackupPayload(rawText, pass);
    return applyBackupPayload(deps.repos, payload);
  }

  if (parsedHeader.format === 'muse-plain-config') {
    const plain = JSON.parse(rawText) as PlainExportPayload;
    const payload: BackupPayload = {
      exportedAt: plain.exportedAt,
      accounts: plain.accounts ?? [],
      nodeSource: null,
      manualProxies: (plain.manualProxies ?? []).map((p) => ({ ...p, password: null })),
    };
    return applyBackupPayload(deps.repos, payload);
  }

  throw new Error('无法识别的备份文件格式');
}

function applyBackupPayload(
  repos: AppRepositories,
  payload: BackupPayload,
): { importedAccounts: number; importedNodeSource: boolean; importedManualProxies: number } {
  const incomingSources =
    payload.nodeSources && payload.nodeSources.length > 0
      ? payload.nodeSources
      : payload.nodeSource
        ? [payload.nodeSource]
        : [];

  // 先完整校验所有节点源的 YAML 合法性，防止损坏备份覆写已有有效配置
  const validatedSources: Array<{
    kind: 'yaml' | 'subscription';
    name: string;
    subscriptionUrl: string | null;
    rawYaml: string;
    nodeCount: number;
  }> = [];

  for (const src of incomingSources) {
    if (!src.rawYaml) continue;
    const parsed = parseClashYamlProxies(src.rawYaml);
    if (!parsed.ok) {
      throw new Error(`备份文件中的节点源「${src.name}」YAML 无效，已中止导入：${parsed.error}`);
    }
    validatedSources.push({
      kind: src.kind,
      name: src.name,
      subscriptionUrl: src.subscriptionUrl,
      rawYaml: src.rawYaml,
      nodeCount: parsed.summaries.length,
    });
  }

  let importedNodeSource = false;
  if (validatedSources.length > 0) {
    const existingYamlByName = new Map(
      repos
        .listNodeSourcesMeta()
        .filter((m) => m.kind === 'yaml')
        .map((m) => [m.name, m.id]),
    );
    for (const src of validatedSources) {
      repos.saveNodeSource({
        id: src.kind === 'yaml' ? existingYamlByName.get(src.name) : undefined,
        kind: src.kind,
        name: src.name,
        rawYaml: src.rawYaml,
        subscriptionUrl: src.subscriptionUrl,
        nodeCount: src.nodeCount,
      });
    }
    importedNodeSource = true;
  }

  const manualNameToId = new Map<string, string>();
  const existingManual = repos.listManualProxies();
  for (const m of existingManual) {
    manualNameToId.set(m.name, m.id);
  }

  let importedManualProxies = 0;
  for (const mp of payload.manualProxies) {
    const saved = repos.upsertManualProxy({
      id: manualNameToId.get(mp.name),
      name: mp.name,
      protocol: mp.protocol,
      host: mp.host,
      port: mp.port,
      username: mp.username ?? undefined,
      password: mp.password ?? undefined,
    });
    manualNameToId.set(saved.name, saved.id);
    importedManualProxies += 1;
  }

  const existingAccountsByName = new Map(repos.listAccounts().map((a) => [a.name, a.id]));
  let importedAccounts = 0;
  for (const acc of payload.accounts) {
    if (!acc.name?.trim()) continue;
    repos.upsertAccount({
      id: existingAccountsByName.get(acc.name),
      name: acc.name,
      groupName: acc.groupName,
      notes: acc.notes,
      colorTag: acc.colorTag,
      proxyMode: acc.proxyMode,
      boundNodeName: acc.boundNodeName,
      manualProxyId: acc.manualProxyName ? (manualNameToId.get(acc.manualProxyName) ?? null) : null,
      downloadDir: acc.downloadDir !== undefined ? acc.downloadDir : undefined,
      fingerprint: acc.fingerprint,
    });
    importedAccounts += 1;
  }

  return { importedAccounts, importedNodeSource, importedManualProxies };
}
