import yaml from 'js-yaml';
import type { ManualProxyInput, ProxyNodeSummary, ProxyProtocol } from '../../shared/types';

const RESERVED_PROXY_NAMES = new Set([
  'DIRECT',
  'REJECT',
  'REJECT-DROP',
  'COMPATIBLE',
  'GLOBAL',
  'PASS',
]);

const DISALLOWED_PROXY_TYPES = new Set(['direct', 'reject', 'reject-drop', 'pass']);

function safeDecodeURIComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

export type ParseYamlResult =
  | { ok: true; proxies: Record<string, unknown>[]; summaries: ProxyNodeSummary[] }
  | { ok: false; error: string };

export function parseClashYamlProxies(yamlText: string): ParseYamlResult {
  if (!yamlText || !yamlText.trim()) {
    return { ok: false, error: 'YAML 内容为空' };
  }
  let doc: unknown;
  try {
    doc = yaml.load(yamlText);
  } catch (err) {
    return {
      ok: false,
      error: `YAML 解析失败：${err instanceof Error ? err.message : '语法错误'}`,
    };
  }

  if (!doc || typeof doc !== 'object') {
    return { ok: false, error: 'YAML 顶层结构必须是对象（需包含 proxies 字段）' };
  }

  const rawProxies = (doc as Record<string, unknown>).proxies;
  if (!Array.isArray(rawProxies) || rawProxies.length === 0) {
    return { ok: false, error: '未在 YAML 中找到有效的 proxies 节点列表' };
  }

  const proxies: Record<string, unknown>[] = [];
  const summaries: ProxyNodeSummary[] = [];
  const seenNames = new Set<string>();

  for (const item of rawProxies) {
    if (!item || typeof item !== 'object') continue;
    const obj = item as Record<string, unknown>;
    const name = typeof obj.name === 'string' ? obj.name : '';
    const type = typeof obj.type === 'string' ? obj.type : '';
    const server = typeof obj.server === 'string' ? obj.server : '';
    const port = typeof obj.port === 'number' ? obj.port : Number(obj.port);

    if (!name || !type || !server || !Number.isFinite(port) || port <= 0) continue;
    if (RESERVED_PROXY_NAMES.has(name.trim().toUpperCase())) continue;
    if (DISALLOWED_PROXY_TYPES.has(type.trim().toLowerCase())) continue;
    if (seenNames.has(name)) continue;
    seenNames.add(name);

    proxies.push({ ...obj, port });
    summaries.push({
      name,
      type,
      server,
      port,
      source: 'yaml',
      delayMs: null,
    });
  }

  if (proxies.length === 0) {
    return { ok: false, error: 'proxies 列表中没有包含完整 name/type/server/port 的节点' };
  }

  return { ok: true, proxies, summaries };
}

export function parseManualProxyString(
  input: string,
  defaultProtocol: ProxyProtocol = 'http',
): ManualProxyInput | null {
  const trimmed = input.trim();
  if (!trimmed) return null;

  // Format 1: protocol://[user:pass@]host:port
  const protoMatch = trimmed.match(/^(https?|socks5h?):\/\/(.+)$/i);
  if (protoMatch) {
    const rawProto = protoMatch[1].toLowerCase();
    const protocol: ProxyProtocol =
      rawProto === 'socks5' || rawProto === 'socks5h'
        ? 'socks5'
        : rawProto === 'https'
          ? 'https'
          : 'http';
    const rest = protoMatch[2].replace(/\/+$/, '');
    const lastAt = rest.lastIndexOf('@');
    let hostPort = rest;
    let username: string | undefined;
    let password: string | undefined;

    if (lastAt !== -1) {
      const auth = rest.slice(0, lastAt);
      hostPort = rest.slice(lastAt + 1);
      const colonIdx = auth.indexOf(':');
      if (colonIdx === -1) {
        username = safeDecodeURIComponent(auth);
      } else {
        username = safeDecodeURIComponent(auth.slice(0, colonIdx));
        password = safeDecodeURIComponent(auth.slice(colonIdx + 1));
      }
    }

    const parsedHostPort = splitHostPort(hostPort);
    if (!parsedHostPort) return null;
    return {
      protocol,
      host: parsedHostPort.host,
      port: parsedHostPort.port,
      ...(username !== undefined ? { username } : {}),
      ...(password !== undefined ? { password } : {}),
    };
  }

  // Format 2: host:port:user:pass
  const parts = trimmed.split(':');
  if (parts.length >= 4 && !trimmed.startsWith('[')) {
    const host = parts[0].trim();
    const port = Number(parts[1]);
    const username = parts[2];
    const password = parts.slice(3).join(':');
    if (host && Number.isInteger(port) && port >= 1 && port <= 65535) {
      return {
        protocol: defaultProtocol,
        host,
        port,
        username,
        password,
      };
    }
  }

  // Format 3: host:port
  const hp = splitHostPort(trimmed);
  if (hp) {
    return {
      protocol: defaultProtocol,
      host: hp.host,
      port: hp.port,
    };
  }

  return null;
}

function splitHostPort(hostPort: string): { host: string; port: number } | null {
  const lastColon = hostPort.lastIndexOf(':');
  if (lastColon <= 0) return null;
  const host = hostPort.slice(0, lastColon).trim();
  const port = Number(hostPort.slice(lastColon + 1).trim());
  if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

export function formatManualProxyNodeName(name: string): string {
  return `[手动] ${name.trim()}`;
}

export function manualProxyToMihomoObject(
  _id: string,
  name: string,
  input: ManualProxyInput,
): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: formatManualProxyNodeName(name),
    type: input.protocol === 'socks5' ? 'socks5' : 'http',
    server: input.host,
    port: input.port,
  };
  if (input.protocol === 'https') {
    base.tls = true;
  }
  if (input.protocol === 'socks5') {
    base.udp = true;
  }
  if (input.username) {
    base.username = input.username;
  }
  if (input.password) {
    base.password = input.password;
  }
  return base;
}

export interface ManualProxySourceEntry extends ManualProxyInput {
  id: string;
  name: string;
}

export interface YamlProxySourceGroup {
  sourceId: string;
  sourceName: string;
  proxies: Record<string, unknown>[];
  summaries: ProxyNodeSummary[];
}

export function mergeMultiProxySources(
  sourceGroups: YamlProxySourceGroup[],
  manualEntries: ManualProxySourceEntry[],
): {
  proxies: Record<string, unknown>[];
  summaries: ProxyNodeSummary[];
  manualIdToNodeName: Map<string, string>;
} {
  const proxies: Record<string, unknown>[] = [];
  const summaries: ProxyNodeSummary[] = [];
  const usedNames = new Set<string>();
  const manualIdToNodeName = new Map<string, string>();

  for (const group of sourceGroups) {
    const tag = group.sourceName.trim() || group.sourceId.slice(0, 6);
    for (let i = 0; i < group.proxies.length; i++) {
      const p = group.proxies[i];
      const baseName = typeof p.name === 'string' ? p.name : '';
      if (!baseName || RESERVED_PROXY_NAMES.has(baseName.trim().toUpperCase())) {
        continue;
      }

      // 首个来源保持原始节点名不变（确保既有绑定无损兼容）；跨源重名自动附加来源标签避免覆盖
      let uniqueName = baseName;
      if (usedNames.has(uniqueName)) {
        uniqueName = `${baseName} [${tag}]`;
        let suffix = 2;
        while (usedNames.has(uniqueName) || RESERVED_PROXY_NAMES.has(uniqueName.trim().toUpperCase())) {
          uniqueName = `${baseName} [${tag} ${suffix++}]`;
        }
      }

      usedNames.add(uniqueName);
      proxies.push(uniqueName === baseName ? p : { ...p, name: uniqueName });
      if (group.summaries[i]) {
        summaries.push({
          ...group.summaries[i],
          name: uniqueName,
          sourceId: group.sourceId,
          sourceName: group.sourceName,
        });
      }
    }
  }

  for (const item of manualEntries) {
    const baseName = formatManualProxyNodeName(item.name);
    let uniqueName = baseName;
    let suffix = 2;
    while (usedNames.has(uniqueName) || RESERVED_PROXY_NAMES.has(uniqueName.toUpperCase())) {
      uniqueName = `${baseName} (${suffix++})`;
    }
    usedNames.add(uniqueName);
    manualIdToNodeName.set(item.id, uniqueName);

    const obj = manualProxyToMihomoObject(item.id, item.name, item);
    obj.name = uniqueName;
    proxies.push(obj);
    summaries.push({
      name: uniqueName,
      type: item.protocol,
      server: item.host,
      port: item.port,
      source: 'manual',
      manualProxyId: item.id,
      delayMs: null,
    });
  }

  return { proxies, summaries, manualIdToNodeName };
}

export function mergeProxySources(
  yamlProxies: Record<string, unknown>[],
  yamlSummaries: ProxyNodeSummary[],
  manualEntries: ManualProxySourceEntry[],
): {
  proxies: Record<string, unknown>[];
  summaries: ProxyNodeSummary[];
  manualIdToNodeName: Map<string, string>;
} {
  return mergeMultiProxySources(
    [{ sourceId: 'primary', sourceName: '节点池', proxies: yamlProxies, summaries: yamlSummaries }],
    manualEntries,
  );
}
