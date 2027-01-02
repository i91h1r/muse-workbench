import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import path from 'node:path';
import tls from 'node:tls';
import zlib from 'node:zlib';
import { extractSavedAccountIdentity } from './museQuota';
import {
  decodeNoiseTransportFrame,
  decodeServiceFrame,
  decodeServiceResponse,
  encodeNoiseTransportFrame,
  encodeServiceFrame,
  encodeServiceRequest,
  FrameReassembler,
  MAX_PLAINTEXT_FRAME,
  SERVICE_DAEMON,
  SERVICE_SENTINEL,
  type ProtoHeader,
} from './hatchProto';

export interface SentinelApprovalDecisionOption {
  kind: string;
  label?: string;
  scope?: string;
}

export interface SentinelApprovalItem {
  id: string;
  title: string;
  summary: string;
  file: string;
  size: string;
  expires: string;
  requestedAtMs?: number;
  expiresAtMs?: number;
  messageRevision?: number | string;
  decisionOptions: SentinelApprovalDecisionOption[];
}

const TERMINAL_APPROVAL_STATUSES = new Set([
  'approved',
  'allowed',
  'denied',
  'rejected',
  'timed_out',
  'expired',
  'cancelled',
  'canceled',
  'resolved',
  'decided',
]);

function sanitizeSentinelText(raw: unknown, maxLen = 220): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/[\x00-\x1f\x7f]/g, ' ')
    .replace(/(?:https?:\/\/|blob:|file:\/\/|www\.)\S+/gi, '[链接已省略]')
    .replace(
      /\b(?:authorization|cookie|bearer|password|api[_ -]?key|token)\b|密[码碼]|验证码|驗證碼|密[钥鑰]|金鑰|パスワード|認証コード|秘密鍵/gi,
      '[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function formatSentinelSize(val: unknown): string {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    if (val >= 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(1)} MB`;
    if (val >= 1024) return `${Math.round(val / 1024)} KB`;
    return `${val} B`;
  }
  return sanitizeSentinelText(val, 40);
}

function firstNonEmptyString(...values: unknown[]): string {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
  }
  return '';
}

function asObj(val: unknown): Record<string, unknown> | undefined {
  return val && typeof val === 'object' && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : undefined;
}

function parseSentinelDecisionOptions(record: Record<string, unknown>): SentinelApprovalDecisionOption[] {
  const list = record.decision_options ?? record.options;
  if (!Array.isArray(list) || list.length === 0) {
    return [{ kind: 'allow_once' }, { kind: 'deny' }];
  }
  const out: SentinelApprovalDecisionOption[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === 'string') {
      const kind = entry.trim();
      if (kind && !seen.has(kind)) {
        seen.add(kind);
        out.push({ kind });
      }
      continue;
    }
    const obj = asObj(entry);
    if (!obj) continue;
    const kind = firstNonEmptyString(obj.kind, obj.decision, obj.value, obj.id);
    if (!kind) continue;
    const labelObj = asObj(obj.label);
    const scope = firstNonEmptyString(
      obj.scope,
      obj.always_scope,
      obj.allow_always_scope,
      labelObj?.scope,
      labelObj?.always_scope,
    );
    const label = firstNonEmptyString(obj.label_text, obj.text, obj.title, labelObj?.text);
    const dedupKey = `${kind}:${scope}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({
      kind,
      ...(label ? { label } : {}),
      ...(scope ? { scope } : {}),
    });
  }
  return out.length > 0 ? out : [{ kind: 'allow_once' }, { kind: 'deny' }];
}

function extractRowsFromDisplay(display: Record<string, unknown> | undefined): Array<{ label: string; value: string }> {
  const rows: Array<{ label: string; value: string }> = [];
  if (!display) return rows;
  const previewDoc = asObj(display.request_preview_document);
  const blocks = Array.isArray(previewDoc?.blocks) ? previewDoc!.blocks : [];
  for (const block of blocks) {
    const bObj = asObj(block);
    const bRows = Array.isArray(bObj?.rows) ? bObj!.rows : [];
    for (const r of bRows) {
      const rObj = asObj(r);
      const label = firstNonEmptyString(rObj?.label, rObj?.key, rObj?.name);
      const value = firstNonEmptyString(rObj?.value, rObj?.text);
      if (label && value) rows.push({ label, value });
    }
  }
  const detailRows = Array.isArray(display.detail_rows) ? display.detail_rows : [];
  for (const r of detailRows) {
    const rObj = asObj(r);
    const label = firstNonEmptyString(rObj?.label, rObj?.key, rObj?.name);
    const value = firstNonEmptyString(rObj?.value, rObj?.text);
    if (label && value) rows.push({ label, value });
  }
  return rows;
}

function extractPayloadVariants(payload: Record<string, unknown> | undefined): Record<string, unknown>[] {
  if (!payload) return [];
  const variants: Record<string, unknown>[] = [];
  for (const key of [
    'outgoing_media_payload',
    'connector_payload',
    'network_payload',
    'device_payload',
    'browser_checkout_payload',
    'shopify_checkout_payload',
    'stripe_link_checkout_payload',
  ]) {
    const sub = asObj(payload[key]);
    if (sub) variants.push(sub);
  }
  for (const [key, val] of Object.entries(payload)) {
    if (!key.endsWith('_payload')) continue;
    const sub = asObj(val);
    if (sub && !variants.includes(sub)) variants.push(sub);
  }
  return variants;
}

function normalizeEpochMs(val: unknown): number | undefined {
  const num =
    typeof val === 'number'
      ? val
      : typeof val === 'string' && /^\d{10,13}$/.test(val.trim())
        ? Number(val.trim())
        : NaN;
  if (!Number.isFinite(num) || num <= 0) return undefined;
  // 10 位秒级时间戳自动归一化为毫秒
  return num < 1e11 ? num * 1000 : num;
}

function formatSentinelExpires(val: unknown): string {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    if (val >= 86400 && val % 86400 === 0) return `${val / 86400} 天`;
    if (val >= 3600 && val % 3600 === 0) return `${val / 3600} 小时`;
    if (val >= 60) return `${Math.round(val / 60)} 分钟`;
    return `${val} 秒`;
  }
  return sanitizeSentinelText(val, 60);
}

function collectRawPendingApprovalRecords(raw: unknown): Record<string, unknown>[] {
  const out: Record<string, unknown>[] = [];
  const visit = (node: unknown, depth: number): void => {
    if (depth > 5 || node == null) return;
    if (Array.isArray(node)) {
      for (const entry of node) {
        const wrapped = asObj(entry);
        const rec = asObj(wrapped?.approval) ?? wrapped;
        if (rec) out.push(rec);
      }
      return;
    }
    const obj = asObj(node);
    if (!obj) return;
    let foundContainer = false;
    for (const key of ['pending_approvals', 'pending', 'approvals', 'items', 'result', 'data']) {
      if (obj[key] !== undefined && obj[key] !== null) {
        foundContainer = true;
        visit(obj[key], depth + 1);
      }
    }
    if (!foundContainer) {
      const rec = asObj(obj.approval) ?? obj;
      if (firstNonEmptyString(rec.approval_id, rec.id)) {
        out.push(rec);
      }
    }
  };
  visit(raw, 0);
  return out;
}

const FILE_ROW_LABEL_RE =
  /^(?:file|filename|file\s*name|文件|文件名|檔案|檔名|ファイル|ファイル名|파일|파일명|datei|dateiname|fichier|archivo|arquivo|файл)$/i;
const SIZE_ROW_LABEL_RE =
  /^(?:size|file\s*size|大小|尺寸|檔案大小|サイズ|ファイルサイズ|크기|파일\s*크기|größe|groesse|taille|tamaño|tamanho|dimensione|размер)$/i;
const EXPIRES_ROW_LABEL_RE =
  /^(?:expires?|expiry|expiration|ttl|有效期|有效期限|到期|有効期限|期限|만료|유효기간|ablauf|gültig|caducidad|expira|validade|scadenza|срок)$/i;

/**
 * 解析 Sentinel GET /approvals 或 approvals.snapshot 中的活跃待审批列表（兼容嵌套包裹、多语言字段与 outgoing_media_payload）。
 */
export function parseSentinelApprovalsResponse(raw: unknown, nowMs = Date.now()): SentinelApprovalItem[] {
  const rawList = collectRawPendingApprovalRecords(raw);
  if (rawList.length === 0) return [];

  const latestById = new Map<string, { stamp: number; order: number; rec: Record<string, unknown> }>();
  let order = 0;
  for (const rec of rawList) {
    const id = firstNonEmptyString(rec.approval_id, rec.id);
    if (!id || !/^[^\x00-\x1f\x7f\s]{1,160}$/.test(id)) continue;
    const stamp = normalizeEpochMs(rec.requested_at_ms) ?? 0;
    const existing = latestById.get(id);
    if (!existing || stamp >= existing.stamp) {
      latestById.set(id, { stamp, order: existing ? existing.order : order++, rec });
    }
  }

  const out: SentinelApprovalItem[] = [];
  const ordered = [...latestById.values()].sort((a, b) => {
    const aKey = a.stamp > 0 ? a.stamp : Number.MAX_SAFE_INTEGER;
    const bKey = b.stamp > 0 ? b.stamp : Number.MAX_SAFE_INTEGER;
    return aKey - bKey || a.order - b.order;
  });
  for (const { rec } of ordered) {
    const status = firstNonEmptyString(rec.status).toLowerCase();
    if (status && TERMINAL_APPROVAL_STATUSES.has(status)) continue;
    if (!status && (firstNonEmptyString(rec.decision) || rec.decided_at_ms)) continue;
    const expiresAtMs =
      normalizeEpochMs(rec.request_expires_at_ms) ?? normalizeEpochMs(rec.expires_at_ms);
    // 仅当服务端明确已过期且超出 5 分钟时钟宽限（或未显式标为 pending）时才在本地过滤
    if (expiresAtMs !== undefined && expiresAtMs <= nowMs && (status !== 'pending' || nowMs - expiresAtMs > 300_000)) {
      continue;
    }

    const id = firstNonEmptyString(rec.approval_id, rec.id);
    const display = asObj(rec.display);
    const question = asObj(display?.permission_question) ?? asObj(rec.permission_question);
    const payload = asObj(rec.payload);
    const variants = extractPayloadVariants(payload);
    const args = asObj(rec.args) ?? asObj(payload?.args);
    const rows = extractRowsFromDisplay(display);

    const rowMatch = (re: RegExp) => rows.find((r) => re.test(r.label))?.value ?? '';
    const variantStr = (...keys: string[]) => {
      for (const v of variants) {
        for (const k of keys) {
          const s = firstNonEmptyString(v[k]);
          if (s) return s;
        }
      }
      return '';
    };
    const variantVal = (...keys: string[]): unknown => {
      for (const v of variants) {
        for (const k of keys) {
          if (v[k] !== undefined && v[k] !== null && v[k] !== '') return v[k];
        }
      }
      return undefined;
    };

    const rawFile = firstNonEmptyString(
      rowMatch(FILE_ROW_LABEL_RE),
      variantStr('filename', 'file_name', 'file', 'path', 'name'),
      rec.file,
      rec.filename,
      rec.file_name,
      rec.path,
      args?.file,
      args?.filename,
      args?.path,
      payload?.file,
      payload?.filename,
      payload?.path,
    );
    const rawTitle = firstNonEmptyString(
      question?.text,
      question?.title,
      display?.title,
      rec.summary_title,
      display?.action_description,
      rec.action_description,
      display?.action_label,
      rec.action_label,
      display?.display_name,
      rec.display_name,
      rec.title,
    );
    const rawSummary = firstNonEmptyString(
      display?.purpose_summary,
      display?.short_explanation,
      display?.rich_explanation,
      display?.reason,
      rec.purpose_summary,
      rec.short_explanation,
      display?.scope_summary,
      rec.description,
      rec.reason,
    );
    const rawSize =
      rowMatch(SIZE_ROW_LABEL_RE) ||
      variantVal('size_bytes', 'file_size', 'size', 'bytes') ||
      rec.size ||
      rec.file_size ||
      rec.bytes ||
      args?.size ||
      payload?.size;
    const rawExpires =
      rowMatch(EXPIRES_ROW_LABEL_RE) ||
      variantVal('expires', 'expires_in', 'expiry', 'ttl', 'expires_in_seconds', 'ttl_seconds') ||
      rec.expires ||
      rec.expires_in ||
      rec.expiry ||
      rec.ttl ||
      args?.expires ||
      args?.expires_in;

    const extractedFilenameFromText =
      `${rawTitle} ${rawSummary}`.match(
        /(?:^|[\s「“"'：:])([\p{L}\d_.()-]{1,160}\.(?:mp4|webm|mov|mkv|png|jpe?g|webp|avif|gif|wav|mp3|m4a|ogg|flac|aac|pdf|zip|json|txt|srt))/iu,
      )?.[1] ?? '';

    const normalizedFileRaw = rawFile
      ? rawFile.includes('/') ? rawFile.split('/').pop()! : rawFile
      : extractedFilenameFromText;

    const title = sanitizeSentinelText(rawTitle, 180) || 'Muse 授权确认';
    const summary = sanitizeSentinelText(rawSummary, 220);
    const file = sanitizeSentinelText(normalizedFileRaw, 180) || title;
    const size = formatSentinelSize(rawSize);
    const expires = formatSentinelExpires(rawExpires);
    const requestedAtMs = normalizeEpochMs(rec.requested_at_ms);
    const messageRevision =
      typeof rec.message_revision === 'number' || typeof rec.message_revision === 'string'
        ? rec.message_revision
        : undefined;

    out.push({
      id,
      title,
      summary,
      file,
      size,
      expires,
      ...(requestedAtMs !== undefined ? { requestedAtMs } : {}),
      ...(expiresAtMs !== undefined ? { expiresAtMs } : {}),
      ...(messageRevision !== undefined ? { messageRevision } : {}),
      decisionOptions: parseSentinelDecisionOptions(rec),
    });
  }
  return out;
}

const NOISE_PROTOCOL_NAME = Buffer.from('Noise_XX_25519_AESGCM_SHA256', 'ascii');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');

export const ONE_TAP_COOKIE = '__Host-hatch_one_tap';
export const DEVICE_COOKIE = 'hatch_native_auth_device';
const SESS_RENEW_THRESHOLD_SEC = 15 * 86400;
const DEVICE_RENEW_THRESHOLD_SEC = 15 * 86400;
const ONETAP_RENEW_THRESHOLD_SEC = 30 * 86400;

export const EPHEMERAL_AUTH_COOKIES = new Set<string>([
  'hatch_native_auth_csrf',
  'hatch_native_auth_state',
  'hatch_native_auth_temp',
  'hatch_native_auth_save_login',
  'hatch_native_auth_provider_sso',
  'hatch_native_auth_provider_disclosure',
  'hatch_native_auth_provider_completion',
  'oauth_csrf_token',
  'hatch_post_login_oauth_url',
]);

export class MuseProtocolAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuseProtocolAuthError';
  }
}

export class MuseProtocolProxyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuseProtocolProxyError';
  }
}

export class MuseProtocolRateLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuseProtocolRateLimitError';
  }
}

export class MuseCvmUnsupportedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MuseCvmUnsupportedError';
  }
}

export class MuseProtocolError extends Error {
  /** false 表示本地 Noise 请求分片尚未全部写出，服务端不可能收到完整请求 */
  readonly framesSentComplete?: boolean;
  constructor(message: string, opts?: { framesSentComplete?: boolean }) {
    super(message);
    this.name = 'MuseProtocolError';
    if (opts?.framesSentComplete !== undefined) {
      this.framesSentComplete = opts.framesSentComplete;
    }
  }
}

function sha256(data: Buffer): Buffer {
  return crypto.createHash('sha256').update(data).digest();
}

function hmacSha256(key: Buffer, data: Buffer): Buffer {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function hkdf2(chainingKey: Buffer, ikm: Buffer): [Buffer, Buffer] {
  const prk = hmacSha256(chainingKey, ikm);
  const t1 = hmacSha256(prk, Buffer.from([0x01]));
  const t2 = hmacSha256(prk, Buffer.concat([t1, Buffer.from([0x02])]));
  return [t1, t2];
}

function generateX25519Keypair(): { privateKey: crypto.KeyObject; publicRaw: Buffer } {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('x25519');
  const spki = publicKey.export({ type: 'spki', format: 'der' });
  return { privateKey, publicRaw: Buffer.from(spki.subarray(spki.length - 32)) };
}

function x25519Dh(privateKey: crypto.KeyObject, peerPublicRaw: Buffer): Buffer {
  if (peerPublicRaw.length !== 32) {
    throw new MuseProtocolError('Invalid X25519 public key length');
  }
  const peerPub = crypto.createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, peerPublicRaw]),
    type: 'spki',
    format: 'der',
  });
  const shared = crypto.diffieHellman({ privateKey, publicKey: peerPub });
  if (shared.every((b) => b === 0)) {
    throw new MuseProtocolError('All-zero X25519 DH shared secret');
  }
  return shared;
}

export class NoiseCipherState {
  private nonceCounter = 0n;

  constructor(private readonly key: Buffer | null = null) {}

  private nextNonce(): Buffer {
    const nonce = Buffer.alloc(12, 0);
    nonce.writeBigUInt64BE(this.nonceCounter, 4);
    this.nonceCounter += 1n;
    return nonce;
  }

  encrypt(ad: Buffer, plaintext: Buffer): Buffer {
    if (!this.key) return plaintext;
    const cipher = crypto.createCipheriv('aes-256-gcm', this.key, this.nextNonce());
    if (ad.length > 0) cipher.setAAD(ad);
    const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
    const tag = cipher.getAuthTag();
    return Buffer.concat([enc, tag]);
  }

  decrypt(ad: Buffer, ciphertext: Buffer): Buffer {
    if (!this.key) return ciphertext;
    if (ciphertext.length < 16) {
      throw new MuseProtocolError('Ciphertext shorter than GCM auth tag');
    }
    const body = ciphertext.subarray(0, ciphertext.length - 16);
    const tag = ciphertext.subarray(ciphertext.length - 16);
    const decipher = crypto.createDecipheriv('aes-256-gcm', this.key, this.nextNonce());
    if (ad.length > 0) decipher.setAAD(ad);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  }
}

export class NoiseSymmetricState {
  private ck: Buffer;
  private h: Buffer;
  private cipher: NoiseCipherState;

  constructor() {
    const init = Buffer.alloc(32, 0);
    NOISE_PROTOCOL_NAME.copy(init, 0, 0, Math.min(32, NOISE_PROTOCOL_NAME.length));
    this.ck = init;
    this.h = Buffer.from(init);
    this.cipher = new NoiseCipherState(null);
    // 空 prologue，与 muse.ai 前端一致
    this.mixHash(Buffer.alloc(0));
  }

  mixHash(value: Buffer): void {
    this.h = sha256(Buffer.concat([this.h, value]));
  }

  mixKey(ikm: Buffer): void {
    const [nextCk, nextKey] = hkdf2(this.ck, ikm);
    this.ck = nextCk;
    this.cipher = new NoiseCipherState(nextKey);
  }

  encryptAndHash(plaintext: Buffer): Buffer {
    const ct = this.cipher.encrypt(this.h, plaintext);
    this.mixHash(ct);
    return ct;
  }

  decryptAndHash(ciphertext: Buffer): Buffer {
    const pt = this.cipher.decrypt(this.h, ciphertext);
    this.mixHash(ciphertext);
    return pt;
  }

  split(): [NoiseCipherState, NoiseCipherState] {
    const [k1, k2] = hkdf2(this.ck, Buffer.alloc(0));
    return [new NoiseCipherState(k1), new NoiseCipherState(k2)];
  }
}

export class NoiseXXInitiator {
  private readonly state = new NoiseSymmetricState();
  private ephemeral: { privateKey: crypto.KeyObject; publicRaw: Buffer } | null = null;
  private remoteEphemeral: Buffer | null = null;
  public readonly clientNonce = crypto.randomBytes(32);

  writeMsg1(): Buffer {
    this.ephemeral = generateX25519Keypair();
    this.state.mixHash(this.ephemeral.publicRaw);
    const payload = Buffer.concat([Buffer.from([0x0a, 0x20]), this.clientNonce]);
    return Buffer.concat([this.ephemeral.publicRaw, this.state.encryptAndHash(payload)]);
  }

  readMsg2(message: Buffer): Buffer {
    if (!this.ephemeral || message.length < 96) {
      throw new MuseProtocolError('Invalid Noise message 2');
    }
    this.remoteEphemeral = Buffer.from(message.subarray(0, 32));
    this.state.mixHash(this.remoteEphemeral);
    this.state.mixKey(x25519Dh(this.ephemeral.privateKey, this.remoteEphemeral));
    const remoteStatic = this.state.decryptAndHash(message.subarray(32, 80));
    this.state.mixKey(x25519Dh(this.ephemeral.privateKey, remoteStatic));
    return this.state.decryptAndHash(message.subarray(80));
  }

  writeMsg3(payload: Buffer = Buffer.alloc(0)): Buffer {
    if (!this.remoteEphemeral) {
      throw new MuseProtocolError('Missing remote ephemeral key before msg3');
    }
    const staticKey = generateX25519Keypair();
    const encStatic = this.state.encryptAndHash(staticKey.publicRaw);
    this.state.mixKey(x25519Dh(staticKey.privateKey, this.remoteEphemeral));
    return Buffer.concat([encStatic, this.state.encryptAndHash(payload)]);
  }

  split(): [NoiseCipherState, NoiseCipherState] {
    return this.state.split();
  }
}

export interface ProtocolHttpRequest {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface ProtocolHttpResponse {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  body: Buffer;
}

export type ProtocolHttpTransport = (req: ProtocolHttpRequest) => Promise<ProtocolHttpResponse>;

function openTunnelSocket(opts: {
  targetHost: string;
  targetPort: number;
  useTls: boolean;
  localProxyPort: number | null;
  localProxyHost?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
}): Promise<net.Socket | tls.TLSSocket> {
  return new Promise((resolve, reject) => {
    if (opts.signal?.aborted) {
      reject(new MuseProtocolError('连接已取消'));
      return;
    }

    let settled = false;
    let activeSocket: net.Socket | tls.TLSSocket | null = null;
    let connectReq: http.ClientRequest | null = null;

    const timer = setTimeout(() => {
      finishError(new MuseProtocolProxyError('建立代理连接超时'));
    }, opts.timeoutMs);

    const onAbort = () => finishError(new MuseProtocolError('连接已取消'));
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    const cleanup = () => {
      clearTimeout(timer);
      opts.signal?.removeEventListener('abort', onAbort);
    };

    const finishError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      connectReq?.destroy();
      activeSocket?.destroy();
      reject(err);
    };

    const wrapTlsIfNeeded = (rawSock: net.Socket) => {
      activeSocket = rawSock;
      if (!opts.useTls) {
        settled = true;
        cleanup();
        resolve(rawSock);
        return;
      }
      const tlsSock = tls.connect(
        {
          socket: rawSock,
          ...(net.isIP(opts.targetHost) === 0 ? { servername: opts.targetHost } : {}),
          ALPNProtocols: ['http/1.1'],
          ...opts.tlsOptions,
        },
        () => {
          if (settled) {
            tlsSock.destroy();
            return;
          }
          settled = true;
          cleanup();
          resolve(tlsSock);
        },
      );
      activeSocket = tlsSock;
      tlsSock.once('error', (err) => finishError(new MuseProtocolProxyError(`TLS 握手失败: ${err.message}`)));
    };

    if (opts.localProxyPort !== null) {
      connectReq = http.request({
        host: opts.localProxyHost || '127.0.0.1',
        port: opts.localProxyPort,
        method: 'CONNECT',
        path: `${opts.targetHost}:${opts.targetPort}`,
      });
      connectReq.on('connect', (res, socket, head) => {
        if (settled) {
          socket.destroy();
          return;
        }
        if (res.statusCode !== 200) {
          socket.destroy();
          finishError(new MuseProtocolProxyError(`账号代理隧道失败 (HTTP ${res.statusCode})`));
          return;
        }
        if (head && head.length > 0) {
          socket.unshift(head);
        }
        wrapTlsIfNeeded(socket);
      });
      connectReq.on('error', (err) => finishError(new MuseProtocolProxyError(`账号代理不可达: ${err.message}`)));
      connectReq.end();
    } else {
      const sock = net.connect(opts.targetPort, opts.targetHost, () => {
        if (settled) {
          sock.destroy();
          return;
        }
        wrapTlsIfNeeded(sock);
      });
      activeSocket = sock;
      sock.once('error', (err) => finishError(new MuseProtocolError(`网络连接失败: ${err.message}`)));
    }
  });
}

function decodeHttpBody(raw: Buffer, contentEncoding: string | string[] | undefined): Buffer {
  const enc = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding || '')
    .trim()
    .toLowerCase();
  if (!enc || enc === 'identity') return raw;
  if (enc === 'gzip' || enc === 'x-gzip') return zlib.gunzipSync(raw);
  if (enc === 'deflate') return zlib.inflateSync(raw);
  if (enc === 'br') return zlib.brotliDecompressSync(raw);
  return raw;
}

export function createProxiedHttpTransport(
  localProxyPort: number | null,
  requireProxy: boolean,
  signal?: AbortSignal,
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>,
  localProxyHost = '127.0.0.1',
): ProtocolHttpTransport {
  return async (req) => {
    if (requireProxy && localProxyPort === null) {
      throw new MuseProtocolProxyError('账号独立代理未就绪，已阻断直连');
    }
    const parsed = new URL(req.url);
    const isHttps = parsed.protocol === 'https:';
    const targetPort = parsed.port ? Number(parsed.port) : isHttps ? 443 : 80;
    const timeoutMs = req.timeoutMs ?? 20_000;

    let tunnelSocket: net.Socket | tls.TLSSocket | undefined;
    if (localProxyPort !== null) {
      tunnelSocket = await openTunnelSocket({
        targetHost: parsed.hostname,
        targetPort,
        useTls: isHttps,
        localProxyPort,
        localProxyHost,
        timeoutMs,
        signal,
        tlsOptions,
      });
    }

    return new Promise<ProtocolHttpResponse>((resolve, reject) => {
      let done = false;
      const bodyBuf = req.body !== undefined ? Buffer.from(req.body, 'utf8') : undefined;
      const headers: Record<string, string> = { ...req.headers };
      if (!headers.Host && !headers.host) {
        headers.Host = parsed.host;
      }
      if (!headers['Accept-Encoding'] && !headers['accept-encoding']) {
        headers['Accept-Encoding'] = 'identity';
      }
      if (bodyBuf !== undefined && !headers['Content-Length']) {
        headers['Content-Length'] = String(bodyBuf.length);
      }

      // 关键：当已建立代理隧道（含 TLS）时，必须通过单次自定义 http.Agent 绑定 tunnelSocket，
      // 不可传给 https.request({ agent: false, createConnection })，否则 Node.js 会忽略 createConnection 并直连目标！
      let clientReq: http.ClientRequest;
      if (tunnelSocket) {
        const sock = tunnelSocket;
        const singleUseAgent = new http.Agent({ keepAlive: false });
        (singleUseAgent as unknown as { createConnection: () => net.Socket | tls.TLSSocket }).createConnection =
          () => sock;
        clientReq = http.request(
          {
            hostname: parsed.hostname,
            port: targetPort,
            path: parsed.pathname + parsed.search,
            method: req.method,
            headers,
            timeout: timeoutMs,
            agent: singleUseAgent,
          },
          onResponse,
        );
      } else {
        const lib = isHttps ? https : http;
        clientReq = lib.request(
          {
            hostname: parsed.hostname,
            port: targetPort,
            path: parsed.pathname + parsed.search,
            method: req.method,
            headers,
            timeout: timeoutMs,
            agent: false,
            ...(isHttps && tlsOptions ? tlsOptions : {}),
          },
          onResponse,
        );
      }

      function onResponse(res: http.IncomingMessage) {
        const chunks: Buffer[] = [];
        let total = 0;
        const failRes = (err: Error) => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          clientReq.destroy();
          tunnelSocket?.destroy();
          reject(
            localProxyPort !== null
              ? new MuseProtocolProxyError(`代理响应中断: ${err.message}`)
              : new MuseProtocolError(`HTTP 响应中断: ${err.message}`),
          );
        };
        res.on('error', failRes);
        res.on('close', () => {
          if (!done && !res.complete) {
            failRes(new Error('连接在响应体传输完成前断开'));
          }
        });
        res.on('data', (chunk: Buffer) => {
          total += chunk.length;
          if (total > 8 * 1024 * 1024) {
            if (!done) {
              done = true;
              signal?.removeEventListener('abort', onAbort);
              clientReq.destroy();
              tunnelSocket?.destroy();
              reject(new MuseProtocolError('HTTP 响应体过大'));
            }
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          if (done) return;
          done = true;
          signal?.removeEventListener('abort', onAbort);
          try {
            const decoded = decodeHttpBody(Buffer.concat(chunks), res.headers['content-encoding']);
            resolve({
              status: res.statusCode ?? 0,
              headers: res.headers,
              body: decoded,
            });
          } catch (err) {
            reject(
              new MuseProtocolError(
                `HTTP 响应解压失败: ${err instanceof Error ? err.message : String(err)}`,
              ),
            );
          }
        });
      }

      const onAbort = () => {
        if (done) return;
        done = true;
        clientReq.destroy();
        tunnelSocket?.destroy();
        reject(new MuseProtocolError('HTTP 请求已取消'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });

      clientReq.on('timeout', () => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        clientReq.destroy();
        tunnelSocket?.destroy();
        reject(
          localProxyPort !== null
            ? new MuseProtocolProxyError('通过账号代理请求超时')
            : new MuseProtocolError('HTTP 请求超时'),
        );
      });

      clientReq.on('error', (err) => {
        if (done) return;
        done = true;
        signal?.removeEventListener('abort', onAbort);
        tunnelSocket?.destroy();
        reject(
          localProxyPort !== null
            ? new MuseProtocolProxyError(`代理请求失败: ${err.message}`)
            : new MuseProtocolError(`网络请求失败: ${err.message}`),
        );
      });

      if (bodyBuf) clientReq.write(bodyBuf);
      clientReq.end();
    });
  };
}

/**
 * 极简 RFC 6455 二进制 WebSocket 客户端（原生支持通过本地 mihomo HTTP CONNECT 隧道直连 wss://）。
 */
export class ProxyWebSocket {
  private buffer = Buffer.alloc(0);
  private fragOpcode = 0;
  private fragParts: Buffer[] = [];
  private closed = false;
  private closeError: Error | undefined;
  private binaryListener: ((frame: Buffer) => void) | null = null;
  private closeListener: ((err?: Error) => void) | null = null;
  private readonly queuedFrames: Buffer[] = [];
  private readonly frameWaiters: Array<{
    resolve: (buf: Buffer) => void;
    reject: (err: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];

  private constructor(
    private readonly socket: net.Socket | tls.TLSSocket,
    initialData: Buffer,
  ) {
    socket.on('data', (chunk: Buffer) => this.handleData(chunk));
    socket.on('error', (err) => this.handleClose(err));
    socket.on('close', () => this.handleClose());
    if (initialData.length > 0) {
      this.handleData(initialData);
    }
  }

  static async connect(opts: {
    url: string;
    localProxyPort: number | null;
    localProxyHost?: string;
    headers?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
  }): Promise<ProxyWebSocket> {
    const parsed = new URL(opts.url);
    const useTls = parsed.protocol === 'wss:';
    const targetPort = parsed.port ? Number(parsed.port) : useTls ? 443 : 80;
    const timeoutMs = opts.timeoutMs ?? 25_000;

    const socket = await openTunnelSocket({
      targetHost: parsed.hostname,
      targetPort,
      useTls,
      localProxyPort: opts.localProxyPort,
      localProxyHost: opts.localProxyHost,
      timeoutMs,
      signal: opts.signal,
      tlsOptions: opts.tlsOptions,
    });

    const wsKey = crypto.randomBytes(16).toString('base64');
    const expectedAccept = crypto
      .createHash('sha1')
      .update(`${wsKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
      .digest('base64');

    const hostHeader = parsed.port ? `${parsed.hostname}:${parsed.port}` : parsed.hostname;
    const lines = [
      `GET ${parsed.pathname}${parsed.search} HTTP/1.1`,
      `Host: ${hostHeader}`,
      'Upgrade: websocket',
      'Connection: Upgrade',
      `Sec-WebSocket-Key: ${wsKey}`,
      'Sec-WebSocket-Version: 13',
    ];
    for (const [k, v] of Object.entries(opts.headers ?? {})) {
      lines.push(`${k}: ${v}`);
    }
    lines.push('', '');

    return new Promise<ProxyWebSocket>((resolve, reject) => {
      let settled = false;
      let headerBuf = Buffer.alloc(0);

      const timer = setTimeout(() => {
        finishErr(new MuseProtocolError('WebSocket 升级超时'));
      }, timeoutMs);

      const onAbort = () => finishErr(new MuseProtocolError('WebSocket 连接已取消'));
      opts.signal?.addEventListener('abort', onAbort, { once: true });

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        socket.removeListener('data', onUpgradeData);
        socket.removeListener('error', onUpgradeErr);
        socket.removeListener('close', onUpgradeClose);
        socket.destroy();
        reject(err);
      };

      const onUpgradeErr = (err: Error) => finishErr(new MuseProtocolError(`WebSocket 握手失败: ${err.message}`));
      const onUpgradeClose = () => finishErr(new MuseProtocolError('WebSocket 握手期间连接关闭'));

      const onUpgradeData = (chunk: Buffer) => {
        headerBuf = Buffer.concat([headerBuf, chunk]);
        const sepIdx = headerBuf.indexOf('\r\n\r\n');
        if (sepIdx === -1) {
          if (headerBuf.length > 32_768) finishErr(new MuseProtocolError('WebSocket 握手头过大'));
          return;
        }
        const headStr = headerBuf.subarray(0, sepIdx).toString('latin1');
        const rest = Buffer.from(headerBuf.subarray(sepIdx + 4));
        const headLines = headStr.split('\r\n');
        const statusLine = headLines[0] ?? '';
        if (!/^HTTP\/1\.1\s+101\b/.test(statusLine)) {
          if (/^HTTP\/1\.1\s+429\b/.test(statusLine)) {
            finishErr(new MuseProtocolRateLimitError(`WebSocket 升级限流 (${statusLine})`));
            return;
          }
          finishErr(new MuseProtocolError(`WebSocket 升级被拒 (${statusLine})`));
          return;
        }
        const respHeaders: Record<string, string> = {};
        for (const line of headLines.slice(1)) {
          const idx = line.indexOf(':');
          if (idx > 0) {
            respHeaders[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
          }
        }
        if (respHeaders['sec-websocket-accept'] !== expectedAccept) {
          finishErr(new MuseProtocolError('WebSocket Sec-WebSocket-Accept 校验失败'));
          return;
        }
        settled = true;
        clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
        socket.removeListener('data', onUpgradeData);
        socket.removeListener('error', onUpgradeErr);
        socket.removeListener('close', onUpgradeClose);
        resolve(new ProxyWebSocket(socket, rest));
      };

      socket.on('data', onUpgradeData);
      socket.once('error', onUpgradeErr);
      socket.once('close', onUpgradeClose);
      socket.write(lines.join('\r\n'));
    });
  }

  onBinary(handler: (frame: Buffer) => void): void {
    this.binaryListener = handler;
    while (this.queuedFrames.length > 0) {
      const next = this.queuedFrames.shift()!;
      handler(next);
    }
  }

  onClose(handler: (err?: Error) => void): void {
    this.closeListener = handler;
    if (this.closed) {
      queueMicrotask(() => handler(this.closeError));
    }
  }

  nextBinary(timeoutMs = 25_000): Promise<Buffer> {
    if (this.queuedFrames.length > 0) {
      return Promise.resolve(this.queuedFrames.shift()!);
    }
    if (this.closed) {
      return Promise.reject(new MuseProtocolError('WebSocket 已关闭'));
    }
    return new Promise<Buffer>((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.frameWaiters.findIndex((w) => w.resolve === resolve);
        if (idx >= 0) this.frameWaiters.splice(idx, 1);
        reject(new MuseProtocolError('等待 WebSocket 帧超时'));
      }, timeoutMs);
      this.frameWaiters.push({ resolve, reject, timer });
    });
  }

  private writeClientFrame(opcode: number, payload: Buffer): Promise<void> {
    if (this.closed) return Promise.reject(new MuseProtocolError('WebSocket 已关闭'));
    const mask = crypto.randomBytes(4);
    const len = payload.length;
    let header: Buffer;
    if (len < 126) {
      header = Buffer.alloc(6);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | len;
      mask.copy(header, 2);
    } else if (len < 65_536) {
      header = Buffer.alloc(8);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | 126;
      header.writeUInt16BE(len, 2);
      mask.copy(header, 4);
    } else {
      header = Buffer.alloc(14);
      header[0] = 0x80 | (opcode & 0x0f);
      header[1] = 0x80 | 127;
      header.writeBigUInt64BE(BigInt(len), 2);
      mask.copy(header, 10);
    }
    const masked = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) {
      masked[i] = payload[i]! ^ mask[i & 3]!;
    }
    return new Promise<void>((resolve, reject) => {
      this.socket.write(Buffer.concat([header, masked]), (err) => {
        if (err) reject(new MuseProtocolError(`WebSocket 发送失败: ${err.message}`));
        else resolve();
      });
    });
  }

  sendBinary(payload: Buffer): Promise<void> {
    return this.writeClientFrame(0x2, payload);
  }

  close(): void {
    if (this.closed) return;
    try {
      void this.writeClientFrame(0x8, Buffer.alloc(0)).catch(() => {});
    } catch {
      // ignore
    }
    this.handleClose();
    this.socket.destroy();
  }

  private emitBinary(frame: Buffer): void {
    const waiter = this.frameWaiters.shift();
    if (waiter) {
      clearTimeout(waiter.timer);
      waiter.resolve(frame);
      return;
    }
    if (this.binaryListener) {
      this.binaryListener(frame);
    } else {
      this.queuedFrames.push(frame);
    }
  }

  private handleClose(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.closeError = err;
    const error = err ?? new MuseProtocolError('Noise WebSocket 连接已关闭');
    while (this.frameWaiters.length > 0) {
      const w = this.frameWaiters.shift()!;
      clearTimeout(w.timer);
      w.reject(error);
    }
    this.closeListener?.(err);
  }

  private handleData(chunk: Buffer): void {
    this.buffer = Buffer.concat([this.buffer, chunk]);
    while (this.buffer.length >= 2) {
      const b0 = this.buffer[0]!;
      const b1 = this.buffer[1]!;
      const fin = (b0 & 0x80) !== 0;
      const opcode = b0 & 0x0f;
      const masked = (b1 & 0x80) !== 0;
      let len = b1 & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (this.buffer.length < 4) return;
        len = this.buffer.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (this.buffer.length < 10) return;
        const bigLen = this.buffer.readBigUInt64BE(2);
        if (bigLen > 8_388_608n) {
          this.handleClose(new MuseProtocolError('WebSocket 帧超出最大限制'));
          this.socket.destroy();
          return;
        }
        len = Number(bigLen);
        offset = 10;
      }
      const need = offset + (masked ? 4 : 0) + len;
      if (this.buffer.length < need) return;
      const mask = masked ? this.buffer.subarray(offset, offset + 4) : null;
      const payload = Buffer.from(this.buffer.subarray(offset + (masked ? 4 : 0), need));
      this.buffer = this.buffer.subarray(need);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i]! ^= mask[i & 3]!;
      }

      if (opcode === 0x9) {
        void this.writeClientFrame(0xa, payload).catch(() => {});
        continue;
      }
      if (opcode === 0xa) continue;
      if (opcode === 0x8) {
        this.handleClose();
        this.socket.destroy();
        return;
      }

      if (opcode !== 0x0) {
        this.fragOpcode = opcode;
        this.fragParts = [payload];
      } else {
        this.fragParts.push(payload);
      }

      if (fin) {
        const full = this.fragParts.length === 1 ? this.fragParts[0]! : Buffer.concat(this.fragParts);
        const resolvedOpcode = this.fragOpcode;
        this.fragOpcode = 0;
        this.fragParts = [];
        if (resolvedOpcode === 0x2) {
          this.emitBinary(full);
        } else if (resolvedOpcode === 0x1) {
          this.handleClose(new MuseProtocolError('收到非预期文本 WebSocket 帧'));
          this.socket.destroy();
          return;
        }
      }
    }
  }
}

const MIME_TO_EXT: Record<string, string> = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
};

export function sanitizeUploadRemotePath(
  filename: string,
  mime: string,
  suffixHex = crypto.randomBytes(4).toString('hex'),
): string {
  const rawBase = path.posix.basename(filename.replace(/\\/g, '/'));
  const rawExt = path.posix.extname(rawBase).toLowerCase();
  const validExt = /^\.[a-z0-9]{1,8}$/.test(rawExt) ? rawExt : '';
  const mimeBase = mime.split(';')[0]!.trim().toLowerCase();
  const ext = validExt || MIME_TO_EXT[mimeBase] || '.bin';
  const rawStem = validExt ? rawBase.slice(0, -validExt.length) : rawBase;
  const stem =
    rawStem
      .replace(/[^A-Za-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48) || 'ref';
  return `workspace/user/files/${stem}_0_${suffixHex}${ext}`;
}

function safeParseJsonObject(raw: Buffer, label: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw.toString('utf8') || '{}');
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    throw new MuseProtocolError(`${label} 返回无效 JSON 对象`);
  } catch (err) {
    if (err instanceof MuseProtocolError) throw err;
    throw new MuseProtocolError(`${label} 返回非 JSON 响应`);
  }
}

export function cleanAuthCookies(
  cookies: Record<string, string>,
  cookiesExp: Record<string, number> = {},
): { cookies: Record<string, string>; cookiesExp: Record<string, number> } {
  const cleanCk: Record<string, string> = {};
  const cleanExp: Record<string, number> = {};
  for (const [k, v] of Object.entries(cookies)) {
    if (v && !EPHEMERAL_AUTH_COOKIES.has(k)) cleanCk[k] = v;
  }
  for (const [k, v] of Object.entries(cookiesExp)) {
    if (Number.isFinite(v) && v > 0 && !EPHEMERAL_AUTH_COOKIES.has(k)) {
      cleanExp[k] = Math.floor(v);
    }
  }
  return { cookies: cleanCk, cookiesExp: cleanExp };
}

export function needsOneTapRenewal(
  cookies: Record<string, string>,
  cookiesExp: Record<string, number> = {},
  nowSec = Math.floor(Date.now() / 1000),
): boolean {
  if (!cookies[ONE_TAP_COOKIE]) return false;
  const otExp = cookiesExp[ONE_TAP_COOKIE];
  if (otExp && otExp <= nowSec) return false;
  if (!cookies.hatch_sess) return true;
  const sessExp = cookiesExp.hatch_sess;
  if (sessExp && sessExp - nowSec < SESS_RENEW_THRESHOLD_SEC) return true;
  const devExp = cookiesExp[DEVICE_COOKIE];
  if (cookies[DEVICE_COOKIE] && devExp && devExp - nowSec < DEVICE_RENEW_THRESHOLD_SEC) return true;
  if (otExp && otExp - nowSec < ONETAP_RENEW_THRESHOLD_SEC) return true;
  return false;
}

export function parseSetCookieHeaders(
  setCookieHeader: string | string[] | undefined,
  nowSec = Math.floor(Date.now() / 1000),
): { cookies: Record<string, string>; cookiesExp: Record<string, number> } {
  const list = Array.isArray(setCookieHeader)
    ? setCookieHeader
    : setCookieHeader
      ? [setCookieHeader]
      : [];
  const cookies: Record<string, string> = {};
  const cookiesExp: Record<string, number> = {};

  for (const raw of list) {
    const parts = raw.split(';').map((s) => s.trim());
    const first = parts[0];
    if (!first) continue;
    const eq = first.indexOf('=');
    if (eq <= 0) continue;
    const name = first.slice(0, eq).trim();
    const val = first.slice(eq + 1).trim();
    if (!name || !val) continue;

    let deleted = false;
    let expSec: number | undefined;
    for (const attr of parts.slice(1)) {
      const idx = attr.indexOf('=');
      if (idx <= 0) continue;
      const ak = attr.slice(0, idx).trim().toLowerCase();
      const av = attr.slice(idx + 1).trim();
      if (ak === 'max-age') {
        const secs = Number(av);
        if (Number.isFinite(secs)) {
          if (secs <= 0) deleted = true;
          else expSec = nowSec + Math.floor(secs);
        }
      } else if (ak === 'expires' && expSec === undefined) {
        const parsedMs = Date.parse(av);
        if (Number.isFinite(parsedMs)) {
          const parsedSec = Math.floor(parsedMs / 1000);
          if (parsedSec <= nowSec) deleted = true;
          else expSec = parsedSec;
        }
      }
    }
    if (deleted) continue;
    cookies[name] = val;
    if (expSec !== undefined) cookiesExp[name] = expSec;
  }
  return { cookies, cookiesExp };
}

function formatCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([k, v]) => Boolean(v) && !EPHEMERAL_AUTH_COOKIES.has(k))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function formatRawCookieHeader(cookies: Record<string, string>): string {
  return Object.entries(cookies)
    .filter(([, v]) => Boolean(v))
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

export interface MuseSessionInfo {
  status?: string;
  vm_id?: string;
  vm_state?: string;
  vm_name?: string;
  vm_type?: string;
  endpoint_url?: string;
  cvm_eligibility?: { state?: string; status?: string };
  cvmEligibility?: { state?: string; status?: string };
  [key: string]: unknown;
}

export interface MuseTokenInfo {
  token?: string;
  notary_token?: string;
  [key: string]: unknown;
}

export function validateStandardHatchSession(
  session: MuseSessionInfo,
  token: MuseTokenInfo,
): { vmId: string; authToken: string; notaryToken?: string } {
  if (session.status !== 'assigned') {
    throw new MuseProtocolError('Muse 工作区尚未分配');
  }
  const vmId = typeof session.vm_id === 'string' ? session.vm_id : '';
  const endpoint = typeof session.endpoint_url === 'string' ? session.endpoint_url : '';
  if (!vmId || !endpoint) {
    throw new MuseProtocolError('Muse 会话缺少工作区连接信息');
  }
  const vmState = String(session.vm_state ?? '').toUpperCase();
  if (vmState && vmState !== 'RUNNING' && vmState !== 'UNKNOWN') {
    throw new MuseProtocolError(`Muse 工作区未就绪 (${vmState})`);
  }
  const authToken = typeof token.token === 'string' ? token.token : '';
  if (!authToken) {
    throw new MuseProtocolError('Muse 未返回有效的 Hatch 令牌');
  }

  const notary = typeof token.notary_token === 'string' ? token.notary_token : undefined;
  if (notary && notary.startsWith('delegation.')) {
    throw new MuseCvmUnsupportedError('Confidential VM delegation 证明暂不支持直连，自动回退网页模式');
  }
  const vmType = String(session.vm_type ?? '').toLowerCase();
  if (vmType.includes('confidential')) {
    throw new MuseCvmUnsupportedError(`工作区类型 ${session.vm_type} 暂不支持纯协议直连，自动回退网页模式`);
  }
  const cvm = session.cvm_eligibility ?? session.cvmEligibility;
  if (cvm && typeof cvm === 'object') {
    const state = String(cvm.state ?? cvm.status ?? '').toUpperCase();
    if (
      state &&
      !['NOT_ELIGIBLE', 'INELIGIBLE', 'NONE', 'DISABLED', 'N/A'].includes(state) &&
      (state.includes('ELIGIB') || ['REQUIRED', 'ENROLLED', 'ENABLED'].includes(state))
    ) {
      throw new MuseCvmUnsupportedError(`CVM 资格状态 ${state} 暂不支持纯协议直连，自动回退网页模式`);
    }
  }

  return { vmId, authToken, notaryToken: notary };
}

export async function probeMuseSavedAccountIdentity(opts: {
  cookies: Record<string, string>;
  httpRequest: ProtocolHttpTransport;
  userAgent?: string;
  acceptLanguage?: string;
  nowSec?: number;
}): Promise<string | undefined> {
  // 严格只使用与活跃登录态隔离的设备/免密 Cookie，绝不携带 hatch_sess，也不回写主 Cookie 库
  const flowJar: Record<string, string> = {};
  for (const key of [ONE_TAP_COOKIE, DEVICE_COOKIE, 'datr']) {
    if (opts.cookies[key]) flowJar[key] = opts.cookies[key]!;
  }
  if (!flowJar[ONE_TAP_COOKIE] && !flowJar[DEVICE_COOKIE]) {
    return undefined;
  }

  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ua =
    opts.userAgent ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
  const acceptLang = opts.acceptLanguage || 'en-US,en;q=0.9';
  const waterfallId = crypto.randomUUID();

  const postNative = async (endpoint: string, payload: object, csrfToken?: string) => {
    const headers: Record<string, string> = {
      'User-Agent': ua,
      'Accept-Language': acceptLang,
      Accept: '*/*',
      'Content-Type': 'application/json',
      Origin: 'https://muse.ai',
      Referer: 'https://muse.ai/login',
      'Sec-Fetch-Site': 'same-origin',
      'Sec-Fetch-Mode': 'cors',
      'Sec-Fetch-Dest': 'empty',
      'X-Hatch-Waterfall-Id': waterfallId,
      Cookie: formatRawCookieHeader(flowJar),
    };
    if (csrfToken) headers['X-Hatch-CSRF-Token'] = csrfToken;
    const resp = await opts.httpRequest({
      method: 'POST',
      url: `https://muse.ai/api/auth/native/${endpoint}`,
      headers,
      body: JSON.stringify(payload),
      timeoutMs: 10_000,
    });
    const harvested = parseSetCookieHeaders(resp.headers['set-cookie'], nowSec);
    Object.assign(flowJar, harvested.cookies);
    return resp;
  };

  try {
    const rRestart = await postNative('restart', { resume: false });
    if (rRestart.status !== 200 && rRestart.status !== 201) return undefined;
    const jRestart = safeParseJsonObject(rRestart.body, 'saved-accounts /restart');
    let savedAccounts = Array.isArray(jRestart.saved_accounts)
      ? (jRestart.saved_accounts as Array<Record<string, unknown>>)
      : [];
    const fromRestart = extractSavedAccountIdentity(savedAccounts);
    if (fromRestart) return fromRestart;

    const csrf = typeof jRestart.csrf_token === 'string' ? jRestart.csrf_token : '';
    if (csrf && jRestart.saved_accounts_available !== false) {
      const rSaved = await postNative('saved-accounts', {}, csrf);
      if (rSaved.status === 200 || rSaved.status === 201) {
        const jSaved = safeParseJsonObject(rSaved.body, 'saved-accounts /saved-accounts');
        if (Array.isArray(jSaved.saved_accounts)) {
          savedAccounts = jSaved.saved_accounts as Array<Record<string, unknown>>;
        }
      }
    }
    return extractSavedAccountIdentity(savedAccounts);
  } catch {
    return undefined;
  }
}

export async function renewMuseSession(opts: {
  cookies: Record<string, string>;
  cookiesExp?: Record<string, number>;
  httpRequest: ProtocolHttpTransport;
  userAgent?: string;
  acceptLanguage?: string;
  wakeVm?: boolean;
  wakePollIntervalMs?: number;
  wakeMaxPolls?: number;
  allowOneTap?: boolean;
  nowSec?: number;
  onCookiesUpdated?: (
    cookies: Record<string, string>,
    cookiesExp: Record<string, number>,
  ) => Promise<void> | void;
}): Promise<{
  session: MuseSessionInfo;
  cookies: Record<string, string>;
  cookiesExp: Record<string, number>;
  oneTapRenewed: boolean;
}> {
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const ua =
    opts.userAgent ||
    'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/135.0.0.0 Safari/537.36';
  const acceptLang = opts.acceptLanguage || 'en-US,en;q=0.9';
  const allowOneTap = opts.allowOneTap ?? true;

  const cleaned = cleanAuthCookies(opts.cookies, opts.cookiesExp);
  let curCookies = cleaned.cookies;
  let curExp = cleaned.cookiesExp;
  let oneTapRenewed = false;
  let oneTapAttempted = false;
  const changedCookieNames = new Set<string>();

  const mergeResponseCookies = (setCookie: string | string[] | undefined) => {
    const harvested = parseSetCookieHeaders(setCookie, nowSec);
    for (const [k, v] of Object.entries(harvested.cookies)) {
      if (!EPHEMERAL_AUTH_COOKIES.has(k) && curCookies[k] !== v) {
        curCookies[k] = v;
        changedCookieNames.add(k);
      }
    }
    for (const [k, v] of Object.entries(harvested.cookiesExp)) {
      if (!EPHEMERAL_AUTH_COOKIES.has(k) && curExp[k] !== v) {
        curExp[k] = v;
        changedCookieNames.add(k);
      }
    }
  };

  const runOneTapLogin = async () => {
    if (!curCookies[ONE_TAP_COOKIE]) {
      throw new MuseProtocolAuthError('缺少免密续签凭据，需在网页重新登录');
    }
    const flowJar: Record<string, string> = {};
    const flowExp: Record<string, number> = {};
    for (const [k, v] of Object.entries(curCookies)) {
      if (k !== 'hatch_sess' && k !== 'hatch_vml') {
        flowJar[k] = v;
        if (curExp[k]) flowExp[k] = curExp[k]!;
      }
    }

    const waterfallId = crypto.randomUUID();
    const postNative = async (endpoint: string, payload: object, csrfToken?: string) => {
      const headers: Record<string, string> = {
        'User-Agent': ua,
        'Accept-Language': acceptLang,
        Accept: '*/*',
        'Content-Type': 'application/json',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/login',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        'X-Hatch-Waterfall-Id': waterfallId,
        Cookie: formatRawCookieHeader(flowJar),
      };
      if (csrfToken) headers['X-Hatch-CSRF-Token'] = csrfToken;
      const resp = await opts.httpRequest({
        method: 'POST',
        url: `https://muse.ai/api/auth/native/${endpoint}`,
        headers,
        body: JSON.stringify(payload),
        timeoutMs: 18_000,
      });
      if (resp.status === 407) {
        throw new MuseProtocolProxyError('账号代理认证失败 (HTTP 407)');
      }
      const harvested = parseSetCookieHeaders(resp.headers['set-cookie'], nowSec);
      Object.assign(flowJar, harvested.cookies);
      Object.assign(flowExp, harvested.cookiesExp);
      return resp;
    };

    const rRestart = await postNative('restart', {});
    if (rRestart.status !== 200 && rRestart.status !== 201) {
      throw new MuseProtocolError(`One-Tap /restart 返回 HTTP ${rRestart.status}`);
    }
    const jRestart = safeParseJsonObject(rRestart.body, 'One-Tap /restart');
    const csrf = typeof jRestart.csrf_token === 'string' ? jRestart.csrf_token : '';
    if (!csrf) throw new MuseProtocolError('One-Tap /restart 未返回 csrf_token');

    let savedAccounts = Array.isArray(jRestart.saved_accounts)
      ? (jRestart.saved_accounts as Array<Record<string, unknown>>)
      : [];
    if (savedAccounts.length === 0) {
      const rSaved = await postNative('saved-accounts', {}, csrf);
      if (rSaved.status !== 200) {
        throw new MuseProtocolError(`One-Tap /saved-accounts 返回 HTTP ${rSaved.status}`);
      }
      const jSaved = safeParseJsonObject(rSaved.body, 'One-Tap /saved-accounts');
      if (Array.isArray(jSaved.saved_accounts)) {
        savedAccounts = jSaved.saved_accounts as Array<Record<string, unknown>>;
      }
    }

    const candidate = savedAccounts.find(
      (item) =>
        item &&
        typeof item.saved_account_id === 'string' &&
        item.saved_account_id.length > 0 &&
        item.one_tap_available !== false,
    );
    if (!candidate) {
      throw new MuseProtocolAuthError('One-Tap 免密卡片已失效，请在网页重新登录一次');
    }

    const rLogin = await postNative(
      'one-tap-login',
      { saved_account_id: candidate.saved_account_id, security_key_related_origins: false },
      csrf,
    );
    if (![200, 201, 302, 303].includes(rLogin.status)) {
      throw new MuseProtocolAuthError(`One-Tap 免密续签被拒 (HTTP ${rLogin.status})`);
    }
    if (rLogin.status === 200 || rLogin.status === 201) {
      try {
        const jLogin = JSON.parse(rLogin.body.toString('utf8') || '{}') as Record<string, unknown>;
        if (
          jLogin.one_tap === 'unavailable' ||
          jLogin.registration_state === 'two_factor_required' ||
          jLogin.reactivation_required === true
        ) {
          throw new MuseProtocolAuthError('账号需要人工验证或重新激活');
        }
      } catch (err) {
        if (err instanceof MuseProtocolAuthError) throw err;
      }
    }
    if (!flowJar.hatch_sess) {
      throw new MuseProtocolAuthError('One-Tap 续签未返回新的 hatch_sess');
    }

    const merged = cleanAuthCookies({ ...curCookies, ...flowJar }, { ...curExp, ...flowExp });
    for (const [k, v] of Object.entries(merged.cookies)) {
      if (curCookies[k] !== v || curExp[k] !== merged.cookiesExp[k]) {
        changedCookieNames.add(k);
      }
    }
    curCookies = merged.cookies;
    curExp = merged.cookiesExp;
    oneTapRenewed = true;
  };

  if (allowOneTap && needsOneTapRenewal(curCookies, curExp, nowSec)) {
    oneTapAttempted = true;
    try {
      await runOneTapLogin();
    } catch (err) {
      if (err instanceof MuseProtocolProxyError || !curCookies.hatch_sess) throw err;
    }
  }

  const fetchSession = async () => {
    const resp = await opts.httpRequest({
      method: 'GET',
      url: 'https://muse.ai/api/session?vm_state=live',
      headers: {
        'User-Agent': ua,
        'Accept-Language': acceptLang,
        Accept: 'application/json',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/thread/new',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Cookie: formatCookieHeader(curCookies),
      },
      timeoutMs: 18_000,
    });
    if (resp.status === 407) {
      throw new MuseProtocolProxyError('账号代理认证失败 (HTTP 407)');
    }
    return resp;
  };

  let resp = await fetchSession();
  if (resp.status === 401 && allowOneTap && !oneTapAttempted && curCookies[ONE_TAP_COOKIE]) {
    oneTapAttempted = true;
    await runOneTapLogin();
    resp = await fetchSession();
  }
  if (resp.status === 401) {
    throw new MuseProtocolAuthError('Muse 登录态已失效 (HTTP 401)，请回到网页重新登录');
  }
  if (resp.status === 429) {
    throw new MuseProtocolRateLimitError('Muse /api/session 返回 HTTP 429 限流');
  }
  if (resp.status !== 200) {
    throw new MuseProtocolError(`Muse /api/session 返回 HTTP ${resp.status}`);
  }
  mergeResponseCookies(resp.headers['set-cookie']);

  let session = safeParseJsonObject(resp.body, 'Muse /api/session') as MuseSessionInfo;

  // 新登录尚未分配工作区的账号，先尝试申请 standard 工作区
  if (session.status !== 'assigned') {
    try {
      const leased = await opts.httpRequest({
        method: 'POST',
        url: 'https://muse.ai/api/hatch/lease-vm',
        headers: {
          'User-Agent': ua,
          'Accept-Language': acceptLang,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: 'https://muse.ai',
          Referer: 'https://muse.ai/thread/new',
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Dest': 'empty',
          Cookie: formatCookieHeader(curCookies),
        },
        body: JSON.stringify({ vmType: 'standard' }),
        timeoutMs: 20_000,
      });
      if (leased.status === 407) {
        throw new MuseProtocolProxyError('账号代理认证失败 (HTTP 407)');
      }
      if (leased.status === 401) {
        throw new MuseProtocolAuthError('Muse /api/hatch/lease-vm 返回 401，请重新登录');
      }
      mergeResponseCookies(leased.headers['set-cookie']);
      if (leased.status === 200) {
        const refreshed = await fetchSession();
        if (refreshed.status === 200) {
          mergeResponseCookies(refreshed.headers['set-cookie']);
          session = safeParseJsonObject(refreshed.body, 'Muse /api/session') as MuseSessionInfo;
        }
      }
    } catch (err) {
      if (err instanceof MuseProtocolAuthError || err instanceof MuseProtocolProxyError) throw err;
    }
  }

  let vmState = String(session.vm_state ?? '').toUpperCase();
  const isDefinitelyStoppedOrStarting = (s: string) =>
    ['STARTING', 'WAKING', 'PROVISIONING', 'BOOTING', 'PENDING', 'STOPPED', 'SUSPENDED', 'HIBERNATED', 'PAUSED', 'SLEEPING'].includes(s);
  if (
    opts.wakeVm !== false &&
    session.vm_id &&
    (session.status !== 'assigned' || !session.endpoint_url || (vmState && vmState !== 'RUNNING'))
  ) {
    try {
      await opts.httpRequest({
        method: 'POST',
        url: 'https://muse.ai/api/hatch/vm/wake',
        headers: {
          'User-Agent': ua,
          'Accept-Language': acceptLang,
          Accept: 'application/json',
          'Content-Type': 'application/json',
          Origin: 'https://muse.ai',
          Referer: 'https://muse.ai/thread/new',
          'Sec-Fetch-Site': 'same-origin',
          'Sec-Fetch-Mode': 'cors',
          'Sec-Fetch-Dest': 'empty',
          Cookie: formatCookieHeader(curCookies),
        },
        body: JSON.stringify({
          vm_id: session.vm_id,
          retry_count: 0,
          connect_attempt_id: crypto.randomUUID(),
        }),
        timeoutMs: 20_000,
      });
      // 重要：当 vm_state 为 UNKNOWN 且工作区已 assigned 时，不可反复轮询 /api/session?vm_state=live（易触发 429），
      // 仅唤醒一次并短等后直接走 /api/hatch/token 建连；仅对明确 STOPPED/STARTING 态做有限次轮询。
      const pollIntervalMs = opts.wakePollIntervalMs ?? 2000;
      const maxPolls =
        opts.wakeMaxPolls ??
        (vmState === 'UNKNOWN' && session.status === 'assigned' && session.endpoint_url ? 1 : 6);
      for (let attempt = 0; attempt < maxPolls; attempt++) {
        const waitMs = attempt === 0 ? Math.min(pollIntervalMs, 1000) : pollIntervalMs;
        if (waitMs > 0) {
          await new Promise((r) => setTimeout(r, waitMs));
        }
        const refreshed = await fetchSession();
        if (refreshed.status === 429) {
          break;
        }
        if (refreshed.status === 200) {
          mergeResponseCookies(refreshed.headers['set-cookie']);
          session = safeParseJsonObject(refreshed.body, 'Muse /api/session') as MuseSessionInfo;
          vmState = String(session.vm_state ?? '').toUpperCase();
          if (session.status === 'assigned' && session.endpoint_url && (!vmState || vmState === 'RUNNING')) {
            break;
          }
          if (vmState && !isDefinitelyStoppedOrStarting(vmState)) {
            break;
          }
        }
      }
    } catch {
      // wake 失败时沿用已有 session 让后续校验明确报错
    }
  }

  // 仅回写本次真正新增或续签发生变化的 Cookie，避免覆盖无关的 .muse.ai 域 Cookie
  if (changedCookieNames.size > 0 && opts.onCookiesUpdated) {
    const updatedCookies: Record<string, string> = {};
    const updatedExp: Record<string, number> = {};
    for (const name of changedCookieNames) {
      if (curCookies[name]) updatedCookies[name] = curCookies[name]!;
      if (curExp[name]) updatedExp[name] = curExp[name]!;
    }
    if (Object.keys(updatedCookies).length > 0) {
      await opts.onCookiesUpdated(updatedCookies, updatedExp);
    }
  }

  return { session, cookies: curCookies, cookiesExp: curExp, oneTapRenewed };
}

interface LogicalResponse {
  status: number | null;
  headers: ProtoHeader[];
  body: Buffer[];
  totalBytes: number;
  ended: boolean;
  reset: { code: number; reason: string } | null;
  waiters: Set<() => void>;
}

export interface HatchNoiseClientOptions {
  cookies: Record<string, string>;
  cookiesExp?: Record<string, number>;
  localProxyPort: number | null;
  localProxyHost?: string;
  requireProxy: boolean;
  userAgent: string;
  acceptLanguage: string;
  onCookiesUpdated?: (
    cookies: Record<string, string>,
    cookiesExp: Record<string, number>,
  ) => Promise<void> | void;
  httpTransport?: ProtocolHttpTransport;
  /** 仅供自动化测试注入本地自签证书与虚拟主机名，生产环境不传 */
  tlsOptions?: Pick<tls.ConnectionOptions, 'ca' | 'rejectUnauthorized'>;
  httpBaseUrl?: string;
  wsBaseUrl?: string;
  /** 是否在建连前执行 VM 唤醒轮询；断线重连场景可设为 false 避免慢节点拖超时 */
  wakeVm?: boolean;
}

/**
 * Muse Hatch 纯协议客户端：Noise XX 隧道 + Protobuf 逻辑 HTTP + /chat/stream + /fs/write + /fs/read。
 */
export class HatchNoiseClient {
  private readonly controller = new AbortController();
  private readonly httpRequest: ProtocolHttpTransport;
  private cookies: Record<string, string>;
  private cookiesExp: Record<string, number>;
  private ws: ProxyWebSocket | null = null;
  private sendCipher: NoiseCipherState | null = null;
  private recvCipher: NoiseCipherState | null = null;
  private readonly reassembler = new FrameReassembler();
  private nextStreamId = 1;
  private readonly responses = new Map<number, LogicalResponse>();
  private sendChain: Promise<void> = Promise.resolve();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private lastRxAt = Date.now();
  private pingFailures = 0;
  private sendingRequests = 0;
  private closed = false;
  private subEnded = false;
  private disconnectError: Error | null = null;
  private subStreamId: number | null = null;
  private subScanOffset = 0;
  private subBuffer = Buffer.alloc(0);
  public capabilities: string[] = [];

  constructor(private readonly opts: HatchNoiseClientOptions) {
    const cleaned = cleanAuthCookies(opts.cookies, opts.cookiesExp);
    this.cookies = cleaned.cookies;
    this.cookiesExp = cleaned.cookiesExp;
    this.httpRequest =
      opts.httpTransport ??
      createProxiedHttpTransport(
        opts.localProxyPort,
        opts.requireProxy,
        this.controller.signal,
        opts.tlsOptions,
        opts.localProxyHost,
      );
  }

  isClosed(): boolean {
    return this.closed || (this.subEnded && this.subScanOffset >= this.subBuffer.length);
  }

  getDisconnectError(): Error | null {
    return this.disconnectError;
  }

  async connect(): Promise<void> {
    if (this.ws && !this.closed) return;
    const httpBase = (this.opts.httpBaseUrl ?? 'https://muse.ai').replace(/\/$/, '');
    const wsBase = (this.opts.wsBaseUrl ?? 'wss://hatch.metaaivm.com').replace(/\/$/, '');
    const mappedHttp: ProtocolHttpTransport =
      httpBase === 'https://muse.ai'
        ? this.httpRequest
        : (req) =>
            this.httpRequest({
              ...req,
              url: req.url.replace(/^https:\/\/muse\.ai/, httpBase),
            });

    const renewed = await renewMuseSession({
      cookies: this.cookies,
      cookiesExp: this.cookiesExp,
      httpRequest: mappedHttp,
      userAgent: this.opts.userAgent,
      acceptLanguage: this.opts.acceptLanguage,
      wakeVm: this.opts.wakeVm ?? true,
      allowOneTap: true,
      onCookiesUpdated: this.opts.onCookiesUpdated,
    });
    this.cookies = renewed.cookies;
    this.cookiesExp = renewed.cookiesExp;
    const session = renewed.session;

    const tokenResp = await mappedHttp({
      method: 'POST',
      url: 'https://muse.ai/api/hatch/token',
      headers: {
        'User-Agent': this.opts.userAgent,
        'Accept-Language': this.opts.acceptLanguage,
        Accept: 'application/json',
        'Content-Type': 'application/json',
        Origin: 'https://muse.ai',
        Referer: 'https://muse.ai/thread/new',
        'Sec-Fetch-Site': 'same-origin',
        'Sec-Fetch-Mode': 'cors',
        'Sec-Fetch-Dest': 'empty',
        Cookie: formatCookieHeader(this.cookies),
      },
      body: JSON.stringify({
        vmAddress: session.endpoint_url,
        ...(session.vm_name ? { vmName: session.vm_name } : {}),
      }),
      timeoutMs: 20_000,
    });
    if (tokenResp.status === 407) {
      throw new MuseProtocolProxyError('账号代理认证失败 (HTTP 407)');
    }
    if (tokenResp.status === 401) {
      throw new MuseProtocolAuthError('Muse /api/hatch/token 返回 401，请重新登录');
    }
    if (tokenResp.status === 429) {
      throw new MuseProtocolRateLimitError('Muse /api/hatch/token 返回 HTTP 429 限流');
    }
    if (tokenResp.status !== 200) {
      throw new MuseProtocolError(`Muse /api/hatch/token 返回 HTTP ${tokenResp.status}`);
    }
    const tokenInfo = safeParseJsonObject(tokenResp.body, 'Muse /api/hatch/token') as MuseTokenInfo;
    const { vmId, authToken, notaryToken } = validateStandardHatchSession(session, tokenInfo);

    const qs = new URLSearchParams({
      vm_id: vmId,
      auth_token: authToken,
      app_id: 'hatch-web',
      request_id: crypto.randomUUID(),
    });
    if (notaryToken) qs.set('notary_token', notaryToken);
    const wsUrl = `${wsBase}/v1/noise?${qs.toString()}`;

    const ws = await ProxyWebSocket.connect({
      url: wsUrl,
      localProxyPort: this.opts.localProxyPort,
      localProxyHost: this.opts.localProxyHost,
      headers: {
        Origin: 'https://muse.ai',
        'User-Agent': this.opts.userAgent,
        'Accept-Language': this.opts.acceptLanguage,
        'Cache-Control': 'no-cache',
        Pragma: 'no-cache',
      },
      timeoutMs: 25_000,
      signal: this.controller.signal,
      tlsOptions: this.opts.tlsOptions,
    });

    try {
      const noise = new NoiseXXInitiator();
      await ws.sendBinary(noise.writeMsg1());
      const msg2 = await ws.nextBinary(25_000);
      noise.readMsg2(msg2);
      await ws.sendBinary(noise.writeMsg3(Buffer.alloc(0)));
      const [sendCipher, recvCipher] = noise.split();
      this.sendCipher = sendCipher;
      this.recvCipher = recvCipher;
      this.ws = ws;
    } catch (err) {
      ws.close();
      throw err;
    }

    ws.onBinary((frame) => this.handleEncryptedFrame(frame));
    ws.onClose((err) => {
      if (!this.closed) {
        this.disconnectError = err ?? new MuseProtocolError('Noise 隧道已断开');
        this.closed = true;
        for (const resp of this.responses.values()) {
          for (const wake of resp.waiters) wake();
        }
      }
      if (this.heartbeatTimer) {
        clearInterval(this.heartbeatTimer);
        this.heartbeatTimer = null;
      }
    });

    this.lastRxAt = Date.now();
    this.pingFailures = 0;
    this.heartbeatTimer = setInterval(() => {
      if (this.closed) return;
      // 正在大包发送或近期已有服务端加密帧到达时，隧道处于活跃状态，跳过心跳探测避免慢上传期间误杀连接
      if (this.sendingRequests > 0 || Date.now() - this.lastRxAt < 25_000) {
        this.pingFailures = 0;
        return;
      }
      void this.request('POST', '/api/ping', { presence: 'active' }, 15_000)
        .then(() => {
          this.pingFailures = 0;
        })
        .catch(() => {
          if (this.sendingRequests > 0 || Date.now() - this.lastRxAt < 25_000) {
            this.pingFailures = 0;
            return;
          }
          this.pingFailures += 1;
          if (this.pingFailures >= 3 && !this.closed) {
            this.disconnectError = new MuseProtocolError('Noise 隧道心跳连续超时，连接已断开');
            this.close();
          }
        });
    }, 30_000);
  }

  private handleEncryptedFrame(encrypted: Buffer): void {
    try {
      if (!this.recvCipher) return;
      const decrypted = this.recvCipher.decrypt(Buffer.alloc(0), encrypted);
      this.lastRxAt = Date.now();
      this.pingFailures = 0;
      const transport = decodeNoiseTransportFrame(decrypted);
      const rawServiceResp = this.reassembler.push(transport);
      if (!rawServiceResp) return;
      const servicePayload = decodeServiceResponse(rawServiceResp);
      const frame = decodeServiceFrame(servicePayload);

      let entry = this.responses.get(frame.streamId);
      if (!entry) {
        entry = { status: null, headers: [], body: [], totalBytes: 0, ended: false, reset: null, waiters: new Set() };
        this.responses.set(frame.streamId, entry);
      }
      if (frame.kind === 'response') {
        entry.status = frame.response.status;
        entry.headers = frame.response.headers;
        if (frame.response.body.length > 0) {
          entry.body.push(frame.response.body);
          entry.totalBytes += frame.response.body.length;
        }
        entry.ended = frame.response.endBody;
      } else if (frame.kind === 'body_chunk') {
        if (frame.bodyChunk.data.length > 0) {
          entry.body.push(frame.bodyChunk.data);
          entry.totalBytes += frame.bodyChunk.data.length;
        }
        entry.ended = frame.bodyChunk.endBody;
      } else if (frame.kind === 'reset') {
        entry.reset = frame.reset;
        entry.ended = true;
      }
      if (frame.streamId === this.subStreamId) {
        if (entry.body.length > 0) {
          const added = Buffer.concat(entry.body);
          entry.body = [];
          this.subBuffer = Buffer.concat([this.subBuffer, added]);
        }
        if (entry.ended || entry.reset) {
          this.subEnded = true;
          this.disconnectError ??= new MuseProtocolError(
            entry.reset
              ? `chat.subscribe 事件流中断 (${entry.reset.reason || entry.reset.code})`
              : 'chat.subscribe 事件流已关闭',
          );
        }
      }
      for (const wake of entry.waiters) wake();
    } catch (err) {
      this.disconnectError = err instanceof Error ? err : new MuseProtocolError(String(err));
      this.close();
    }
  }

  private packServiceRequest(raw: Buffer): Buffer[] {
    if (!this.sendCipher) throw new MuseProtocolError('Noise 通道尚未就绪');
    const chunkId = crypto.randomBytes(8).readBigInt64BE(0);
    const totalChunks = Math.max(1, Math.ceil(raw.length / MAX_PLAINTEXT_FRAME));
    const encryptedFrames: Buffer[] = [];
    for (let i = 0; i < totalChunks; i++) {
      const slice = raw.subarray(i * MAX_PLAINTEXT_FRAME, (i + 1) * MAX_PLAINTEXT_FRAME);
      const frameRaw = encodeNoiseTransportFrame({
        chunkId,
        chunkIndex: i,
        totalChunks,
        payload: slice,
      });
      encryptedFrames.push(this.sendCipher.encrypt(Buffer.alloc(0), frameRaw));
    }
    return encryptedFrames;
  }

  private async sendLogicalRequest(
    method: string,
    reqPath: string,
    body?: object,
    stream = false,
    isSubscribe = false,
    service = SERVICE_DAEMON,
  ): Promise<number> {
    if (!this.ws || this.closed) {
      throw new MuseProtocolError(
        this.disconnectError?.message || 'Noise 通道未连接',
        { framesSentComplete: false },
      );
    }
    let assignedId = 0;
    const op = this.sendChain.then(async () => {
      if (!this.ws || this.closed) {
        throw new MuseProtocolError(
          this.disconnectError?.message || 'Noise 通道已关闭',
          { framesSentComplete: false },
        );
      }
      const streamId = this.nextStreamId++;
      assignedId = streamId;
      if (isSubscribe) this.subStreamId = streamId;
      this.responses.set(streamId, {
        status: null,
        headers: [],
        body: [],
        totalBytes: 0,
        ended: false,
        reset: null,
        waiters: new Set(),
      });
      const headers: ProtoHeader[] = [
        { key: 'x-request-id', value: crypto.randomUUID() },
        { key: 'x-app-id', value: 'hatch-web' },
        { key: 'Accept-Language', value: 'en-US' },
        { key: 'Accept-Encoding', value: 'identity' },
      ];
      let bodyBuf = Buffer.alloc(0);
      if (body !== undefined) {
        headers.push({ key: 'Content-Type', value: 'application/json' });
        bodyBuf = Buffer.from(JSON.stringify(body), 'utf8');
      }
      const sf = encodeServiceFrame({
        streamId,
        kind: 'request',
        request: { verb: method, path: reqPath, headers, body: bodyBuf, endBody: !stream },
      });
      const sr = encodeServiceRequest(service, sf);
      const frames = this.packServiceRequest(sr);
      this.sendingRequests += 1;
      try {
        for (const frame of frames) {
          await this.ws.sendBinary(frame);
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        throw new MuseProtocolError(msg, { framesSentComplete: false });
      } finally {
        this.sendingRequests = Math.max(0, this.sendingRequests - 1);
      }
    });
    this.sendChain = op.catch(() => {});
    await op;
    return assignedId;
  }

  private waitUpdate(streamId: number, timeoutMs: number): Promise<void> {
    const entry = this.responses.get(streamId);
    if (!entry) return Promise.reject(new MuseProtocolError('未知流 ID'));
    if (this.closed) return Promise.reject(this.disconnectError ?? new MuseProtocolError('Noise 连接已关闭'));
    return new Promise<void>((resolve, reject) => {
      const wake = () => {
        clearTimeout(timer);
        entry.waiters.delete(wake);
        resolve();
      };
      const timer = setTimeout(() => {
        entry.waiters.delete(wake);
        reject(new MuseProtocolError('等待 Noise 响应超时'));
      }, timeoutMs);
      entry.waiters.add(wake);
    });
  }

  async request(
    method: string,
    reqPath: string,
    body?: object,
    timeoutMs = 45_000,
    service = SERVICE_DAEMON,
  ): Promise<{ status: number; body: Buffer; headers: Record<string, string> }> {
    const streamId = await this.sendLogicalRequest(method, reqPath, body, false, false, service);
    const deadline = Date.now() + timeoutMs;
    try {
      while (true) {
        const entry = this.responses.get(streamId)!;
        if (entry.reset) {
          throw new MuseProtocolError(`Hatch 流中断 (${reqPath}): ${entry.reset.reason || entry.reset.code}`);
        }
        if (entry.ended) {
          const headers: Record<string, string> = {};
          for (const h of entry.headers) {
            if (h.key) headers[h.key.toLowerCase()] = h.value;
          }
          const rawBody: Buffer = Buffer.concat(entry.body);
          let decodedBody: Buffer = rawBody;
          try {
            decodedBody = decodeHttpBody(rawBody, headers['content-encoding']);
          } catch {
            decodedBody = rawBody;
          }
          return { status: entry.status ?? 0, body: decodedBody, headers };
        }
        if (this.closed) {
          throw this.disconnectError ?? new MuseProtocolError(`Noise 隧道已断开 (${reqPath})`);
        }
        const left = deadline - Date.now();
        if (left <= 0) throw new MuseProtocolError(`Hatch 请求超时 (${reqPath})`);
        await this.waitUpdate(streamId, left);
      }
    } finally {
      this.responses.delete(streamId);
    }
  }

  async subscribe(): Promise<void> {
    if (this.subStreamId !== null) return;
    const streamId = await this.sendLogicalRequest(
      'POST',
      '/chat/subscribe',
      { after_stream_seq: 0, after_chat_event_seq: 0, capabilities: [] },
      false,
      true,
    );
    const deadline = Date.now() + 25_000;
    while (true) {
      const entry = this.responses.get(streamId)!;
      if (entry.body.length > 0) {
        this.subBuffer = Buffer.concat([this.subBuffer, ...entry.body]);
        entry.body = [];
      }
      if (entry.status !== null && entry.status !== 200) {
        throw new MuseProtocolError(`chat.subscribe 返回 HTTP ${entry.status}`);
      }
      const nl = this.subBuffer.indexOf(0x0a);
      if (nl !== -1) {
        const line = this.subBuffer.subarray(0, nl).toString('utf8');
        this.subScanOffset = nl + 1;
        const ack = safeParseJsonObject(Buffer.from(line, 'utf8'), 'chat.subscribe');
        if (ack.status !== 'ok') {
          throw new MuseProtocolError('chat.subscribe 未被接受');
        }
        const payloadObj = ack.payload as { capabilities?: unknown[] } | undefined;
        const caps = payloadObj?.capabilities;
        this.capabilities = Array.isArray(caps) ? caps.map(String) : [];
        return;
      }
      if (entry.ended || this.closed) {
        throw this.disconnectError ?? new MuseProtocolError('chat.subscribe 提前关闭');
      }
      const left = deadline - Date.now();
      if (left <= 0) throw new MuseProtocolError('chat.subscribe 等待响应超时');
      await this.waitUpdate(streamId, left);
    }
  }

  drainEvents(): Array<Record<string, unknown>> {
    if (this.subStreamId !== null) {
      const entry = this.responses.get(this.subStreamId);
      if (entry && entry.body.length > 0) {
        this.subBuffer = Buffer.concat([this.subBuffer, ...entry.body]);
        entry.body = [];
      }
    }
    const events: Array<Record<string, unknown>> = [];
    const lastNl = this.subBuffer.lastIndexOf(0x0a);
    if (lastNl < this.subScanOffset) return events;
    const slice = this.subBuffer.subarray(this.subScanOffset, lastNl).toString('utf8');
    this.subScanOffset = lastNl + 1;
    // 定期裁剪已消费前缀，避免长时间生成堆积内存
    if (this.subScanOffset > 65_536) {
      this.subBuffer = Buffer.from(this.subBuffer.subarray(this.subScanOffset));
      this.subScanOffset = 0;
    }
    for (const rawLine of slice.split('\n')) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line);
        if (parsed && typeof parsed === 'object') events.push(parsed as Record<string, unknown>);
      } catch {
        // ignore partial/non-JSON line
      }
    }
    return events;
  }

  async uploadFileRef(
    data: Buffer,
    mime: string,
    filename: string,
  ): Promise<{ type: 'file_ref'; mime_type: string; path: string; filename: string }> {
    const finalPath = sanitizeUploadRemotePath(filename, mime);
    const stagingPath = `workspace/user/files/.upload-${crypto.randomUUID()}.part`;

    try {
      const chunkSize = 512 * 1024;
      const totalSlices = Math.max(1, Math.ceil(data.length / chunkSize));
      for (let idx = 0; idx < totalSlices; idx++) {
        const chunk = data.subarray(idx * chunkSize, (idx + 1) * chunkSize);
        const res = await this.request(
          'POST',
          '/fs/write',
          {
            path: stagingPath,
            data_base64: chunk.toString('base64'),
            overwrite: idx === 0,
            append: idx !== 0,
            create_parent: idx === 0,
          },
          60_000,
        );
        if (res.status === 401 || res.status === 403) {
          throw new MuseProtocolAuthError(`fs.write 返回 HTTP ${res.status}`);
        }
        if (res.status === 429) {
          throw new MuseProtocolRateLimitError('fs.write 返回 HTTP 429 限流');
        }
        if (res.status !== 200) {
          throw new MuseProtocolError(`fs.write 返回 HTTP ${res.status}`);
        }
      }
      const statResp = await this.request('POST', '/fs/stat', { path: stagingPath }, 30_000);
      const statBody = safeParseJsonObject(statResp.body, 'fs.stat');
      const stat = ((statBody.result && typeof statBody.result === 'object' ? statBody.result : statBody) as Record<
        string,
        unknown
      >);
      if (statResp.status !== 200 || stat.kind !== 'file' || stat.size !== data.length) {
        throw new MuseProtocolError('上传参考素材大小核验失败');
      }
      const renameResp = await this.request(
        'POST',
        '/fs/rename',
        { source: stagingPath, destination: finalPath, create_parent: true, overwrite: true },
        40_000,
      );
      if (renameResp.status !== 200) {
        throw new MuseProtocolError(`fs.rename 返回 HTTP ${renameResp.status}`);
      }
      return { type: 'file_ref', mime_type: mime, path: finalPath, filename };
    } catch (err) {
      void this.request('POST', '/fs/delete', { path: stagingPath, recursive: false }, 15_000).catch(() => {});
      throw err;
    }
  }

  async downloadBytes(
    resourcePath: string,
    maxBytes = 128 * 1024 * 1024,
    startOffset = 0,
    onChunk?: (chunk: Buffer, nextOffset: number) => void,
  ): Promise<Uint8Array> {
    const cleanPath = resourcePath.replace(/^sandbox:\/\//, '');
    if (!cleanPath) throw new MuseProtocolError('缺少沙箱成品路径');
    const chunks: Buffer[] = [];
    let offset = Math.max(0, Math.floor(startOffset));
    while (true) {
      const res = await this.request(
        'POST',
        '/fs/read',
        { path: cleanPath, offset, len: 1024 * 1024 },
        55_000,
      );
      if (res.status === 401 || res.status === 403) {
        throw new MuseProtocolAuthError(`fs.read 返回 HTTP ${res.status}`);
      }
      if (res.status !== 200) {
        throw new MuseProtocolError(`fs.read 返回 HTTP ${res.status}`);
      }
      const parsed = safeParseJsonObject(res.body, 'fs.read');
      const result = ((parsed.result && typeof parsed.result === 'object' ? parsed.result : parsed) as Record<
        string,
        unknown
      >);
      const b64 = typeof result.data_base64 === 'string' ? result.data_base64 : '';
      const chunk = Buffer.from(b64, 'base64');
      if (typeof result.len === 'number' && chunk.length !== result.len) {
        throw new MuseProtocolError('fs.read 返回分片长度校验不一致');
      }
      if (offset + chunk.length > maxBytes) {
        throw new MuseProtocolError('成品大小超过 128 MiB 上限');
      }
      if (chunk.length > 0) {
        offset += chunk.length;
        if (onChunk) {
          onChunk(chunk, offset);
        } else {
          chunks.push(chunk);
        }
      }
      if (result.eof) break;
      if (chunk.length === 0) throw new MuseProtocolError('fs.read 返回空数据且未结束');
    }
    return onChunk ? new Uint8Array(0) : new Uint8Array(Buffer.concat(chunks));
  }

  /**
   * 通过 Sentinel 服务（SERVICE_SENTINEL = 1）查询当前待人工确认的审批列表，并明确区分「权威为空」与「查询失败/超时」。
   */
  async listPendingApprovalsResult(
    timeoutMs = 15_000,
  ): Promise<{ ok: true; items: SentinelApprovalItem[] } | { ok: false; status?: number; error: string }> {
    if (this.closed) return { ok: false, error: 'Noise 通道已关闭' };
    try {
      const res = await this.request('GET', '/approvals', undefined, timeoutMs, SERVICE_SENTINEL);
      if (res.status !== 200) {
        return { ok: false, status: res.status, error: `HTTP ${res.status}` };
      }
      const rawText = res.body.toString('utf8').trim();
      const parsed: unknown = rawText ? JSON.parse(rawText) : {};
      return { ok: true, items: parseSentinelApprovalsResponse(parsed) };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  /**
   * 通过 Sentinel 服务（SERVICE_SENTINEL = 1）查询当前待人工确认的审批列表。
   * Sentinel 为独立可选服务，404/501/503 或超时绝不影响主聊天隧道。
   */
  async listPendingApprovals(timeoutMs = 15_000): Promise<SentinelApprovalItem[]> {
    const res = await this.listPendingApprovalsResult(timeoutMs);
    return res.ok ? res.items : [];
  }

  /**
   * 通过 Sentinel 服务（SERVICE_SENTINEL = 1）直接提交用户的「允许一次」或「拒绝」决定。
   */
  async decideApproval(
    approvalId: string,
    decision: 'allow_once' | 'deny',
    opts?: {
      expectedMessageRevision?: number | string;
      decisionOptions?: SentinelApprovalDecisionOption[];
    },
    timeoutMs = 15_000,
  ): Promise<{ ok: boolean; status: number }> {
    const cleanId = approvalId.trim();
    if (!cleanId || !/^[^\x00-\x1f\x7f\s]{1,160}$/.test(cleanId)) {
      throw new MuseProtocolError('无效的审批编号');
    }
    const availableKinds = (opts?.decisionOptions ?? []).map((o) => o.kind);
    let resolvedDecision: string = decision;
    if (availableKinds.length > 0 && !availableKinds.includes(decision)) {
      if (decision === 'deny') {
        resolvedDecision = availableKinds.find((k) => k === 'deny' || k === 'deny_once' || k === 'reject') ?? 'deny';
      } else {
        resolvedDecision = availableKinds.find((k) => k === 'allow_once' || k === 'allow') ?? 'allow_once';
      }
    }
    const body: Record<string, unknown> = {
      approval_id: cleanId,
      decision: resolvedDecision,
      notification_channel: 'ui',
    };
    if (opts?.expectedMessageRevision !== undefined && opts?.expectedMessageRevision !== null) {
      body.expected_message_revision = opts.expectedMessageRevision;
    }
    const res = await this.request(
      'POST',
      `/approvals/${encodeURIComponent(cleanId)}/decide`,
      body,
      timeoutMs,
      SERVICE_SENTINEL,
    );
    return { ok: res.status >= 200 && res.status < 300, status: res.status };
  }

  close(): void {
    this.closed = true;
    this.controller.abort();
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const resp of this.responses.values()) {
      for (const wake of resp.waiters) wake();
    }
    this.ws?.close();
    this.ws = null;
  }
}
