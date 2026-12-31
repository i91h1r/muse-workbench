import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  httpGetThroughLocalProxy,
  MihomoManager,
  parseRawHttpResponse,
} from '../../src/main/proxy/mihomoManager';

const MIHOMO_BIN = path.resolve(process.cwd(), 'resources/bin/mihomo');

describe('MihomoManager', () => {
  const managers: MihomoManager[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      await managers.pop()!.stop();
    }
    while (tempDirs.length > 0) {
      fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
    }
  });

  it('starts real mihomo binary, hot-switches special-char nodes without restart, handles missing nodes fail-closed, and cleans up temp config', async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mihomo-'));
    tempDirs.push(runtimeDir);

    const manager = new MihomoManager();
    managers.push(manager);

    const proxies = [
      { name: '美国洛杉矶08 | 三网推荐', type: 'socks5', server: '127.0.0.1', port: 19991 },
      { name: '日本东京02-0.1倍 | 电信联通', type: 'socks5', server: '127.0.0.1', port: 19992 },
    ];

    await manager.start(
      MIHOMO_BIN,
      runtimeDir,
      proxies,
      new Map<string, string | null>([
        ['acc-1', '美国洛杉矶08 | 三网推荐'],
        ['acc-2', null],
      ]),
    );

    const pidBefore = manager.getProcessPid();
    expect(pidBefore).toBeTypeOf('number');

    const runtimeYamlPath = path.join(runtimeDir, 'mihomo-runtime.yaml');
    expect(fs.existsSync(runtimeYamlPath)).toBe(true);
    expect(fs.statSync(runtimeYamlPath).mode & 0o777).toBe(0o600);

    const slot1 = manager.getAccountSlotPort('acc-1');
    expect(slot1.ok).toBe(true);
    if (slot1.ok) {
      expect(slot1.nodeName).toBe('美国洛杉矶08 | 三网推荐');
    }

    expect(manager.getAccountSlotPort('acc-2')).toEqual({ ok: false, reason: 'unbound' });

    // Hot-switch acc-1 to node with CJK + decimal + pipe without restarting mihomo
    const switchRes = await manager.assignAccountNode('acc-1', '日本东京02-0.1倍 | 电信联通');
    expect(switchRes.ok).toBe(true);
    expect(switchRes.reloaded).toBeFalsy();
    expect(manager.getProcessPid()).toBe(pidBefore);

    // Reload proxies with the previously bound node removed -> must enter node_missing fail-closed
    const reloadRes = await manager.reloadProxies(
      [{ name: '美国洛杉矶08 | 三网推荐', type: 'socks5', server: '127.0.0.1', port: 19991 }],
      new Map<string, string | null>([['acc-1', '日本东京02-0.1倍 | 电信联通']]),
    );
    expect(reloadRes.missingAccountIds).toEqual(['acc-1']);
    expect(manager.getAccountSlotPort('acc-1')).toEqual({ ok: false, reason: 'node_missing' });

    // Unexpected crash triggers onEngineExit and engine_down fail-closed
    let exitedCalled = false;
    manager.onEngineExit(() => {
      exitedCalled = true;
    });
    const currentPid = manager.getProcessPid();
    if (currentPid) {
      process.kill(currentPid, 'SIGKILL');
    }
    await new Promise((r) => setTimeout(r, 400));
    expect(exitedCalled).toBe(true);
    expect(manager.getAccountSlotPort('acc-1')).toEqual({ ok: false, reason: 'engine_down' });

    await manager.stop();
    expect(fs.existsSync(runtimeYamlPath)).toBe(false);
  }, 15000);

  it('keeps stable account-to-port assignments across reloads when an earlier account is removed', async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mihomo-stable-'));
    tempDirs.push(runtimeDir);

    const manager = new MihomoManager();
    managers.push(manager);

    const proxies = [
      { name: 'Node-A', type: 'socks5', server: '127.0.0.1', port: 19991 },
      { name: 'Node-B', type: 'socks5', server: '127.0.0.1', port: 19992 },
      { name: 'Node-C', type: 'socks5', server: '127.0.0.1', port: 19993 },
    ];

    await manager.start(
      MIHOMO_BIN,
      runtimeDir,
      proxies,
      new Map<string, string | null>([
        ['acc-a', 'Node-A'],
        ['acc-b', 'Node-B'],
        ['acc-c', 'Node-C'],
      ]),
    );

    const portB1 = manager.getAccountSlotPort('acc-b');
    const portC1 = manager.getAccountSlotPort('acc-c');
    expect(portB1.ok && portC1.ok).toBe(true);

    // Reload after removing acc-a: acc-b and acc-c must NOT shift onto each other's ports
    await manager.reloadProxies(
      proxies,
      new Map<string, string | null>([
        ['acc-b', 'Node-B'],
        ['acc-c', 'Node-C'],
      ]),
    );

    const portB2 = manager.getAccountSlotPort('acc-b');
    const portC2 = manager.getAccountSlotPort('acc-c');
    expect(portB2.ok && portC2.ok).toBe(true);
    if (portB1.ok && portC1.ok && portB2.ok && portC2.ok) {
      expect(portB2.port).toBe(portB1.port);
      expect(portC2.port).toBe(portC1.port);
      expect(portC2.port).not.toBe(portB1.port);
    }
  }, 15000);

  it('decodes multi-byte UTF-8 CJK and emoji chunked HTTP responses by byte length', () => {
    const chunk1Str = 'proxies:\n  - name: "🇺🇸美国01-0.1倍 | 电信联通移动推荐"\n';
    const chunk2Str = '    type: vless\n    server: 东京节点.example.com\n    port: 443\n';
    const c1 = Buffer.from(chunk1Str, 'utf8');
    const c2 = Buffer.from(chunk2Str, 'utf8');
    // Confirm multi-byte UTF-8 length differs from UTF-16 length
    expect(c1.length).toBeGreaterThan(chunk1Str.length);

    const raw = Buffer.concat([
      Buffer.from('HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\nContent-Type: text/yaml; charset=utf-8\r\n\r\n', 'ascii'),
      Buffer.from(`${c1.length.toString(16)}\r\n`, 'ascii'),
      c1,
      Buffer.from('\r\n', 'ascii'),
      Buffer.from(`${c2.length.toString(16)}\r\n`, 'ascii'),
      c2,
      Buffer.from('\r\n0\r\n\r\n', 'ascii'),
    ]);

    const parsed = parseRawHttpResponse(raw);
    expect(parsed.statusCode).toBe(200);
    expect(parsed.body).toBe(chunk1Str + chunk2Str);
  });

  it('handles spawn errors and startup failures cleanly without leaving mihomo-runtime.yaml behind', async () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-mihomo-fail-'));
    tempDirs.push(runtimeDir);

    const nonExecBin = path.join(runtimeDir, 'not-exec-mihomo');
    fs.writeFileSync(nonExecBin, 'not a binary', { mode: 0o644 });

    const failingScript = path.join(runtimeDir, 'exit-fast-mihomo');
    fs.writeFileSync(failingScript, '#!/bin/sh\nexit 1\n', { mode: 0o755 });

    const manager = new MihomoManager();
    managers.push(manager);

    await expect(
      manager.start(nonExecBin, runtimeDir, [], new Map()),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(runtimeDir, 'mihomo-runtime.yaml'))).toBe(false);

    await expect(
      manager.start(failingScript, runtimeDir, [], new Map()),
    ).rejects.toThrow();
    expect(fs.existsSync(path.join(runtimeDir, 'mihomo-runtime.yaml'))).toBe(false);
  });

  it('reports clear node-disconnect message instead of raw HTTP parse error when tunnel closes with empty response', async () => {
    const fakeProxy = http.createServer();
    fakeProxy.on('connect', (_req, socket) => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      socket.destroy();
    });
    await new Promise<void>((resolve) => fakeProxy.listen(0, '127.0.0.1', () => resolve()));
    const port = (fakeProxy.address() as { port: number }).port;

    try {
      await expect(httpGetThroughLocalProxy(port, 'https://api.ip.sb/geoip', 3000)).rejects.toThrow(
        /节点连接被断开|超时|TLS/,
      );
    } finally {
      fakeProxy.closeAllConnections();
      await new Promise<void>((resolve) => fakeProxy.close(() => resolve()));
    }
  });
});
