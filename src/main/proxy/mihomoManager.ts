import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import tls from 'node:tls';
import { generateMihomoRuntimeYaml, type SlotAllocation } from './mihomoConfig';
import { allocateFreeLoopbackPorts, isLoopbackPortFree } from './portAllocator';

export const DOWNLOAD_ACCELERATOR_SLOT_ID = '__download_accelerator__';

export type AccountSlotLookup =
  | { ok: true; port: number; nodeName: string }
  | { ok: false; reason: 'engine_down' | 'node_missing' | 'unbound' };

export type ExitIpProbeResult =
  | { ok: true; ip: string; country?: string; timezone?: string; latencyMs: number }
  | { ok: false; error: string };

const HEADER_SEP_BUF = Buffer.from('\r\n\r\n', 'ascii');
const CRLF_BUF = Buffer.from('\r\n', 'ascii');

export function decodeChunkedBuffer(input: Buffer): Buffer {
  const parts: Buffer[] = [];
  let pos = 0;

  while (pos < input.length) {
    const lineEnd = input.indexOf(CRLF_BUF, pos);
    if (lineEnd === -1) break;
    const sizeHex = input.subarray(pos, lineEnd).toString('ascii').trim().split(';')[0];
    const size = parseInt(sizeHex, 16);
    if (!Number.isFinite(size) || size < 0) break;
    if (size === 0) break;
    const start = lineEnd + 2;
    const end = Math.min(input.length, start + size);
    parts.push(input.subarray(start, end));
    pos = start + size + 2;
  }

  return parts.length > 0 ? Buffer.concat(parts) : input;
}

export function parseRawHttpResponse(raw: Buffer): {
  statusCode: number;
  body: string;
  headers: Record<string, string>;
} {
  if (!raw || raw.length === 0) {
    throw new Error('节点连接被断开（空响应，该节点可能已失效，请换用其他节点）');
  }
  const sepIdx = raw.indexOf(HEADER_SEP_BUF);
  if (sepIdx === -1) {
    throw new Error('节点返回异常数据（建议换用其他可用节点）');
  }

  const headerPart = raw.subarray(0, sepIdx).toString('latin1');
  const rawBody = raw.subarray(sepIdx + 4);
  const lines = headerPart.split('\r\n');
  const statusMatch = (lines[0] || '').match(/^HTTP\/\d\.\d\s+(\d+)/i);
  const statusCode = statusMatch ? Number(statusMatch[1]) : 0;

  const headers: Record<string, string> = {};
  for (let i = 1; i < lines.length; i++) {
    const colon = lines[i].indexOf(':');
    if (colon > 0) {
      const key = lines[i].slice(0, colon).trim().toLowerCase();
      const val = lines[i].slice(colon + 1).trim();
      headers[key] = val;
    }
  }

  const isChunked = (headers['transfer-encoding'] || '').toLowerCase().includes('chunked');
  const bodyBuf = isChunked ? decodeChunkedBuffer(rawBody) : rawBody;
  return { statusCode, body: bodyBuf.toString('utf8'), headers };
}

export async function httpGetThroughLocalProxy(
  localProxyPort: number,
  targetUrl: string,
  timeoutMs = 10000,
  maxRedirects = 5,
  options?: { userAgent?: string },
): Promise<{ statusCode: number; body: string }> {
  let currentUrl = targetUrl;
  for (let hop = 0; hop <= maxRedirects; hop++) {
    const res = await httpGetSingleHopThroughLocalProxy(
      localProxyPort,
      currentUrl,
      timeoutMs,
      options?.userAgent,
    );
    if (
      (res.statusCode === 301 || res.statusCode === 302 || res.statusCode === 307 || res.statusCode === 308) &&
      res.location &&
      hop < maxRedirects
    ) {
      currentUrl = new URL(res.location, currentUrl).toString();
      continue;
    }
    return { statusCode: res.statusCode, body: res.body };
  }
  throw new Error('重定向次数过多');
}

function httpGetSingleHopThroughLocalProxy(
  localProxyPort: number,
  targetUrl: string,
  timeoutMs: number,
  userAgent?: string,
): Promise<{ statusCode: number; body: string; location?: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const isHttps = parsed.protocol === 'https:';
    const targetPort = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const targetPath = `${parsed.pathname}${parsed.search}`;
    const effectiveUa = userAgent || 'curl/8.7.1';

    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeSocket: { destroy(): void } | null = null;
    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        activeSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error('节点连接超时（请先在节点池测速并换用可用节点）')));
    }, timeoutMs);

    if (!isHttps) {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: localProxyPort,
          method: 'GET',
          path: targetUrl,
          headers: {
            Host: parsed.host,
            'User-Agent': effectiveUa,
            Accept: '*/*',
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (chunk: Buffer) => chunks.push(chunk));
          res.on('end', () => {
            const locHeader = res.headers.location;
            const location = Array.isArray(locHeader) ? locHeader[0] : locHeader;
            finish(() =>
              resolve({
                statusCode: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString('utf8'),
                location,
              }),
            );
          });
        },
      );
      activeReq = req;
      req.on('error', (err) => finish(() => reject(err)));
      req.end();
      return;
    }

    const connectReq = http.request({
      host: '127.0.0.1',
      port: localProxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
    });
    activeReq = connectReq;

    connectReq.on('connect', (res, socket) => {
      activeSocket = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`)));
        return;
      }
      if (socket.destroyed || socket.readableEnded) {
        finish(() => reject(new Error('节点连接被断开（空响应，该节点可能已失效，请换用其他节点）')));
        return;
      }

      let tlsEstablished = false;
      const tlsSocket = tls.connect(
        {
          socket,
          servername: parsed.hostname,
          ALPNProtocols: ['http/1.1'],
        },
        () => {
          tlsEstablished = true;
          const reqLines = [
            `GET ${targetPath || '/'} HTTP/1.1`,
            `Host: ${parsed.host}`,
            `User-Agent: ${effectiveUa}`,
            'Accept: application/json, text/plain, */*',
            'Connection: close',
            '',
            '',
          ].join('\r\n');
          tlsSocket.write(reqLines);
        },
      );
      activeSocket = tlsSocket;

      const chunks: Buffer[] = [];
      const handleResponseEnd = (): void => {
        try {
          const rawBuf = Buffer.concat(chunks);
          const parsedResp = parseRawHttpResponse(rawBuf);
          finish(() =>
            resolve({
              statusCode: parsedResp.statusCode,
              body: parsedResp.body,
              location: parsedResp.headers['location'],
            }),
          );
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      };

      // Only fall back to raw socket close if TLS handshake never completed
      socket.once('close', () => {
        if (!tlsEstablished) {
          finish(() =>
            reject(new Error('节点连接被断开（空响应，该节点可能已失效，请换用其他节点）')),
          );
        }
      });

      tlsSocket.on('data', (chunk: Buffer) => chunks.push(chunk));
      tlsSocket.on('end', handleResponseEnd);
      tlsSocket.on('close', handleResponseEnd);
      tlsSocket.on('error', (err) => {
        const msg = err instanceof Error ? err.message : String(err);
        finish(() =>
          reject(
            new Error(
              `节点连接被断开或 TLS 握手失败（该节点可能不可用，请换用绿色可用节点：${msg}）`,
            ),
          ),
        );
      });
    });

    connectReq.on('error', (err) => {
      finish(() => reject(new Error(`本地代理通道连接失败：${err.message}`)));
    });
    connectReq.end();
  });
}

export class MihomoManager {
  private child: ChildProcess | null = null;
  private running = false;
  private stopping = false;
  private binaryPath: string | null = null;
  private runtimeDir: string | null = null;
  private runtimeYamlPath: string | null = null;
  private controllerPort = 0;
  private controllerSecret = '';
  private proxies: Record<string, unknown>[] = [];
  private availableNodeNames = new Set<string>();
  private slots: SlotAllocation[] = [];
  private accountToSlot = new Map<string, SlotAllocation>();
  private stickyAccountPorts = new Map<string, number>();
  private accountDesiredNode = new Map<string, string | null>();
  private exitListeners = new Set<(code: number | null) => void>();

  isRunning(): boolean {
    return this.running && this.child !== null && !this.child.killed;
  }

  getProcessPid(): number | null {
    return this.isRunning() && this.child?.pid ? this.child.pid : null;
  }

  getAvailableNodeNames(): string[] {
    return Array.from(this.availableNodeNames);
  }

  onEngineExit(listener: (code: number | null) => void): () => void {
    this.exitListeners.add(listener);
    return () => {
      this.exitListeners.delete(listener);
    };
  }

  async start(
    binaryPath: string,
    runtimeDir: string,
    proxies: Record<string, unknown>[],
    initialAccountBindings: Map<string, string | null>,
  ): Promise<void> {
    // Remember previous account -> port mappings before stopping old child so reloads never swap ports
    for (const [accId, slot] of this.accountToSlot.entries()) {
      this.stickyAccountPorts.set(accId, slot.port);
    }

    await this.stop();

    if (!fs.existsSync(binaryPath)) {
      throw new Error(`找不到 mihomo 可执行文件：${binaryPath}`);
    }

    fs.mkdirSync(runtimeDir, { recursive: true });
    this.binaryPath = binaryPath;
    this.runtimeDir = runtimeDir;
    this.runtimeYamlPath = path.join(runtimeDir, 'mihomo-runtime.yaml');
    this.proxies = proxies;
    this.availableNodeNames = new Set(
      proxies.map((p) => (typeof p.name === 'string' ? p.name : '')).filter(Boolean),
    );
    this.accountDesiredNode = new Map(initialAccountBindings);

    // Keep sticky ports for surviving accounts so existing sessions never accidentally map onto another account's slot
    const reservedPorts = new Set<number>();
    const assignedPortByAccount = new Map<string, number>();
    for (const accountId of initialAccountBindings.keys()) {
      const prevPort = this.stickyAccountPorts.get(accountId);
      if (prevPort && !reservedPorts.has(prevPort) && (await isLoopbackPortFree(prevPort))) {
        reservedPorts.add(prevPort);
        assignedPortByAccount.set(accountId, prevPort);
      }
    }

    // Never hand out a deleted/previous account's old port to a different account during the same process lifetime
    const excludePorts = new Set<number>([...reservedPorts, ...this.stickyAccountPorts.values()]);
    const slotCount = Math.max(initialAccountBindings.size + 10, 30);
    const portsNeeded = 1 + (slotCount - assignedPortByAccount.size);
    const freshPorts = await allocateFreeLoopbackPorts(portsNeeded, 24100, excludePorts);
    this.controllerPort = freshPorts[0];
    this.controllerSecret = randomBytes(24).toString('hex');

    let freshCursor = 1;
    this.slots = [];
    this.accountToSlot.clear();

    const accountEntries = Array.from(initialAccountBindings.entries());
    for (let i = 0; i < slotCount; i++) {
      const slotId = `slot-${String(i + 1).padStart(2, '0')}`;
      const boundEntry = accountEntries[i];
      const accountId = boundEntry ? boundEntry[0] : null;
      const desiredNode = boundEntry ? boundEntry[1] : null;
      const targetProxyName =
        desiredNode && this.availableNodeNames.has(desiredNode) ? desiredNode : 'REJECT';

      const port =
        (accountId ? assignedPortByAccount.get(accountId) : undefined) ?? freshPorts[freshCursor++]!;

      const slot: SlotAllocation = {
        slotId,
        accountId,
        port,
        groupName: slotId,
        targetProxyName,
      };
      this.slots.push(slot);
      if (accountId) {
        this.accountToSlot.set(accountId, slot);
        this.stickyAccountPorts.set(accountId, port);
      }
    }

    const yamlContent = generateMihomoRuntimeYaml({
      controllerPort: this.controllerPort,
      controllerSecret: this.controllerSecret,
      proxies: this.proxies,
      slots: this.slots,
    });
    fs.writeFileSync(this.runtimeYamlPath, yamlContent, { mode: 0o600 });
    fs.chmodSync(this.runtimeYamlPath, 0o600);

    this.stopping = false;
    const stderrChunks: string[] = [];
    let spawnError: Error | null = null;
    const child = spawn(binaryPath, ['-d', runtimeDir, '-f', this.runtimeYamlPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.child = child;

    // Catch spawn failures (EACCES, ENOEXEC, ENOENT) so they never crash main process
    child.once('error', (err) => {
      spawnError = err;
    });

    // Drain stdout continuously so the 64KB POSIX pipe buffer can never stall mihomo
    child.stdout?.on('data', () => {});
    child.stderr?.on('data', (buf: Buffer) => {
      if (stderrChunks.length < 20) stderrChunks.push(buf.toString('utf8'));
    });

    child.once('exit', (code) => {
      const wasExpected = this.stopping;
      this.running = false;
      this.child = null;
      if (!wasExpected) {
        for (const listener of this.exitListeners) {
          listener(code);
        }
      }
    });

    try {
      await this.waitForControllerReady(child, stderrChunks, () => spawnError);
      this.running = true;

      // Select active target node for every bound slot (unassigned/missing stay REJECT)
      for (const slot of this.slots) {
        if (slot.targetProxyName !== 'REJECT') {
          await this.selectGroupProxy(slot.groupName, slot.targetProxyName);
        }
      }
    } catch (err) {
      await this.stop();
      throw err;
    }
  }

  cleanupRuntimeFileSync(): void {
    if (this.runtimeYamlPath && fs.existsSync(this.runtimeYamlPath)) {
      try {
        fs.rmSync(this.runtimeYamlPath, { force: true });
      } catch {
        // ignore
      }
    }
  }

  async stop(): Promise<void> {
    this.stopping = true;
    const child = this.child;
    this.child = null;
    this.running = false;

    if (child && !child.killed && child.exitCode === null) {
      await new Promise<void>((resolve) => {
        const forceTimer = setTimeout(() => {
          try {
            child.kill('SIGKILL');
          } catch {
            // ignore
          }
          resolve();
        }, 1500);
        child.once('exit', () => {
          clearTimeout(forceTimer);
          resolve();
        });
        child.once('error', () => {
          clearTimeout(forceTimer);
          resolve();
        });
        try {
          child.kill('SIGTERM');
        } catch {
          clearTimeout(forceTimer);
          resolve();
        }
      });
    }

    this.cleanupRuntimeFileSync();
    this.stopping = false;
  }

  getAccountSlotPort(accountId: string): AccountSlotLookup {
    if (!this.isRunning()) {
      return { ok: false, reason: 'engine_down' };
    }
    const desired = this.accountDesiredNode.get(accountId);
    if (!desired) {
      return { ok: false, reason: 'unbound' };
    }
    if (!this.availableNodeNames.has(desired)) {
      return { ok: false, reason: 'node_missing' };
    }
    const slot = this.accountToSlot.get(accountId);
    if (!slot || slot.targetProxyName !== desired) {
      return { ok: false, reason: 'node_missing' };
    }
    return { ok: true, port: slot.port, nodeName: desired };
  }

  async assignAccountNode(
    accountId: string,
    nodeName: string | null,
  ): Promise<{ ok: boolean; reason?: string; reloaded?: boolean }> {
    this.accountDesiredNode.set(accountId, nodeName);

    if (!this.isRunning()) {
      return { ok: false, reason: 'engine_down' };
    }

    let slot = this.accountToSlot.get(accountId);
    if (!slot) {
      const freeSlot = this.slots.find((s) => s.accountId === null);
      if (!freeSlot) {
        // Pre-allocated pool exhausted: reload with larger slot pool
        if (this.binaryPath && this.runtimeDir) {
          await this.start(this.binaryPath, this.runtimeDir, this.proxies, this.accountDesiredNode);
          return { ok: true, reloaded: true };
        }
        return { ok: false, reason: 'engine_down' };
      }
      freeSlot.accountId = accountId;
      this.accountToSlot.set(accountId, freeSlot);
      this.stickyAccountPorts.set(accountId, freeSlot.port);
      slot = freeSlot;
    }

    if (!nodeName) {
      slot.targetProxyName = 'REJECT';
      await this.selectGroupProxy(slot.groupName, 'REJECT');
      return { ok: true, reloaded: false };
    }

    if (!this.availableNodeNames.has(nodeName)) {
      slot.targetProxyName = 'REJECT';
      await this.selectGroupProxy(slot.groupName, 'REJECT');
      return { ok: false, reason: 'node_missing', reloaded: false };
    }

    await this.selectGroupProxy(slot.groupName, nodeName);
    slot.targetProxyName = nodeName;
    return { ok: true, reloaded: false };
  }

  async releaseAccountSlot(accountId: string): Promise<void> {
    this.accountDesiredNode.delete(accountId);
    const slot = this.accountToSlot.get(accountId);
    if (!slot) return;
    slot.accountId = null;
    slot.targetProxyName = 'REJECT';
    this.accountToSlot.delete(accountId);
    if (this.isRunning()) {
      await this.selectGroupProxy(slot.groupName, 'REJECT').catch(() => {});
    }
  }

  async reloadProxies(
    proxies: Record<string, unknown>[],
    bindings: Map<string, string | null>,
  ): Promise<{ missingAccountIds: string[] }> {
    const newNames = new Set(
      proxies.map((p) => (typeof p.name === 'string' ? p.name : '')).filter(Boolean),
    );
    const missingAccountIds: string[] = [];
    for (const [accId, nodeName] of bindings.entries()) {
      if (nodeName && !newNames.has(nodeName)) {
        missingAccountIds.push(accId);
      }
    }

    if (this.binaryPath && this.runtimeDir) {
      await this.start(this.binaryPath, this.runtimeDir, proxies, bindings);
    } else {
      this.proxies = proxies;
      this.availableNodeNames = newNames;
      this.accountDesiredNode = new Map(bindings);
    }

    return { missingAccountIds };
  }

  async testNodeDelay(
    nodeName: string,
    testUrl = 'https://www.gstatic.com/generate_204',
    timeoutMs = 5000,
  ): Promise<number | null> {
    if (!this.isRunning() || !this.availableNodeNames.has(nodeName)) return null;
    try {
      const encodedName = encodeURIComponent(nodeName);
      const url = `http://127.0.0.1:${this.controllerPort}/proxies/${encodedName}/delay?timeout=${timeoutMs}&url=${encodeURIComponent(testUrl)}`;
      const res = await fetch(url, {
        headers: { Authorization: `Bearer ${this.controllerSecret}` },
      });
      if (!res.ok) return null;
      const data = (await res.json()) as { delay?: number };
      return typeof data.delay === 'number' && data.delay > 0 ? data.delay : null;
    } catch {
      return null;
    }
  }

  async probeSlotExitIp(accountId: string): Promise<ExitIpProbeResult> {
    const lookup = this.getAccountSlotPort(accountId);
    if (!lookup.ok) {
      const msg =
        lookup.reason === 'engine_down'
          ? '代理引擎未运行'
          : lookup.reason === 'node_missing'
            ? '绑定节点已失效，请重新选择'
            : '当前账号尚未绑定节点';
      return { ok: false, error: msg };
    }

    const endpoints = [
      'https://api.ip.sb/geoip',
      'https://ipinfo.io/json',
      'https://api.ipify.org?format=json',
    ];

    let lastError = '出口 IP 检测失败';
    for (const endpoint of endpoints) {
      const started = Date.now();
      try {
        const res = await httpGetThroughLocalProxy(lookup.port, endpoint, 8000);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          const parsed = JSON.parse(res.body) as {
            ip?: string;
            country_code?: string;
            country?: string;
            timezone?: string;
          };
          if (parsed.ip) {
            return {
              ok: true,
              ip: parsed.ip,
              country: parsed.country_code || parsed.country,
              timezone: parsed.timezone,
              latencyMs: Date.now() - started,
            };
          }
        }
      } catch (err) {
        lastError = err instanceof Error ? err.message : String(err);
      }
    }

    return { ok: false, error: lastError };
  }

  private async selectGroupProxy(groupName: string, targetName: string): Promise<void> {
    const url = `http://127.0.0.1:${this.controllerPort}/proxies/${encodeURIComponent(groupName)}`;
    const res = await fetch(url, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${this.controllerSecret}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ name: targetName }),
    });
    if (!res.ok) {
      throw new Error(`切换节点失败 (HTTP ${res.status})`);
    }
  }

  private async waitForControllerReady(
    child: ChildProcess,
    stderrChunks: string[],
    getSpawnError: () => Error | null,
  ): Promise<void> {
    const deadline = Date.now() + 6000;
    const versionUrl = `http://127.0.0.1:${this.controllerPort}/version`;

    while (Date.now() < deadline) {
      const spawnErr = getSpawnError();
      if (spawnErr) {
        throw new Error(`mihomo 进程启动失败：${spawnErr.message}`);
      }
      if (child.exitCode !== null) {
        const detail = stderrChunks.join('').trim().slice(0, 240);
        throw new Error(`mihomo 启动失败 (exit ${child.exitCode})${detail ? `: ${detail}` : ''}`);
      }
      try {
        const res = await fetch(versionUrl, {
          headers: { Authorization: `Bearer ${this.controllerSecret}` },
        });
        if (res.ok) return;
      } catch {
        // retry until ready
      }
      await new Promise((r) => setTimeout(r, 120));
    }
    throw new Error('等待 mihomo 控制端口就绪超时');
  }
}
