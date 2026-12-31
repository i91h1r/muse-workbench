import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
  createProxiedHttpTransport,
  HatchNoiseClient,
  MuseCvmUnsupportedError,
  MuseProtocolRateLimitError,
  needsOneTapRenewal,
  NoiseSymmetricState,
  NoiseXXInitiator,
  parseSentinelApprovalsResponse,
  parseSetCookieHeaders,
  ProxyWebSocket,
  renewMuseSession,
  sanitizeUploadRemotePath,
  validateStandardHatchSession,
  type ProtocolHttpTransport,
} from '../../src/main/protocol/noiseClient';
import {
  decodeNoiseTransportFrame,
  decodeServiceFrame,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceResponse,
  FrameReassembler,
  MAX_PLAINTEXT_FRAME,
  SERVICE_SENTINEL,
} from '../../src/main/protocol/hatchProto';
import { createNativeProtocolWorker } from '../../src/main/protocol/protocolWorker';
import type { ProjectTask } from '../../src/shared/collaboration';

function x25519RawPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const pubDer = publicKey.export({ type: 'spki', format: 'der' });
  return { privateKey, publicRaw: Buffer.from(pubDer.subarray(pubDer.length - 32)) };
}

function x25519Dh(priv: crypto.KeyObject, peerRaw: Buffer): Buffer {
  const spkiPrefix = Buffer.from('302a300506032b656e032100', 'hex');
  const peerPub = crypto.createPublicKey({
    key: Buffer.concat([spkiPrefix, peerRaw]),
    type: 'spki',
    format: 'der',
  });
  return crypto.diffieHellman({ privateKey: priv, publicKey: peerPub });
}

describe('Noise XX cryptography, One-Tap renewal, and proxied WebSocket transport', () => {
  it('completes a full Noise_XX_25519_AESGCM_SHA256 handshake and exchanges encrypted messages', () => {
    const initiator = new NoiseXXInitiator();
    const msg1 = initiator.writeMsg1();
    // 32B ephemeral + 34B protobuf nonce field (0x0a 0x20 + 32B)
    expect(msg1.length).toBe(66);

    // Server-side responder matching Noise_XX_25519_AESGCM_SHA256
    const serverState = new NoiseSymmetricState();
    const re = msg1.subarray(0, 32);
    serverState.mixHash(re);
    const clientPayload = serverState.decryptAndHash(msg1.subarray(32));
    expect(clientPayload.subarray(0, 2)).toEqual(Buffer.from([0x0a, 0x20]));
    expect(clientPayload.length).toBe(34);

    const serverE = x25519RawPair();
    const serverS = x25519RawPair();
    serverState.mixHash(serverE.publicRaw);
    serverState.mixKey(x25519Dh(serverE.privateKey, re));
    const encS = serverState.encryptAndHash(serverS.publicRaw);
    serverState.mixKey(x25519Dh(serverS.privateKey, re));
    const encServerPayload = serverState.encryptAndHash(Buffer.from('srv-ok'));
    const msg2 = Buffer.concat([serverE.publicRaw, encS, encServerPayload]);

    const parsedSrvPayload = initiator.readMsg2(msg2);
    expect(parsedSrvPayload.toString('utf8')).toBe('srv-ok');

    const msg3 = initiator.writeMsg3(Buffer.alloc(0));
    const clientStatic = serverState.decryptAndHash(msg3.subarray(0, 48));
    serverState.mixKey(x25519Dh(serverE.privateKey, clientStatic));
    const emptyPayload = serverState.decryptAndHash(msg3.subarray(48));
    expect(emptyPayload.length).toBe(0);

    const [clientSend, clientRecv] = initiator.split();
    const [serverRecv, serverSend] = serverState.split();

    const c2s = clientSend.encrypt(Buffer.alloc(0), Buffer.from('ping-hatch'));
    expect(serverRecv.decrypt(Buffer.alloc(0), c2s).toString('utf8')).toBe('ping-hatch');

    const s2c = serverSend.encrypt(Buffer.alloc(0), Buffer.from('pong-hatch'));
    expect(clientRecv.decrypt(Buffer.alloc(0), s2c).toString('utf8')).toBe('pong-hatch');
  });

  it('detects One-Tap renewal window accurately and auto-recovers expired 401 sessions', async () => {
    const now = 1_800_000_000;
    expect(
      needsOneTapRenewal(
        { hatch_sess: 's1', '__Host-hatch_one_tap': 'ot1' },
        { hatch_sess: now + 25 * 86400, '__Host-hatch_one_tap': now + 80 * 86400 },
        now,
      ),
    ).toBe(false);
    expect(
      needsOneTapRenewal(
        { hatch_sess: 's1', '__Host-hatch_one_tap': 'ot1' },
        { hatch_sess: now + 10 * 86400, '__Host-hatch_one_tap': now + 80 * 86400 },
        now,
      ),
    ).toBe(true);
    expect(needsOneTapRenewal({ hatch_sess: 's1' }, { hatch_sess: now + 100 }, now)).toBe(false);

    const calls: string[] = [];
    let sessionAttempts = 0;
    const mockHttp: ProtocolHttpTransport = async ({ method, url }) => {
      calls.push(`${method} ${url}`);
      if (url.startsWith('https://muse.ai/api/session')) {
        sessionAttempts += 1;
        if (sessionAttempts === 1) {
          return { status: 401, headers: {}, body: Buffer.from('{}') };
        }
        return {
          status: 200,
          headers: {
            'set-cookie': ['hatch_vml=vml_new; Path=/; Max-Age=172800; HttpOnly'],
          },
          body: Buffer.from(
            JSON.stringify({
              status: 'assigned',
              vm_id: 'vm-123',
              vm_state: 'RUNNING',
              endpoint_url: 'https://vm.example',
              vm_type: 'standard',
            }),
          ),
        };
      }
      if (url.endsWith('/api/auth/native/restart')) {
        return {
          status: 200,
          headers: { 'set-cookie': ['hatch_native_auth_csrf=ephemeral; Path=/'] },
          body: Buffer.from(
            JSON.stringify({
              csrf_token: 'csrf-abc',
              saved_accounts: [{ saved_account_id: 'acc-saved-1', one_tap_available: true }],
            }),
          ),
        };
      }
      if (url.endsWith('/api/auth/native/one-tap-login')) {
        return {
          status: 200,
          headers: {
            'set-cookie': [
              'hatch_sess=sess_fresh; Path=/; Max-Age=2592000; HttpOnly',
              '__Host-hatch_one_tap=ot_fresh; Path=/; Max-Age=7776000; Secure; HttpOnly',
            ],
          },
          body: Buffer.from(JSON.stringify({ ok: true })),
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const persistedHolder: { value: Record<string, string> | null } = { value: null };
    const result = await renewMuseSession({
      cookies: { hatch_sess: 'sess_old', '__Host-hatch_one_tap': 'ot_old' },
      cookiesExp: { hatch_sess: now + 25 * 86400, '__Host-hatch_one_tap': now + 80 * 86400 },
      httpRequest: mockHttp,
      wakeVm: false,
      nowSec: now,
      onCookiesUpdated: async (nextCookies) => {
        persistedHolder.value = nextCookies;
      },
    });

    expect(result.oneTapRenewed).toBe(true);
    expect(result.cookies.hatch_sess).toBe('sess_fresh');
    expect(result.cookies['__Host-hatch_one_tap']).toBe('ot_fresh');
    expect(result.cookies.hatch_vml).toBe('vml_new');
    expect(result.cookies.hatch_native_auth_csrf).toBeUndefined();
    expect(persistedHolder.value?.hatch_sess).toBe('sess_fresh');
    expect(calls).toContain('POST https://muse.ai/api/auth/native/one-tap-login');
  });

  it('polls hibernated VM from STOPPED -> STOPPED -> STARTING -> RUNNING after wake and persists only changed cookies', async () => {
    const states = ['STOPPED', 'STOPPED', 'STARTING', 'RUNNING'];
    let pollIdx = 0;
    let wakeCalls = 0;
    const updatedBatches: Array<Record<string, string>> = [];

    const mockHttp: ProtocolHttpTransport = async ({ method, url }) => {
      if (url.endsWith('/api/hatch/vm/wake') && method === 'POST') {
        wakeCalls += 1;
        return { status: 200, headers: {}, body: Buffer.from('{"ok":true}') };
      }
      if (url.startsWith('https://muse.ai/api/session')) {
        const vmState = states[Math.min(pollIdx++, states.length - 1)]!;
        return {
          status: 200,
          headers:
            vmState === 'RUNNING'
              ? { 'set-cookie': ['hatch_vml=vml_woke; Path=/; Max-Age=172800; HttpOnly'] }
              : {},
          body: Buffer.from(
            JSON.stringify({
              status: 'assigned',
              vm_id: 'vm-cold-1',
              vm_state: vmState,
              endpoint_url: 'https://vm-cold.example',
              vm_type: 'standard',
            }),
          ),
        };
      }
      throw new Error(`Unexpected URL ${url}`);
    };

    const res = await renewMuseSession({
      cookies: { hatch_sess: 'sess_keep', datr: 'unchanged_domain_cookie' },
      cookiesExp: {},
      httpRequest: mockHttp,
      wakeVm: true,
      wakePollIntervalMs: 1,
      wakeMaxPolls: 5,
      onCookiesUpdated: async (delta) => {
        updatedBatches.push(delta);
      },
    });

    expect(wakeCalls).toBe(1);
    expect(res.session.vm_state).toBe('RUNNING');
    expect(updatedBatches).toEqual([{ hatch_vml: 'vml_woke' }]);

    // Assigned VM returning vm_state=UNKNOWN must wake once & poll at most once (avoiding HTTP 429 spam)
    let unknownSessionCalls = 0;
    let unknownWakeCalls = 0;
    const unknownRes = await renewMuseSession({
      cookies: { hatch_sess: 'sess_u' },
      cookiesExp: {},
      wakeVm: true,
      wakePollIntervalMs: 1,
      httpRequest: async ({ url }) => {
        if (url.endsWith('/api/hatch/vm/wake')) {
          unknownWakeCalls += 1;
          return { status: 200, headers: {}, body: Buffer.from('{"ok":true}') };
        }
        unknownSessionCalls += 1;
        return {
          status: 200,
          headers: {},
          body: Buffer.from(
            JSON.stringify({
              status: 'assigned',
              vm_id: 'vm-u',
              vm_state: 'UNKNOWN',
              endpoint_url: 'https://vm-u.example',
              vm_type: 'hatch_vm',
            }),
          ),
        };
      },
    });
    expect(unknownWakeCalls).toBe(1);
    expect(unknownSessionCalls).toBe(2); // 1 initial + 1 post-wake poll
    expect(
      validateStandardHatchSession(unknownRes.session, { token: 'tok-u' }).vmId,
    ).toBe('vm-u');

    // HTTP 429 on /api/session must raise MuseProtocolRateLimitError
    await expect(
      renewMuseSession({
        cookies: { hatch_sess: 'sess_429' },
        cookiesExp: {},
        httpRequest: async () => ({ status: 429, headers: {}, body: Buffer.from('Too Many Requests') }),
      }),
    ).rejects.toThrow(MuseProtocolRateLimitError);

    // Expired / Max-Age=0 deletion cookies must never be stored as active credentials
    const parsed = parseSetCookieHeaders(
      [
        'hatch_sess=deleted; Path=/; Max-Age=0',
        'old_tok=gone; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT',
        'fresh_tok=alive123; Path=/; Max-Age=3600',
      ],
      1_800_000_000,
    );
    expect(parsed.cookies).toEqual({ fresh_tok: 'alive123' });
    expect(parsed.cookiesExp).toEqual({ fresh_tok: 1_800_003_600 });

    // Chinese & extensionless reference filenames must preserve true media extensions
    expect(sanitizeUploadRemotePath('首帧.png', 'image/png', 'deadbeef')).toBe(
      'workspace/user/files/ref_0_deadbeef.png',
    );
    expect(sanitizeUploadRemotePath('开场画面.mp4', 'video/mp4', 'deadbeef')).toBe(
      'workspace/user/files/ref_0_deadbeef.mp4',
    );
    expect(sanitizeUploadRemotePath('镜头_01.WEBP', 'image/webp', 'deadbeef')).toBe(
      'workspace/user/files/01_0_deadbeef.webp',
    );
    expect(sanitizeUploadRemotePath('无后缀素材', 'image/webp', 'deadbeef')).toBe(
      'workspace/user/files/ref_0_deadbeef.webp',
    );
  });

  it('rejects Confidential VM sessions cleanly with MuseCvmUnsupportedError', () => {
    expect(() =>
      validateStandardHatchSession(
        { status: 'assigned', vm_id: 'v1', endpoint_url: 'https://vm', vm_type: 'confidential_vm' },
        { token: 'tok' },
      ),
    ).toThrow(MuseCvmUnsupportedError);

    expect(() =>
      validateStandardHatchSession(
        { status: 'assigned', vm_id: 'v1', endpoint_url: 'https://vm', vm_type: 'standard' },
        { token: 'tok', notary_token: 'delegation.xyz' },
      ),
    ).toThrow(MuseCvmUnsupportedError);

    expect(() =>
      validateStandardHatchSession(
        {
          status: 'assigned',
          vm_id: 'v1',
          endpoint_url: 'https://vm',
          vm_type: 'standard',
          cvm_eligibility: { state: 'ELIGIBLE' },
        },
        { token: 'tok' },
      ),
    ).toThrow(MuseCvmUnsupportedError);
  });

  it('exchanges small, medium, and large binary frames via RFC 6455 WebSocket over an HTTP CONNECT proxy', async () => {
    // 1. Local echo WebSocket server (plain ws over TCP)
    const wsServer = http.createServer();
    wsServer.on('upgrade', (req, socket) => {
      const key = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      let buf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= 2) {
          const opcode = buf[0]! & 0x0f;
          const masked = (buf[1]! & 0x80) !== 0;
          let len = buf[1]! & 0x7f;
          let offset = 2;
          if (len === 126) {
            if (buf.length < 4) return;
            len = buf.readUInt16BE(2);
            offset = 4;
          } else if (len === 127) {
            if (buf.length < 10) return;
            len = Number(buf.readBigUInt64BE(2));
            offset = 10;
          }
          const need = offset + (masked ? 4 : 0) + len;
          if (buf.length < need) return;
          const mask = masked ? buf.subarray(offset, offset + 4) : null;
          const payload = Buffer.from(buf.subarray(offset + (masked ? 4 : 0), need));
          buf = buf.subarray(need);
          if (mask) {
            for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
          }
          if (opcode === 8) {
            socket.end();
            return;
          }
          // Echo back unmasked server binary frame
          const hdr =
            payload.length < 126
              ? Buffer.from([0x82, payload.length])
              : payload.length < 65536
                ? Buffer.from([0x82, 126, payload.length >> 8, payload.length & 0xff])
                : (() => {
                    const b = Buffer.alloc(10);
                    b[0] = 0x82;
                    b[1] = 127;
                    b.writeBigUInt64BE(BigInt(payload.length), 2);
                    return b;
                  })();
          socket.write(Buffer.concat([hdr, payload]));
        }
      });
    });

    await new Promise<void>((resolve) => wsServer.listen(0, '127.0.0.1', resolve));
    const wsPort = (wsServer.address() as net.AddressInfo).port;

    // 2. Local HTTP CONNECT proxy
    let sawConnect = false;
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      sawConnect = true;
      const [host, portStr] = (req.url || '').split(':');
      const upstream = net.connect(Number(portStr), host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    try {
      const ws = await ProxyWebSocket.connect({
        url: `ws://127.0.0.1:${wsPort}/v1/noise`,
        localProxyPort: proxyPort,
        headers: { Origin: 'https://muse.ai', 'User-Agent': 'MuseTest/1.0' },
        timeoutMs: 5000,
      });

      const received: Buffer[] = [];
      ws.onBinary((frame) => received.push(frame));

      const small = Buffer.from('tiny-payload');
      const medium = crypto.randomBytes(2048);
      const large = crypto.randomBytes(70_000);

      await ws.sendBinary(small);
      await ws.sendBinary(medium);
      await ws.sendBinary(large);

      const deadline = Date.now() + 3000;
      while (received.length < 3 && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 20));
      }

      expect(sawConnect).toBe(true);
      expect(received.length).toBe(3);
      expect(received[0]).toEqual(small);
      expect(received[1]).toEqual(medium);
      expect(received[2]).toEqual(large);
      ws.close();
    } finally {
      proxyServer.close();
      wsServer.close();
    }
  });

  it('routes real HTTPS (with gzip) and real WSS exclusively through HTTP CONNECT proxy without leaking direct connections', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-tls-e2e-'));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=muse.invalid',
    ]);
    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);

    const tlsServer = https.createServer({ key, cert }, (req, res) => {
      const payload = Buffer.from(
        JSON.stringify({ ok: true, host: req.headers.host, url: req.url }),
        'utf8',
      );
      const gz = zlib.gzipSync(payload);
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'set-cookie': ['hatch_vml=proxied_ok; Path=/; Max-Age=172800'],
      });
      res.end(gz);
    });
    tlsServer.on('upgrade', (req, socket) => {
      const wsKey = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );
      socket.once('data', (chunk) => {
        const len = chunk[1]! & 0x7f;
        const mask = chunk.subarray(2, 6);
        const data = Buffer.from(chunk.subarray(6, 6 + len));
        for (let i = 0; i < data.length; i++) data[i]! ^= mask[i & 3]!;
        socket.write(Buffer.concat([Buffer.from([0x82, data.length]), data]));
      });
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    const tlsPort = (tlsServer.address() as net.AddressInfo).port;

    const connectTargets: string[] = [];
    const proxyServer = http.createServer();
    proxyServer.on('connect', (req, clientSocket, head) => {
      connectTargets.push(req.url || '');
      // Redirect unresolvable muse.invalid:443 -> local TLS server (direct connection is impossible!)
      const upstream = net.connect(tlsPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    try {
      // 1) Real HTTPS over CONNECT proxy (to unresolvable domain muse.invalid!)
      const transport = createProxiedHttpTransport(proxyPort, true, undefined, {
        ca: cert,
      });
      const resp = await transport({
        method: 'GET',
        url: 'https://muse.invalid/api/session?vm_state=live',
        headers: { 'User-Agent': 'MuseTLS/1.0' },
        timeoutMs: 5000,
      });
      expect(resp.status).toBe(200);
      expect(JSON.parse(resp.body.toString('utf8'))).toEqual({
        ok: true,
        host: 'muse.invalid',
        url: '/api/session?vm_state=live',
      });
      expect(resp.headers['set-cookie']).toEqual(['hatch_vml=proxied_ok; Path=/; Max-Age=172800']);

      // 2) Real WSS (TLS WebSocket) over CONNECT proxy
      const ws = await ProxyWebSocket.connect({
        url: 'wss://muse.invalid/v1/noise?vm_id=v1',
        localProxyPort: proxyPort,
        headers: { Origin: 'https://muse.ai', 'User-Agent': 'MuseTLS/1.0' },
        timeoutMs: 5000,
        tlsOptions: { ca: cert },
      });
      await ws.sendBinary(Buffer.from('noise-msg1'));
      const echoed = await ws.nextBinary(3000);
      expect(echoed.toString('utf8')).toBe('noise-msg1');
      ws.close();

      expect(connectTargets).toEqual(['muse.invalid:443', 'muse.invalid:443']);
    } finally {
      proxyServer.close();
      tlsServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('runs real HatchNoiseClient + createNativeProtocolWorker end-to-end over TLS + HTTP CONNECT + Noise XX + Protobuf (multi-chunk upload & download)', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-full-wire-'));
    const keyPath = path.join(tmpDir, 'key.pem');
    const certPath = path.join(tmpDir, 'cert.pem');
    execFileSync('openssl', [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-keyout',
      keyPath,
      '-out',
      certPath,
      '-days',
      '1',
      '-nodes',
      '-subj',
      '/CN=muse.invalid',
    ]);
    const key = fs.readFileSync(keyPath);
    const cert = fs.readFileSync(certPath);

    const mp4Output = Buffer.concat([
      Buffer.from('000000186674797069736f6d0000020069736f6d6d703431', 'hex'),
      crypto.randomBytes(1_250_000), // > 1 MiB to exercise multi-chunk /fs/read + Noise fragmentation
    ]);
    const uploadedFs = new Map<string, Buffer>();
    let uploadedFinalPath = '';
    let dropNextStream = false;
    let sentinelPending: Array<Record<string, unknown>> = [];
    const sentinelDecideCalls: Array<{ service: number; path: string; body: Record<string, unknown> }> = [];

    // Decode ServiceRequest (field 1 service enum + field 2 payload bytes) helper for mock server
    function decodeServiceRequest(raw: Buffer): { service: number; payload: Buffer } {
      let pos = 0;
      const readVarint = () => {
        let r = 0;
        let shift = 0;
        while (pos < raw.length) {
          const b = raw[pos++]!;
          r |= (b & 0x7f) << shift;
          if ((b & 0x80) === 0) return r;
          shift += 7;
        }
        throw new Error('eof');
      };
      let service = 0;
      let payload: Buffer = Buffer.alloc(0);
      while (pos < raw.length) {
        const tag = readVarint();
        const fn = tag >>> 3;
        const wt = tag & 7;
        if (fn === 1 && wt === 0) {
          service = readVarint();
        } else if (fn === 2 && wt === 2) {
          const len = readVarint();
          payload = Buffer.from(raw.subarray(pos, pos + len));
          pos += len;
        } else if (wt === 0) {
          readVarint();
        } else if (wt === 2) {
          pos += readVarint();
        }
      }
      return { service, payload };
    }

    const mockServer = https.createServer({ key, cert }, (req, res) => {
      if (req.url?.startsWith('/api/session')) {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(
          JSON.stringify({
            status: 'assigned',
            vm_id: 'vm-real-wire-1',
            vm_state: 'RUNNING',
            endpoint_url: 'https://vm.muse.invalid',
            vm_type: 'standard',
          }),
        );
        return;
      }
      if (req.url === '/api/hatch/token') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ token: 'tok-real-wire-1' }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    mockServer.on('upgrade', (req, socket) => {
      const wsKey = req.headers['sec-websocket-key'];
      const accept = crypto
        .createHash('sha1')
        .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
        .digest('base64');
      socket.write(
        'HTTP/1.1 101 Switching Protocols\r\n' +
          'Upgrade: websocket\r\n' +
          'Connection: Upgrade\r\n' +
          `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
      );

      const sendWsBinary = (payload: Buffer) => {
        let hdr: Buffer;
        if (payload.length < 126) hdr = Buffer.from([0x82, payload.length]);
        else if (payload.length < 65536) {
          hdr = Buffer.alloc(4);
          hdr[0] = 0x82;
          hdr[1] = 126;
          hdr.writeUInt16BE(payload.length, 2);
        } else {
          hdr = Buffer.alloc(10);
          hdr[0] = 0x82;
          hdr[1] = 127;
          hdr.writeBigUInt64BE(BigInt(payload.length), 2);
        }
        socket.write(Buffer.concat([hdr, payload]));
      };

      const srvState = new NoiseSymmetricState();
      let handshakeStep = 0;
      let serverE: { privateKey: crypto.KeyObject; publicRaw: Buffer } | null = null;
      let srvRecv: ReturnType<NoiseSymmetricState['split']>[0] | null = null;
      let srvSend: ReturnType<NoiseSymmetricState['split']>[1] | null = null;
      const reassembler = new FrameReassembler();
      let subStreamId = 0;

      const sendServiceFrame = (sfBuf: Buffer) => {
        const srBuf = encodeServiceResponse(sfBuf);
        const chunkId = crypto.randomBytes(8).readBigInt64BE(0);
        const total = Math.max(1, Math.ceil(srBuf.length / MAX_PLAINTEXT_FRAME));
        for (let i = 0; i < total; i++) {
          const slice = srBuf.subarray(i * MAX_PLAINTEXT_FRAME, (i + 1) * MAX_PLAINTEXT_FRAME);
          const ntf = encodeNoiseTransportFrame({
            chunkId,
            chunkIndex: i,
            totalChunks: total,
            payload: slice,
          });
          sendWsBinary(srvSend!.encrypt(Buffer.alloc(0), ntf));
        }
      };

      let wsBuf = Buffer.alloc(0);
      socket.on('data', (chunk) => {
        wsBuf = Buffer.concat([wsBuf, chunk]);
        while (wsBuf.length >= 2) {
          const opcode = wsBuf[0]! & 0x0f;
          const masked = (wsBuf[1]! & 0x80) !== 0;
          let len = wsBuf[1]! & 0x7f;
          let off = 2;
          if (len === 126) {
            if (wsBuf.length < 4) return;
            len = wsBuf.readUInt16BE(2);
            off = 4;
          } else if (len === 127) {
            if (wsBuf.length < 10) return;
            len = Number(wsBuf.readBigUInt64BE(2));
            off = 10;
          }
          const need = off + (masked ? 4 : 0) + len;
          if (wsBuf.length < need) return;
          const mask = masked ? wsBuf.subarray(off, off + 4) : null;
          const payload = Buffer.from(wsBuf.subarray(off + (masked ? 4 : 0), need));
          wsBuf = wsBuf.subarray(need);
          if (mask) {
            for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
          }
          if (opcode === 8) {
            socket.end();
            return;
          }
          if (opcode !== 2) continue;

          if (handshakeStep === 0) {
            const re = payload.subarray(0, 32);
            srvState.mixHash(re);
            srvState.decryptAndHash(payload.subarray(32));
            serverE = x25519RawPair();
            const serverS = x25519RawPair();
            srvState.mixHash(serverE.publicRaw);
            srvState.mixKey(x25519Dh(serverE.privateKey, re));
            const encS = srvState.encryptAndHash(serverS.publicRaw);
            srvState.mixKey(x25519Dh(serverS.privateKey, re));
            const encP = srvState.encryptAndHash(Buffer.alloc(0));
            sendWsBinary(Buffer.concat([serverE.publicRaw, encS, encP]));
            handshakeStep = 1;
            continue;
          }
          if (handshakeStep === 1) {
            const cStatic = srvState.decryptAndHash(payload.subarray(0, 48));
            srvState.mixKey(x25519Dh(serverE!.privateKey, cStatic));
            srvState.decryptAndHash(payload.subarray(48));
            const [c2s, s2c] = srvState.split();
            srvRecv = c2s;
            srvSend = s2c;
            handshakeStep = 2;
            continue;
          }

          const pt = srvRecv!.decrypt(Buffer.alloc(0), payload);
          const ntf = decodeNoiseTransportFrame(pt);
          const assembled = reassembler.push(ntf);
          if (!assembled) continue;
          const decodedReq = decodeServiceRequest(assembled);
          const sf = decodeServiceFrame(decodedReq.payload);
          if (sf.kind !== 'request') continue;

          const reqService = decodedReq.service;
          const reqPath = sf.request.path;
          const reqBody = sf.request.body.length
            ? (JSON.parse(sf.request.body.toString('utf8')) as Record<string, unknown>)
            : {};

          const replyJson = (status: number, obj: object, endBody = true) => {
            sendServiceFrame(
              encodeServiceFrame({
                streamId: sf.streamId,
                kind: 'response',
                response: {
                  status,
                  headers: [{ key: 'content-type', value: 'application/json' }],
                  body: Buffer.from(JSON.stringify(obj), 'utf8'),
                  endBody,
                },
              }),
            );
          };

          if (reqPath === '/chat/subscribe') {
            subStreamId = sf.streamId;
            sendServiceFrame(
              encodeServiceFrame({
                streamId: sf.streamId,
                kind: 'response',
                response: {
                  status: 200,
                  headers: [],
                  body: Buffer.from(
                    JSON.stringify({ status: 'ok', payload: { capabilities: ['video_file_ref_ingest'] } }) + '\n',
                    'utf8',
                  ),
                  endBody: false,
                },
              }),
            );
          } else if (reqPath === '/fs/write') {
            const p = String(reqBody.path);
            const data = Buffer.from(String(reqBody.data_base64 || ''), 'base64');
            const prev = reqBody.append ? uploadedFs.get(p) ?? Buffer.alloc(0) : Buffer.alloc(0);
            uploadedFs.set(p, Buffer.concat([prev, data]));
            replyJson(200, { ok: true });
          } else if (reqPath === '/fs/stat') {
            const p = String(reqBody.path);
            const data = uploadedFs.get(p);
            replyJson(200, { result: { kind: 'file', size: data?.length ?? -1 } });
          } else if (reqPath === '/fs/rename') {
            const src = String(reqBody.source);
            const dst = String(reqBody.destination);
            uploadedFs.set(dst, uploadedFs.get(src)!);
            uploadedFs.delete(src);
            uploadedFinalPath = dst;
            replyJson(200, { ok: true });
          } else if (reqPath === '/chat/stream') {
            if (dropNextStream) {
              socket.destroy();
              return;
            }
            const nodeId = String(reqBody.node_id || '');
            replyJson(200, { status: 'ok' });
            const lines =
              [
                JSON.stringify({
                  seq: 10,
                  event: 'delta.text_append',
                  payload: { chat_context: { device_id: nodeId }, text: '已生成成片' },
                }),
                JSON.stringify({
                  seq: 11,
                  event: 'delta.presentation',
                  payload: {
                    chat_context: { device_id: nodeId },
                    resources: [{ path: 'sandbox://workspace/out/wire_final.mp4', mime: 'video/mp4' }],
                  },
                }),
                JSON.stringify({
                  seq: 12,
                  event: 'delta.message_done',
                  payload: { chat_context: { device_id: nodeId }, status: 'completed' },
                }),
              ].join('\n') + '\n';
            sendServiceFrame(
              encodeServiceFrame({
                streamId: subStreamId,
                kind: 'body_chunk',
                bodyChunk: { data: Buffer.from(lines, 'utf8'), endBody: false },
              }),
            );
          } else if (reqPath === '/fs/read') {
            const offset = Number(reqBody.offset || 0);
            const reqLen = Number(reqBody.len || 1048576);
            const slice = mp4Output.subarray(offset, offset + reqLen);
            const eof = offset + slice.length >= mp4Output.length;
            replyJson(200, {
              result: { data_base64: slice.toString('base64'), len: slice.length, eof },
            });
          } else if (reqService === SERVICE_SENTINEL && reqPath === '/approvals') {
            replyJson(200, {
              pending_approvals: sentinelPending,
            });
          } else if (reqService === SERVICE_SENTINEL && reqPath.startsWith('/approvals/') && reqPath.endsWith('/decide')) {
            sentinelDecideCalls.push({ service: reqService, path: reqPath, body: reqBody });
            const decidedId = String(reqBody.approval_id || '');
            sentinelPending = sentinelPending.filter((item) => item.approval_id !== decidedId);
            replyJson(200, { ok: true, approval: { approval_id: decidedId, status: 'approved' } });
          } else {
            replyJson(200, { ok: true });
          }
        }
      });
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const srvPort = (mockServer.address() as net.AddressInfo).port;

    const proxyServer = http.createServer();
    proxyServer.on('connect', (_req, clientSocket, head) => {
      const upstream = net.connect(srvPort, '127.0.0.1', () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) upstream.write(head);
        upstream.pipe(clientSocket);
        clientSocket.pipe(upstream);
      });
      upstream.on('error', () => clientSocket.destroy());
    });
    await new Promise<void>((resolve) => proxyServer.listen(0, '127.0.0.1', resolve));
    const proxyPort = (proxyServer.address() as net.AddressInfo).port;

    // Create an 8 MiB Chinese-named PNG reference file so it overflows 7 MiB inline budget -> /fs/write multi-chunk
    const refPath = path.join(tmpDir, '首帧高清图.png');
    const pngHeader = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de',
      'hex',
    );
    const bigPng = Buffer.concat([pngHeader, Buffer.alloc(7_600_000, 0x41)]);
    fs.writeFileSync(refPath, bigPng);

    try {
      const task: ProjectTask = {
        id: 'W01',
        version: 1,
        agent: 'Antigravity',
        title: '全栈真协议实测',
        prompt: '使用首帧高清图生成视频',
        account: '',
        references: ['首帧高清图.png'],
        output: 'W01.mp4',
        dispatch: 'send',
        context: 'portable',
        pool: 'accounts',
        key: 'W01.v1/hash',
        group: '',
        source: 'tasks/W01.json',
        status: 'pending',
        updatedAt: new Date().toISOString(),
        missing: [],
      };

      const worker = createNativeProtocolWorker({
        task,
        loadCookies: async () => ({ cookies: { hatch_sess: 'real-wire-sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: proxyPort, requireProxy: true }),
        userAgent: 'MuseWireTest/1.0',
        acceptLanguage: 'zh-CN',
        clientFactory: (cOpts) =>
          new HatchNoiseClient({
            ...cOpts,
            tlsOptions: { ca: cert },
            httpBaseUrl: 'https://muse.invalid',
            wsBaseUrl: 'wss://muse.invalid',
          }),
      });

      expect((await worker.inspect()).state).toBe('ready');
      expect((await worker.submit(null, [refPath])).state).toBe('sent');
      // Verify 8 MiB Chinese-named file went via /fs/write preserving .png extension & exact bytes!
      expect(uploadedFinalPath).toMatch(/^workspace\/user\/files\/ref_0_[a-f0-9]{8}\.png$/);
      expect(uploadedFs.get(uploadedFinalPath)?.length).toBe(bigPng.length);

      // Poll until presentation + done arrive over real encrypted Noise BodyChunk
      let report = await worker.read();
      for (let i = 0; i < 20 && report.progress !== 100; i++) {
        await new Promise((r) => setTimeout(r, 20));
        report = await worker.read();
      }
      expect(report.progress).toBe(100);

      // Download 1.25 MiB MP4 via multi-chunk /fs/read + multi-chunk Noise reassembly
      const downloaded = await worker.collect(report.sample);
      expect(downloaded).not.toBeNull();
      expect(Buffer.from(downloaded!)).toEqual(mp4Output);
      worker.close();

      // Verify Sentinel approval listing & decision over real encrypted Noise wire (SERVICE_SENTINEL = 1)
      sentinelPending = [
        {
          approval_id: 'apr_wire_001',
          status: 'pending',
          requested_at_ms: Date.now(),
          request_expires_at_ms: Date.now() + 600_000,
          message_revision: 7,
          display: {
            title: 'Muse 临时存储公开链接',
            purpose_summary: '上传 EP03_VO_Act2_v1.mp4 并创建 48 小时公开下载链接 https://secret.example/x?token=abc',
            request_preview_document: {
              blocks: [
                {
                  rows: [
                    { label: '文件', value: 'EP03_VO_Act2_v1.mp4' },
                    { label: '大小', value: '45.6 MB' },
                    { label: '有效期', value: '48小时' },
                  ],
                },
              ],
            },
          },
          decision_options: [
            { kind: 'allow_once', label_text: '允许一次' },
            { kind: 'deny', label_text: '拒绝' },
          ],
        },
        {
          approval_id: 'apr_old_done',
          status: 'approved',
        },
      ];
      const sentinelClient = new HatchNoiseClient({
        cookies: { hatch_sess: 'real-wire-sess' },
        localProxyPort: proxyPort,
        requireProxy: true,
        userAgent: 'MuseWireTest/1.0',
        acceptLanguage: 'zh-CN',
        tlsOptions: { ca: cert },
        httpBaseUrl: 'https://muse.invalid',
        wsBaseUrl: 'wss://muse.invalid',
      });
      await sentinelClient.connect();
      const pending = await sentinelClient.listPendingApprovals();
      expect(pending).toHaveLength(1);
      expect(pending[0]).toMatchObject({
        id: 'apr_wire_001',
        file: 'EP03_VO_Act2_v1.mp4',
        size: '45.6 MB',
        expires: '48小时',
        messageRevision: 7,
      });
      expect(pending[0]?.summary).not.toContain('https://');
      const decided = await sentinelClient.decideApproval('apr_wire_001', 'allow_once', {
        expectedMessageRevision: pending[0]?.messageRevision,
        decisionOptions: pending[0]?.decisionOptions,
      });
      expect(decided).toEqual({ ok: true, status: 200 });
      expect(sentinelDecideCalls).toEqual([
        {
          service: SERVICE_SENTINEL,
          path: '/approvals/apr_wire_001/decide',
          body: {
            approval_id: 'apr_wire_001',
            decision: 'allow_once',
            notification_channel: 'ui',
            expected_message_revision: 7,
          },
        },
      ]);
      expect(await sentinelClient.listPendingApprovals()).toEqual([]);
      sentinelClient.close();
      expect(parseSentinelApprovalsResponse({ pending_approvals: [{ approval_id: 'expired', status: 'pending', request_expires_at_ms: 1 }] })).toEqual([]);

      // Verify mid-request WebSocket drop rejects with disconnect error (NEVER returns { status: 0 })
      const dropClient = new HatchNoiseClient({
        cookies: { hatch_sess: 'real-wire-sess' },
        localProxyPort: proxyPort,
        requireProxy: true,
        userAgent: 'MuseWireTest/1.0',
        acceptLanguage: 'zh-CN',
        tlsOptions: { ca: cert },
        httpBaseUrl: 'https://muse.invalid',
        wsBaseUrl: 'wss://muse.invalid',
      });
      await dropClient.connect();
      await dropClient.subscribe();
      dropNextStream = true;
      await expect(dropClient.request('POST', '/chat/stream', { items: [] }, 5000)).rejects.toThrow(
        /Noise/,
      );
      dropClient.close();

      // Verify mid-body HTTP abort rejects cleanly without uncaught error or hang
      const abortSrv = http.createServer((_req, res) => {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '1000' });
        res.write('{"partial":');
        setTimeout(() => res.socket?.destroy(), 15);
      });
      await new Promise<void>((resolve) => abortSrv.listen(0, '127.0.0.1', resolve));
      const abortPort = (abortSrv.address() as net.AddressInfo).port;
      try {
        const directHttp = createProxiedHttpTransport(null, false);
        await expect(
          directHttp({
            method: 'GET',
            url: `http://127.0.0.1:${abortPort}/api/session`,
            headers: {},
            timeoutMs: 3000,
          }),
        ).rejects.toThrow(/中断|socket|aborted|ECONNRESET/i);
      } finally {
        abortSrv.close();
      }
    } finally {
      proxyServer.close();
      mockServer.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }, 15_000);
});
