import crypto from 'node:crypto';
import path from 'node:path';
import {
  hasMuseNonDeliveryFailureCue,
  isMuseRegionRestrictedText,
  isMuseServiceBusyText,
  museLimitKind,
  outputMediaKind,
  type DeliverableMediaKind,
  type ProjectTask,
  type PublicUpload,
} from '../../shared/collaboration';
import { parseQuotaRetryAtFromText, parseRetryAfterHeader } from '../../shared/museQuota';
import { loadUploads } from '../browser/museComposer';
import type { Inspection, PoolWorker } from '../collaboration/pool';
import {
  HatchNoiseClient,
  MuseCvmUnsupportedError,
  MuseProtocolAuthError,
  MuseProtocolError,
  MuseProtocolProxyError,
  MuseProtocolRateLimitError,
  ONE_TAP_COOKIE,
  parseSentinelApprovalsResponse,
  type HatchNoiseClientOptions,
  type SentinelApprovalDecisionOption,
  type SentinelApprovalItem,
} from './noiseClient';

// 单次 /chat/stream 内联附件总上限压低到 1 MiB（Base64 约 1.33 MiB，仅 ~21 个 Noise 帧）：
// 多图/大图优先通过 512 KB 分片 /fs/write 落盘再以 file_ref 提交，避免慢上传节点把 /chat/stream 撑超时触发 uncertain。
const INLINE_TOTAL_BUDGET_BYTES = 1 * 1024 * 1024;
const PROTOCOL_MAX_UPLOAD_BYTES = 128 * 1024 * 1024;
const PRESENTATION_GRACE_MS = 35_000;
const IDLE_TEXT_REPLY_GRACE_MS = 6_000;
const SENTINEL_POLL_ACTIVE_MS = 3_000;
const SENTINEL_POLL_BG_MS = 8_000;
const SENTINEL_REQUEST_TIMEOUT_MS = 15_000;
const CHAT_STREAM_REQUEST_TIMEOUT_MS = 90_000;
const SUBMIT_VERIFY_WAIT_MS = 2_500;
const MAX_READ_RECONNECTS = 6;
const READ_RECONNECT_BASE_DELAY_MS = 1_500;
const READ_RECONNECT_MAX_DELAY_MS = 15_000;
const READ_RECONNECT_CONNECT_TIMEOUT_MS = 40_000;
const RESUME_VERIFY_TIMEOUT_MS = 25_000;
const MAX_DOWNLOAD_CHUNK_RETRIES = 5;
const TRANSIENT_SERVER_ERROR_RE =
  /(?:internal\s+(?:server\s+)?error|bad\s+gateway|gateway\s+timeout|\b50[0234]\b|timed?\s*out|timeout|upstream|temporarily|try\s+again|overloaded|service\s+unavailable)/i;
const COMPLETED_SUCCESS_TEXT_RE =
  /(?<!生)成功(?!能)|已完成|已生成|已[产產]生|(?:生成|作成|処理|レンダリング|ダウンロード|変換)完了|生成しました|완료|생성되었|erfolgreich|terminé|completado|concluído|completato|успешно|\b(?:completed|successfully|succeeded)\b/i;

export interface ProtocolClientLike {
  capabilities: string[];
  connect(): Promise<void>;
  subscribe(): Promise<void>;
  request(
    method: string,
    reqPath: string,
    body?: object,
    timeoutMs?: number,
    service?: number,
  ): Promise<{ status: number; body: Buffer; headers?: Record<string, string> }>;
  drainEvents(): Array<Record<string, unknown>>;
  uploadFileRef(
    data: Buffer,
    mime: string,
    filename: string,
  ): Promise<{ type: 'file_ref'; mime_type: string; path: string; filename: string }>;
  downloadBytes(
    resourcePath: string,
    maxBytes?: number,
    startOffset?: number,
    onChunk?: (chunk: Buffer, nextOffset: number) => void,
  ): Promise<Uint8Array>;
  listPendingApprovalsResult?(
    timeoutMs?: number,
  ): Promise<{ ok: true; items: SentinelApprovalItem[] } | { ok: false; status?: number; error: string }>;
  listPendingApprovals?(timeoutMs?: number): Promise<SentinelApprovalItem[]>;
  decideApproval?(
    approvalId: string,
    decision: 'allow_once' | 'deny',
    opts?: {
      expectedMessageRevision?: number | string;
      decisionOptions?: SentinelApprovalDecisionOption[];
    },
    timeoutMs?: number,
  ): Promise<{ ok: boolean; status: number }>;
  isClosed(): boolean;
  getDisconnectError(): Error | null;
  close(): void;
}

export interface GeneratedMediaCandidate {
  path: string;
  kind: DeliverableMediaKind;
  mime: string;
}

function normalizeSandboxPath(raw: unknown): string | null {
  if (typeof raw !== 'string' || !raw) return null;
  let remote: string;
  let uri: string;
  if (raw.startsWith('sandbox://')) {
    remote = raw.slice('sandbox://'.length);
    uri = raw;
  } else if (raw.startsWith('workspace/')) {
    remote = raw;
    uri = `sandbox://${raw}`;
  } else {
    return null;
  }
  // 排除用户自行上传的参考素材目录
  if (remote.startsWith('workspace/user/')) return null;
  return uri;
}

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif']);
const AUDIO_EXTS = new Set(['.wav', '.mp3', '.m4a', '.ogg', '.flac', '.aac']);

function inferKind(resource: Record<string, unknown>, uri: string): DeliverableMediaKind | null {
  const mime = String(resource.mime ?? resource.mime_type ?? '').toLowerCase();
  if (mime.startsWith('video/')) return 'video';
  if (mime.startsWith('image/')) return 'image';
  if (mime.startsWith('audio/')) return 'audio';
  const ext = path.posix.extname(uri).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return null;
}

/**
 * 从 Noise 订阅事件 payload 中递归提取 Muse 生成的沙箱成品路径（自动忽略用户上传目录）。
 */
export function extractGeneratedMediaCandidates(
  value: unknown,
  out: GeneratedMediaCandidate[] = [],
): GeneratedMediaCandidate[] {
  if (!value) return out;
  if (Array.isArray(value)) {
    for (const item of value) extractGeneratedMediaCandidates(item, out);
    return out;
  }
  if (typeof value !== 'object') return out;

  const obj = value as Record<string, unknown>;
  let metaObj: Record<string, unknown> | null = null;
  if (typeof obj.metadata === 'string' && obj.metadata.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(obj.metadata);
      if (parsed && typeof parsed === 'object') {
        metaObj = parsed as Record<string, unknown>;
        extractGeneratedMediaCandidates(metaObj, out);
      }
    } catch {
      // ignore non-JSON metadata
    }
  } else if (obj.metadata && typeof obj.metadata === 'object') {
    metaObj = obj.metadata as Record<string, unknown>;
  }

  const rawPath =
    obj.path ??
    obj.uri ??
    obj.url ??
    obj.src ??
    obj.file_path ??
    obj.sandbox_path ??
    obj.media_path ??
    obj.image_path ??
    obj.video_path ??
    obj.audio_path ??
    metaObj?.path ??
    metaObj?.uri ??
    metaObj?.url;
  const uri = normalizeSandboxPath(rawPath);
  if (uri && !out.some((item) => item.path === uri)) {
    const merged: Record<string, unknown> = {
      ...metaObj,
      ...obj,
      mime: obj.mime ?? obj.mime_type ?? metaObj?.mime ?? metaObj?.mime_type,
    };
    const kind = inferKind(merged, uri);
    if (kind) {
      out.push({
        path: uri,
        kind,
        mime: String(merged.mime ?? ''),
      });
    }
  }

  // 兜底：部分视频/图片 presentation 仅在 data.fallback_text 的 Markdown 中携带 sandbox:// 路径
  if (typeof obj.fallback_text === 'string' && obj.fallback_text.includes('sandbox://')) {
    const matches = obj.fallback_text.match(/sandbox:\/\/workspace\/[^\s)"'<>]+/g) ?? [];
    for (const rawMatch of matches) {
      const cleanMatch = rawMatch.replace(/[.,;!?]+$/, '');
      const normalized = normalizeSandboxPath(cleanMatch);
      if (!normalized || out.some((item) => item.path === normalized)) continue;
      const kind = inferKind({}, normalized);
      if (kind) {
        out.push({ path: normalized, kind, mime: '' });
      }
    }
  }

  for (const [k, child] of Object.entries(obj)) {
    if (k === 'request' || k === 'data_base64') continue;
    extractGeneratedMediaCandidates(child, out);
  }
  return out;
}

function shouldUploadAsFileRef(
  byteLen: number,
  inlineBytesUsed: number,
): boolean {
  // 统一把单次 /chat/stream 内联附件总和控制在 1 MiB 内，超出部分一律先走 512 KB 分片 /fs/write file_ref
  return inlineBytesUsed + byteLen > INLINE_TOTAL_BUDGET_BYTES;
}

function detectFailureKind(text: string): 'quota' | 'rate' | 'request' | 'region' | null {
  const kind = museLimitKind(text);
  if (kind === 'quota') return 'quota';
  if (kind === 'rate') return 'rate';
  if (kind === 'request') return 'request';
  if (isMuseRegionRestrictedText(text)) return 'region';
  return null;
}

/**
 * 判断 Muse 回复是否属于「前置正在生成/渲染」状态气泡：
 * 此类回复会先触发一次 message_done，真正成片将在数十至数百秒后以 presentation 事件补发，绝不可提前判失败。
 */
export function isPreGenerationStatusText(text: string): boolean {
  const s = text.trim();
  if (!s) return false;
  if (hasMuseNonDeliveryFailureCue(s) || isMuseServiceBusyText(s)) return false;
  if (/(?:无法|無法|不能|抱歉|申し訳|できま|죄송|불가|leider|kann nicht|désolé|impossible|lo siento|no puedo|sorry|cannot|can't|unable to|refus|violat|policy)/i.test(s)) return false;
  return /(?:正在(?:为你|为您|為你|為您)?(?:生成|制作|製作|渲染|绘制|繪製|创建|創建|处理|處理)|开始(?:生成|制作|渲染)|稍候|请稍等|請稍等|生成(?:して|中)|作成(?:して|中)|レンダリング|しばらくお待ち|생성(?:하고| 중)|만들고 있|잠시만 기다려|erstell|generier|wird erstellt|en cours de génération|génération en cours|generando|creando|gerando|criando|generazione in corso|генерация|generating|creating|rendering|working on|starting to (?:generate|create|render)|i['’]ll (?:generate|create|make|render))/i.test(
    s,
  );
}

/**
 * 清理纯协议返回的辅助说明文案，防止 Muse 文案中偶发链接或敏感词被回执校验器误拒，
 * 进而中断已经完成生成的视频/图片收取。
 */
export function sanitizeProtocolSampleText(raw: string): string {
  const cleaned = raw
    .replace(/(?:https?:\/\/|blob:|file:\/\/|www\.)\S+/gi, '[链接已省略]')
    .replace(
      /\b(?:authorization|cookie|bearer|password|api[_ -]?key|token)\b|密[码碼]|验证码|驗證碼|密[钥鑰]|金鑰|パスワード|認証コード|秘密鍵/gi,
      '[已脱敏]',
    )
    .trim();
  if (!cleaned) return '纯协议后台生成已完成';
  return cleaned.length > 4000 ? `${cleaned.slice(0, 3990)}…` : cleaned;
}

function sanitizeShortField(raw: unknown, maxLen = 220): string {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/(?:https?:\/\/|blob:|file:\/\/|www\.)\S+/gi, '[链接已省略]')
    .replace(
      /\b(?:authorization|cookie|bearer|password|api[_ -]?key|token)\b|密[码碼]|验证码|驗證碼|密[钥鑰]|金鑰|パスワード|認証コード|秘密鍵/gi,
      '[已脱敏]',
    )
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? `${cleaned.slice(0, maxLen - 1)}…` : cleaned;
}

function formatByteSize(val: unknown): string {
  if (typeof val === 'number' && Number.isFinite(val) && val > 0) {
    if (val >= 1024 * 1024) return `${(val / (1024 * 1024)).toFixed(1)} MB`;
    if (val >= 1024) return `${Math.round(val / 1024)} KB`;
    return `${val} B`;
  }
  return sanitizeShortField(val, 40);
}

const APPROVAL_RESOLVED_EVENT_RE = /(?:resolved|decided|cleared|dismissed|approved|denied|cancelled|canceled|completed|closed)/i;
const APPROVAL_EVENT_RE = /(?:approval|permission|consent|confirm)/i;
const MULTILINGUAL_APPROVAL_TEXT_RE =
  /approval|permission|confirm|批准|审批|審批|授权|授權|承認が必要|承認待ち|許可が必要|要承認|승인|허가|genehmigung|erlaubnis|autorisation|aprobación|aprovação|approvazione|разрешение|подтверждение/i;
const IDLE_ACTIVITY_RE = /^(?:idle|ready|connected|online|standby|done|completed|waiting_for_user|awaiting_input|waiting_for_input|paused|needs_input|input_required)$/i;
const ACTIVE_ACTIVITY_RE = /^(?:making_something|working|responding|composing|thinking|running|generating|rendering|processing|planning|executing|searching|compacting)$/i;
const TERMINAL_OR_PAUSED_TASK_STATUS_RE = /^(?:idle|completed|done|failed|error|cancelled|canceled|paused|suspended|waiting_for_input|awaiting_input|waiting_for_user|needs_input)$/i;

function isApprovalActivity(code: string, activityText = ''): boolean {
  const norm = code.trim().toLowerCase();
  if (norm === 'needs_approval' || APPROVAL_EVENT_RE.test(norm)) return true;
  if (ACTIVE_ACTIVITY_RE.test(norm) || IDLE_ACTIVITY_RE.test(norm) || norm === 'waiting_for_subagents') {
    return false;
  }
  return Boolean(activityText && MULTILINGUAL_APPROVAL_TEXT_RE.test(activityText));
}

/**
 * 从 Noise 订阅事件中提取 Muse 授权/确认请求（如公开链接上传授权、高风险工具确认）。
 */
export function extractApprovalFromEvent(
  eventName: string,
  payload: Record<string, unknown>,
): { kind: 'requested'; approval: PublicUpload } | { kind: 'cleared' } | null {
  const lowerName = eventName.toLowerCase();
  if (APPROVAL_EVENT_RE.test(lowerName)) {
    if (APPROVAL_RESOLVED_EVENT_RE.test(lowerName)) {
      return { kind: 'cleared' };
    }
    const status = String(payload.status ?? payload.decision ?? payload.state ?? '').toLowerCase();
    if (status && APPROVAL_RESOLVED_EVENT_RE.test(status)) {
      return { kind: 'cleared' };
    }
    return { kind: 'requested', approval: parseApprovalPayload(payload) };
  }

  if (lowerName === 'agent.status') {
    const code = String(payload.activity_code ?? payload.status ?? '').toLowerCase();
    const activityText = String(payload.activity_text ?? '');
    if (isApprovalActivity(code, activityText)) {
      return { kind: 'requested', approval: parseApprovalPayload(payload) };
    }
  }

  if (lowerName === 'task.status') {
    const status = String(payload.status ?? '').toLowerCase();
    if (APPROVAL_EVENT_RE.test(status)) {
      return { kind: 'requested', approval: parseApprovalPayload(payload) };
    }
  }

  // 部分授权卡可能嵌套在 delta.presentation / delta.interactive / delta.tool_* 中
  const kindField = String(payload.kind ?? payload.type ?? (payload.data as Record<string, unknown> | undefined)?.type ?? '').toLowerCase();
  if (APPROVAL_EVENT_RE.test(kindField) && !APPROVAL_RESOLVED_EVENT_RE.test(kindField)) {
    return { kind: 'requested', approval: parseApprovalPayload(payload) };
  }
  return null;
}

function parseApprovalPayload(payload: Record<string, unknown>): PublicUpload {
  const nested =
    (payload.approval && typeof payload.approval === 'object' ? payload.approval : null) ??
    (payload.request && typeof payload.request === 'object' ? payload.request : null) ??
    (payload.data && typeof payload.data === 'object' ? payload.data : null);
  const src = (nested ?? payload) as Record<string, unknown>;
  const args = src.args && typeof src.args === 'object' ? (src.args as Record<string, unknown>) : undefined;
  const rawFile =
    src.file ??
    src.filename ??
    src.file_name ??
    src.path ??
    args?.file ??
    args?.filename ??
    args?.path ??
    src.title ??
    src.action ??
    src.tool_name ??
    src.description ??
    payload.title ??
    payload.description;
  const fileText = sanitizeShortField(
    typeof rawFile === 'string' && rawFile.includes('/') ? rawFile.split('/').pop() : rawFile,
    180,
  ) || 'Muse 正在等待授权确认';
  const size = formatByteSize(src.size ?? src.file_size ?? src.bytes ?? args?.size);
  const expires = sanitizeShortField(
    src.expires ?? src.expires_in ?? src.expiry ?? src.ttl ?? args?.expires ?? args?.expires_in,
    60,
  );
  const rawId = src.approval_id ?? src.id ?? payload.approval_id ?? payload.id;
  const approvalId =
    typeof rawId === 'string' && /^[^\x00-\x1f\x7f\s]{1,160}$/.test(rawId.trim()) ? rawId.trim() : undefined;
  return {
    file: fileText,
    size,
    expires,
    requestedAt: new Date().toISOString(),
    ...(approvalId ? { approvalId } : {}),
  };
}

/**
 * 从 Noise 事件中提取 Muse 给出的候选选项/交互按钮（如「生成蓝橙视频」「先不做」）。
 */
export function extractInteractiveOptions(value: unknown, out: string[] = [], depth = 0): string[] {
  if (!value || depth > 5 || out.length >= 12) return out;
  if (Array.isArray(value)) {
    for (const item of value) extractInteractiveOptions(item, out, depth + 1);
    return out;
  }
  if (typeof value !== 'object') return out;

  const obj = value as Record<string, unknown>;
  const listKeys = ['options', 'choices', 'suggestions', 'quick_replies', 'quickReplies', 'buttons', 'actions'];
  for (const key of listKeys) {
    const arr = obj[key];
    if (!Array.isArray(arr)) continue;
    for (const entry of arr) {
      if (out.length >= 12) break;
      let rawLabel = '';
      if (typeof entry === 'string') {
        rawLabel = entry;
      } else if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        const cand = rec.label ?? rec.title ?? rec.text ?? rec.value ?? rec.prompt;
        if (typeof cand === 'string') rawLabel = cand;
      }
      const clean = sanitizeShortField(rawLabel, 220);
      if (clean && !out.includes(clean)) out.push(clean);
    }
  }

  for (const [k, child] of Object.entries(obj)) {
    if (k === 'request' || k === 'data_base64' || listKeys.includes(k)) continue;
    if (child && typeof child === 'object') {
      extractInteractiveOptions(child, out, depth + 1);
    }
  }
  return out;
}

function extractTranscriptText(payload: Record<string, unknown>): string {
  const transcript = payload.transcript;
  if (!transcript || typeof transcript !== 'object') return '';
  const messages = (transcript as { messages?: unknown }).messages;
  if (!Array.isArray(messages)) return '';
  // 仅取最后一条 user 消息之后的本轮助手回复，防止历史轮次额度提示污染当前任务
  let startIdx = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg && typeof msg === 'object' && String((msg as { role?: unknown }).role ?? '').toLowerCase() === 'user') {
      startIdx = i + 1;
      break;
    }
  }
  const parts: string[] = [];
  for (let i = startIdx; i < messages.length; i++) {
    const msg = messages[i];
    if (!msg || typeof msg !== 'object') continue;
    const role = String((msg as { role?: unknown }).role ?? '').toLowerCase();
    if (role === 'user') continue;
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (const part of content) {
      if (part && typeof part === 'object' && (part as { type?: unknown }).type === 'text') {
        const text = (part as { text?: unknown }).text;
        if (typeof text === 'string' && text.trim()) parts.push(text);
      }
    }
  }
  return parts.join('\n').trim();
}

export interface NativeProtocolWorkerOptions {
  task: ProjectTask;
  loadCookies: () => Promise<{ cookies: Record<string, string>; cookiesExp: Record<string, number> }>;
  saveCookies: (
    cookies: Record<string, string>,
    cookiesExp: Record<string, number>,
  ) => Promise<void>;
  resolveProxyPort: () =>
    | { ok: boolean; port: number | null; proxyHost?: string; requireProxy: boolean }
    | Promise<{ ok: boolean; port: number | null; proxyHost?: string; requireProxy: boolean }>;
  userAgent: string;
  acceptLanguage: string;
  maxGenerationMs?: number;
  submitVerifyWaitMs?: number;
  maxReadReconnects?: number;
  readReconnectDelayMs?: number;
  readReconnectConnectTimeoutMs?: number;
  resumeVerifyTimeoutMs?: number;
  openFallbackPage?: () => Promise<PoolWorker>;
  openAccountPage?: () => void;
  clientFactory?: (opts: HatchNoiseClientOptions) => ProtocolClientLike;
}

/**
 * 原生纯协议后台制作 Worker：
 * - 直接复用本机隔离分区 Cookie 与账号独立 mihomo 端口，零外部服务依赖
 * - 遇到 Confidential VM 自动回退到隐藏网页 Worker（openFallbackPage），不丢单
 * - 精准识别额度耗尽并触发 ProjectDesk 自动重建上下文与切备用号
 */
export function createNativeProtocolWorker(opts: NativeProtocolWorkerOptions): PoolWorker {
  const expectKind: DeliverableMediaKind = outputMediaKind(opts.task.output);

  let client: ProtocolClientLike | null = null;
  let fallbackWorker: PoolWorker | null = null;
  let closed = false;
  let nodeId = '';
  let submitted = false;
  let submittedAt = 0;
  const seenSeq = new Set<string | number>();
  const baselinePaths = new Set<string>();
  const baselineApprovalIds = new Set<string>();
  const textParts: string[] = [];
  const candidates: GeneratedMediaCandidate[] = [];
  const extractedOptions: string[] = [];
  const bufferedEvents: Array<Record<string, unknown>> = [];
  let pendingApproval: PublicUpload | null = null;
  let externalApproval: PublicUpload | null = null;
  let pendingSentinelApprovals: SentinelApprovalItem[] = [];
  let lastAgentActivityIsApproval = false;
  let lastSentinelPollAt = 0;
  let sentinelDirty = false;
  let sawTurnStarted = false;
  let sawToolOrPlaceholder = false;
  let subagentActive = false;
  let rootTaskActive = false;
  let sawRootTaskStatus = false;
  let sawExplicitIdle = false;
  let idleSince = 0;
  let lastDoneMessageId = '';
  let presentationReady = false;
  let done = false;
  let doneAt = 0;
  let progress = 15;
  let terminalFailure: 'quota' | 'login' | 'rate' | 'region' | 'service_busy' | 'failed' | null = null;
  let terminalRetryAt: number | undefined;
  let terminalErrorText: string | undefined;
  let selectedResourcePath: string | null = null;
  let readReconnectAttempts = 0;
  let nextReadReconnectAt = 0;
  let lastDisconnectErr: Error | null = null;
  let reconnectedSinceLastIngest = false;
  let resumedMode = false;
  let resumedAt = 0;
  let downloadPath = '';
  let downloadOffset = 0;
  let downloadChunks: Buffer[] = [];
  let settledSample: {
    text: string;
    options: string[];
    expires: string[];
    streaming: boolean;
    media: Array<{ kind: DeliverableMediaKind; label: string }>;
  } | null = null;
  // 生产环境不对慢速生成或长视频设固定时长上限，仅依靠 Muse 状态事件与 Noise 心跳保活判活；
  // 若调用方/单测显式传入 maxGenerationMs，则按其执行。
  const maxGenerationMs = opts.maxGenerationMs ?? Number.POSITIVE_INFINITY;
  const submitVerifyWaitMs = opts.submitVerifyWaitMs ?? SUBMIT_VERIFY_WAIT_MS;
  const maxReadReconnects = opts.maxReadReconnects ?? MAX_READ_RECONNECTS;
  const readReconnectDelayMs = opts.readReconnectDelayMs ?? READ_RECONNECT_BASE_DELAY_MS;
  const readReconnectConnectTimeoutMs = opts.readReconnectConnectTimeoutMs ?? READ_RECONNECT_CONNECT_TIMEOUT_MS;
  const resumeVerifyTimeoutMs = opts.resumeVerifyTimeoutMs ?? RESUME_VERIFY_TIMEOUT_MS;

  const ensureClient = async (connectOpts?: {
    wakeVm?: boolean;
    timeoutMs?: number;
  }): Promise<ProtocolClientLike> => {
    if (closed) throw new Error('后台任务已取消');
    if (client && !client.isClosed()) return client;
    if (client) {
      client.close();
      client = null;
    }
    const proxy = await opts.resolveProxyPort();
    if (closed) throw new Error('后台任务已取消');
    if (proxy.requireProxy && (!proxy.ok || proxy.port === null)) {
      throw new MuseProtocolProxyError('账号节点代理未就绪');
    }
    const { cookies, cookiesExp } = await opts.loadCookies();
    if (closed) throw new Error('后台任务已取消');
    if (!cookies.hatch_sess && !cookies[ONE_TAP_COOKIE]) {
      throw new MuseProtocolAuthError('该账号尚未登录 Muse');
    }
    const factory = opts.clientFactory ?? ((cOpts) => new HatchNoiseClient(cOpts));
    const nextClient = factory({
      cookies,
      cookiesExp,
      localProxyPort: proxy.port,
      localProxyHost: proxy.proxyHost,
      requireProxy: proxy.requireProxy,
      userAgent: opts.userAgent,
      acceptLanguage: opts.acceptLanguage,
      onCookiesUpdated: opts.saveCookies,
      ...(connectOpts?.wakeVm !== undefined ? { wakeVm: connectOpts.wakeVm } : {}),
    });
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const connectAndSub = (async () => {
        await nextClient.connect();
        if (closed) {
          nextClient.close();
          throw new Error('后台任务已取消');
        }
        await nextClient.subscribe();
        if (closed) {
          nextClient.close();
          throw new Error('后台任务已取消');
        }
      })();
      if (connectOpts?.timeoutMs && Number.isFinite(connectOpts.timeoutMs)) {
        await Promise.race([
          connectAndSub,
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              nextClient.close();
              reject(new MuseProtocolError('纯协议重连建连超时'));
            }, connectOpts.timeoutMs);
          }),
        ]);
      } else {
        await connectAndSub;
      }
    } catch (err) {
      nextClient.close();
      throw err;
    } finally {
      if (timer) clearTimeout(timer);
    }
    client = nextClient;
    return nextClient;
  };

  const activateFallback = async (): Promise<PoolWorker | null> => {
    if (closed || !opts.openFallbackPage) return null;
    if (client) {
      client.close();
      client = null;
    }
    const opened = await opts.openFallbackPage();
    if (closed) {
      opened.close();
      return null;
    }
    fallbackWorker = opened;
    return fallbackWorker;
  };

  const snapshotHistoricalBaseline = (activeClient: ProtocolClientLike) => {
    const historical = activeClient.drainEvents();
    for (const event of historical) {
      const seq = event.seq;
      if (typeof seq === 'number' || typeof seq === 'string') {
        seenSeq.add(seq);
      }
      const payload = event.payload;
      if (payload && typeof payload === 'object') {
        for (const item of extractGeneratedMediaCandidates(payload)) {
          baselinePaths.add(item.path);
        }
      }
    }
    textParts.length = 0;
    candidates.length = 0;
    extractedOptions.length = 0;
    bufferedEvents.length = 0;
    pendingApproval = null;
    externalApproval = null;
    pendingSentinelApprovals = [];
    lastAgentActivityIsApproval = false;
    lastSentinelPollAt = 0;
    sentinelDirty = false;
    sawTurnStarted = false;
    sawToolOrPlaceholder = false;
    subagentActive = false;
    rootTaskActive = false;
    sawRootTaskStatus = false;
    sawExplicitIdle = false;
    idleSince = 0;
    lastDoneMessageId = '';
    presentationReady = false;
    done = false;
    doneAt = 0;
    progress = 15;
    terminalFailure = null;
    terminalRetryAt = undefined;
    terminalErrorText = undefined;
    selectedResourcePath = null;
    readReconnectAttempts = 0;
    nextReadReconnectAt = 0;
    lastDisconnectErr = null;
    reconnectedSinceLastIngest = false;
    resumedMode = false;
    resumedAt = 0;
    downloadPath = '';
    downloadOffset = 0;
    downloadChunks = [];
    settledSample = null;
  };

  const toPublicUploadFromSentinel = (items: SentinelApprovalItem[]): PublicUpload | null => {
    if (!items.length) return null;
    const first = items[0]!;
    return {
      file: first.file || first.title || 'Muse 正在等待授权确认',
      size: first.size || '',
      expires: first.expires || '',
      approvalId: first.id,
      requestedAt:
        first.requestedAtMs && Number.isFinite(first.requestedAtMs)
          ? new Date(first.requestedAtMs).toISOString()
          : pendingApproval?.requestedAt || new Date().toISOString(),
      ...(first.title ? { title: first.title } : {}),
      ...(first.summary ? { summary: first.summary } : {}),
      ...(items.length > 1 ? { pendingCount: items.length } : {}),
      ...(client?.decideApproval ? { canDecide: true } : {}),
    };
  };

  const markApprovalCleared = () => {
    const hadApproval = pendingApproval !== null || externalApproval !== null || pendingSentinelApprovals.length > 0;
    pendingApproval = null;
    externalApproval = null;
    pendingSentinelApprovals = [];
    if (hadApproval) {
      // 授权刚解决后重置静默宽限起点，防止用户审批耗时超过宽限期导致 read() 误判无成片退出
      if (done) doneAt = Date.now();
      idleSince = 0;
      sawExplicitIdle = false;
    }
  };

  const applySentinelList = (rows: SentinelApprovalItem[], authoritative = false) => {
    const active = rows.filter(
      (item) =>
        !baselineApprovalIds.has(item.id) ||
        (item.requestedAtMs !== undefined && submittedAt > 0 && item.requestedAtMs >= submittedAt - 5_000),
    );
    pendingSentinelApprovals = active;
    if (active.length > 0) {
      pendingApproval = toPublicUploadFromSentinel(active);
      subagentActive = false;
      rootTaskActive = false;
    } else if (authoritative && (pendingApproval?.approvalId || (!lastAgentActivityIsApproval && !externalApproval))) {
      markApprovalCleared();
    }
  };

  const refreshSentinelApprovals = async (force = false) => {
    if (
      !client ||
      client.isClosed() ||
      (!client.listPendingApprovalsResult && !client.listPendingApprovals) ||
      !submitted
    ) {
      return;
    }
    const now = Date.now();
    const minInterval = pendingApproval || externalApproval ? SENTINEL_POLL_ACTIVE_MS : SENTINEL_POLL_BG_MS;
    if (!force && !sentinelDirty && now - lastSentinelPollAt < minInterval) return;
    sentinelDirty = false;
    lastSentinelPollAt = now;
    try {
      if (client.listPendingApprovalsResult) {
        const res = await client.listPendingApprovalsResult(SENTINEL_REQUEST_TIMEOUT_MS);
        if (res.ok) {
          applySentinelList(res.items, true);
        }
        // 查询超时或报错绝不冒充「权威为空」，保持已有授权提示并在下一周期重试
        return;
      }
      const rows = await client.listPendingApprovals!(SENTINEL_REQUEST_TIMEOUT_MS);
      applySentinelList(rows, true);
    } catch {
      // Sentinel 为可选服务，临时不可用或超时绝不中断主聊天跟踪，也绝不误清已捕获的授权
    }
  };

  const eventMatchesNodeId = (event: Record<string, unknown>, targetNodeId: string): boolean => {
    const payload = event.payload;
    if (!payload || typeof payload !== 'object') return false;
    const ctx = (payload as Record<string, unknown>).chat_context as Record<string, unknown> | undefined;
    return typeof ctx?.device_id === 'string' && ctx.device_id === targetNodeId;
  };

  /**
   * 当 /chat/stream 在分片已写出后遇到响应超时、断流或 5xx 时，
   * 先检查现有事件流，必要时重连一次拉取 /chat/subscribe 回放核对本轮 node_id：
   * 只要观测到匹配 device_id === nodeId 的事件，即可 100% 确认已送达并无感恢复为 sent。
   */
  const verifySubmittedTurnByNodeId = async (
    currentClient: ProtocolClientLike,
    targetNodeId: string,
  ): Promise<boolean> => {
    const pollClient = async (target: ProtocolClientLike): Promise<boolean> => {
      const deadline = Date.now() + submitVerifyWaitMs;
      while (!closed) {
        const drained = target.drainEvents();
        if (drained.length > 0) {
          bufferedEvents.push(...drained);
          if (drained.some((evt) => eventMatchesNodeId(evt, targetNodeId))) {
            return true;
          }
        }
        if (target.isClosed() || Date.now() >= deadline) return false;
        await new Promise((r) => setTimeout(r, Math.min(150, Math.max(10, deadline - Date.now()))));
      }
      return false;
    };

    if (!currentClient.isClosed()) {
      if (await pollClient(currentClient)) return true;
    }
    if (closed) return false;
    try {
      if (client === currentClient) {
        client.close();
        client = null;
      } else {
        currentClient.close();
      }
      const freshClient = await ensureClient();
      return await pollClient(freshClient);
    } catch {
      return false;
    }
  };

  const ingestEvents = () => {
    if (!client || !submitted) return;
    const drained = client.drainEvents();
    const events =
      bufferedEvents.length > 0 ? [...bufferedEvents.splice(0, bufferedEvents.length), ...drained] : drained;
    for (const event of events) {
      const seq = event.seq;
      if (typeof seq === 'number' || typeof seq === 'string') {
        if (seenSeq.has(seq)) continue;
        seenSeq.add(seq);
      }
      const name = String(event.event ?? event.type ?? '');
      const payload = event.payload;
      if (name === 'res' || !payload || typeof payload !== 'object') continue;
      const p = payload as Record<string, unknown>;
      const ctx = p.chat_context as Record<string, unknown> | undefined;
      const deviceId =
        typeof ctx?.device_id === 'string' && ctx.device_id.length > 0 ? ctx.device_id : null;
      if (deviceId === nodeId) {
        sawTurnStarted = true;
        resumedMode = false;
      }
      const isApprovalEvent = APPROVAL_EVENT_RE.test(name);
      // 历史回放可能在 /chat/stream 后异步到达；在收到本轮 nodeId 首个事件前，
      // 任何不携带本轮 device_id 的内容/媒体事件（含 device_id 为空的旧 presentation）都归入历史基线，绝不误判为本次新成片。
      // （task.status / agent.status / approval 事件属于账号级实时状态广播，不含 chat_context.device_id，放行给状态机追踪。）
      if (!sawTurnStarted && name !== 'task.status' && name !== 'agent.status' && !isApprovalEvent) {
        if (
          name === 'delta.presentation' ||
          name === 'delta.message_done' ||
          name === 'delta.tool_done' ||
          name === 'delta.placeholder'
        ) {
          for (const item of extractGeneratedMediaCandidates(p)) {
            baselinePaths.add(item.path);
          }
        }
        continue;
      }
      const ours = deviceId === null || deviceId === nodeId;

      if (ours) {
        if (name.toLowerCase() === 'approvals.snapshot') {
          const snapshotItems = parseSentinelApprovalsResponse(p);
          applySentinelList(snapshotItems, true);
          sentinelDirty = true;
          continue;
        }
        const approvalEvt = extractApprovalFromEvent(name, p);
        if (approvalEvt?.kind === 'requested') {
          const enriched: PublicUpload = {
            ...approvalEvt.approval,
            ...(approvalEvt.approval.approvalId && client?.decideApproval ? { canDecide: true } : {}),
          };
          // 保留信息更具体的授权详情，避免无文件名的 agent.status 覆盖具体文件名或 Sentinel 真实 ID
          if (!pendingApproval || (!pendingApproval.approvalId && enriched.approvalId) ||
              (!pendingApproval.approvalId && !pendingApproval.size && enriched.size) ||
              (!pendingApproval.approvalId && pendingApproval.file === 'Muse 正在等待授权确认' && enriched.file !== 'Muse 正在等待授权确认')) {
            pendingApproval = enriched;
          }
          sentinelDirty = true;
          subagentActive = false;
          rootTaskActive = false;
        } else if (approvalEvt?.kind === 'cleared') {
          markApprovalCleared();
        }
      }

      if (name === 'agent.status') {
        const code = String(p.activity_code ?? p.status ?? '').toLowerCase();
        const activityText = String(p.activity_text ?? '');
        const subCount = Number(p.count ?? 0);
        if (isApprovalActivity(code, activityText)) {
          lastAgentActivityIsApproval = true;
          sentinelDirty = true;
          subagentActive = false;
          rootTaskActive = false;
        } else if (code === 'waiting_for_subagents' || subCount > 0) {
          lastAgentActivityIsApproval = false;
          if (pendingApproval) {
            if (!client?.listPendingApprovalsResult && !client?.listPendingApprovals && !pendingApproval.approvalId && !externalApproval) {
              markApprovalCleared();
            } else {
              // 不直接清空待决审批，先触发 Sentinel 权威复核；若确已处理则由 refreshSentinelApprovals 清理
              sentinelDirty = true;
            }
          }
          sawToolOrPlaceholder = true;
          subagentActive = true;
          rootTaskActive = true;
          sawExplicitIdle = false;
          idleSince = 0;
          progress = Math.max(progress, 60);
        } else if (ACTIVE_ACTIVITY_RE.test(code)) {
          lastAgentActivityIsApproval = false;
          if (pendingApproval) {
            if (!client?.listPendingApprovalsResult && !client?.listPendingApprovals && !pendingApproval.approvalId && !externalApproval) {
              markApprovalCleared();
            } else {
              sentinelDirty = true;
            }
          }
          sawToolOrPlaceholder = true;
          rootTaskActive = true;
          sawExplicitIdle = false;
          idleSince = 0;
          progress = Math.max(progress, 45);
        } else if (IDLE_ACTIVITY_RE.test(code) || (!code && subCount === 0)) {
          lastAgentActivityIsApproval = false;
          if (pendingApproval) sentinelDirty = true;
          subagentActive = false;
          rootTaskActive = false;
          sawExplicitIdle = true;
          if (!idleSince) idleSince = Date.now();
        }
      }

      if (name === 'task.status') {
        const isRoot = !p.root_agent_id || p.agent_id === p.root_agent_id;
        const activeSub = Number(p.active_subagent_count ?? 0);
        const taskStatus = String(p.status ?? '').toLowerCase();
        if (isRoot) sawRootTaskStatus = true;
        if (APPROVAL_EVENT_RE.test(taskStatus)) {
          lastAgentActivityIsApproval = true;
          sentinelDirty = true;
          subagentActive = false;
          rootTaskActive = false;
        } else if (activeSub > 0) {
          // 根任务或子代理等待审批期间 task.status 仍可能持续上报 running/active_subagent_count，
          // 严禁在此清除 pendingApproval，只标脏交由 Sentinel 权威复核。
          if (pendingApproval) sentinelDirty = true;
          sawToolOrPlaceholder = true;
          subagentActive = true;
          rootTaskActive = true;
          sawExplicitIdle = false;
          idleSince = 0;
          progress = Math.max(progress, 60);
        } else if (taskStatus === 'running' || taskStatus === 'pending_init') {
          if (pendingApproval) sentinelDirty = true;
          sawToolOrPlaceholder = true;
          if (isRoot) {
            rootTaskActive = true;
            sawExplicitIdle = false;
            idleSince = 0;
          }
          progress = Math.max(progress, 30);
        } else if (isRoot && TERMINAL_OR_PAUSED_TASK_STATUS_RE.test(taskStatus)) {
          if (pendingApproval) sentinelDirty = true;
          subagentActive = false;
          rootTaskActive = false;
          sawExplicitIdle = true;
          if (!idleSince) idleSince = Date.now();
        }
      }

      if (name === 'delta.text_append' && ours) {
        const delta = typeof p.text === 'string' ? p.text : '';
        if (delta) {
          const joined = textParts.join('');
          if (!reconnectedSinceLastIngest || delta.length < 12 || !joined.includes(delta)) {
            textParts.push(delta);
          }
          progress = Math.max(progress, 35);
        }
      }

      if (ours && (name.startsWith('delta.') || name === 'message.assistant')) {
        for (const opt of extractInteractiveOptions(p)) {
          if (!extractedOptions.includes(opt) && extractedOptions.length < 12) {
            extractedOptions.push(opt);
          }
        }
      }

      if (
        ours &&
        (name === 'delta.presentation' ||
          name === 'delta.message_done' ||
          name === 'delta.tool_done' ||
          name === 'delta.placeholder')
      ) {
        const extracted = extractGeneratedMediaCandidates(p).filter(
          (item) => !baselinePaths.has(item.path),
        );
        let addedTargetMedia = false;
        for (const item of extracted) {
          if (!candidates.some((c) => c.path === item.path)) {
            candidates.push(item);
            if (item.kind === expectKind) addedTargetMedia = true;
          }
        }
        if (name === 'delta.tool_done' || name === 'delta.placeholder') {
          sawToolOrPlaceholder = true;
          progress = Math.max(progress, 65);
        }
        if (name === 'delta.presentation' && addedTargetMedia) {
          pendingApproval = null;
          presentationReady = true;
        }
      }

      if (name === 'delta.message_done' && ours) {
        const status = typeof p.status === 'string' ? p.status : undefined;
        const msgId = typeof p.message_id === 'string' ? p.message_id : '';
        const transcriptText = extractTranscriptText(p);
        if (transcriptText) {
          const joined = textParts.join('').trim();
          if (!joined || (reconnectedSinceLastIngest && transcriptText.length >= joined.length)) {
            textParts.length = 0;
            textParts.push(transcriptText);
          } else if (!joined.includes(transcriptText)) {
            textParts.push(transcriptText);
          }
        }
        const errText = [
          typeof p.error === 'string' ? p.error : JSON.stringify(p.error ?? ''),
          typeof p.reason === 'string' ? p.reason : '',
          textParts.join(''),
        ].join(' ');
        if (status && status !== 'completed') {
          const failureKind = detectFailureKind(errText);
          terminalFailure =
            failureKind === 'quota'
              ? 'quota'
              : failureKind === 'rate'
                ? 'rate'
                : failureKind === 'region'
                  ? 'region'
                  : isMuseServiceBusyText(errText) || TRANSIENT_SERVER_ERROR_RE.test(errText)
                    ? 'service_busy'
                    : 'failed';
          terminalErrorText = errText.trim().slice(0, 480) || undefined;
          if (failureKind === 'quota') terminalRetryAt = parseQuotaRetryAtFromText(errText);
          continue;
        }
        done = true;
        if (!doneAt || (msgId && msgId !== lastDoneMessageId)) {
          doneAt = Date.now();
          if (msgId) lastDoneMessageId = msgId;
        }
        progress = Math.max(progress, 85);
      }

      if (name === 'delta.message_removed' && ours) {
        terminalFailure = 'failed';
      }
    }
  };

  const sendChatItems = async (
    activeClient: ProtocolClientLike,
    items: Array<Record<string, unknown>>,
  ): Promise<Awaited<ReturnType<PoolWorker['submit']>>> => {
    snapshotHistoricalBaseline(activeClient);
    baselineApprovalIds.clear();
    if (activeClient.listPendingApprovals) {
      try {
        const existingApprovals = await activeClient.listPendingApprovals(4_000);
        for (const item of existingApprovals) baselineApprovalIds.add(item.id);
      } catch {
        // ignore Sentinel baseline probe errors
      }
    }
    nodeId = crypto.randomUUID();
    try {
      const res = await activeClient.request(
        'POST',
        '/chat/stream',
        { items, node_id: nodeId, capabilities: {} },
        CHAT_STREAM_REQUEST_TIMEOUT_MS,
      );
      if (res.status === 401 || res.status === 403) return { state: 'login' };
      if (res.status !== 200) {
        const bodyText = res.body.toString('utf8');
        const limit = detectFailureKind(bodyText);
        const headerRetryAt = parseRetryAfterHeader(res.headers?.['retry-after']);
        if (limit === 'quota') {
          const retryAt = headerRetryAt ?? parseQuotaRetryAtFromText(bodyText);
          return {
            state: 'quota',
            ...(retryAt ? { retryAt } : {}),
            errorText: bodyText.trim().slice(0, 480),
          };
        }
        if (res.status === 429 || limit === 'rate') {
          return { state: 'rate', ...(headerRetryAt ? { retryAt: headerRetryAt } : {}) };
        }
        if (res.status >= 500) {
          if (await verifySubmittedTurnByNodeId(activeClient, nodeId)) {
            submitted = true;
            submittedAt = Date.now();
            return { state: 'sent', remoteId: nodeId };
          }
          return { state: 'uncertain' };
        }
        return { state: 'blocked' };
      }
      submitted = true;
      submittedAt = Date.now();
      return { state: 'sent', remoteId: nodeId };
    } catch (err) {
      // Noise 分片尚未完整写出前就断线，服务端重组器绝不可能收到完整请求，可安全换号重排
      if (err instanceof MuseProtocolError && err.framesSentComplete === false) {
        return { state: 'offline' };
      }
      if (await verifySubmittedTurnByNodeId(activeClient, nodeId)) {
        submitted = true;
        submittedAt = Date.now();
        return { state: 'sent', remoteId: nodeId };
      }
      return { state: 'uncertain' };
    }
  };

  return {
    async inspect(): Promise<Inspection> {
      if (fallbackWorker) return fallbackWorker.inspect();
      try {
        await ensureClient();
        return { state: 'ready', preview: null };
      } catch (err) {
        if (err instanceof MuseCvmUnsupportedError) {
          const fb = await activateFallback();
          if (fb) return fb.inspect();
          return { state: 'blocked', preview: null };
        }
        if (err instanceof MuseProtocolAuthError) {
          return { state: 'login', preview: null };
        }
        if (err instanceof MuseProtocolRateLimitError) {
          return { state: 'rate', preview: null };
        }
        if (err instanceof MuseProtocolProxyError) {
          return { state: 'offline', preview: null };
        }
        return { state: 'offline', preview: null };
      }
    },

    async submit(preview, paths) {
      if (fallbackWorker) return fallbackWorker.submit(preview, paths);
      let uploads;
      try {
        uploads = await loadUploads(paths, PROTOCOL_MAX_UPLOAD_BYTES);
      } catch {
        return { state: 'attachment' };
      }

      let activeClient: ProtocolClientLike;
      try {
        activeClient = await ensureClient();
      } catch (err) {
        if (err instanceof MuseCvmUnsupportedError) {
          const fb = await activateFallback();
          if (fb) {
            const insp = await fb.inspect();
            if (insp.state === 'ready') return fb.submit(insp.preview, paths);
            if (insp.state === 'login' || insp.state === 'quota' || insp.state === 'rate') {
              return { state: insp.state };
            }
            return { state: 'blocked' };
          }
          return { state: 'blocked' };
        }
        if (err instanceof MuseProtocolAuthError) return { state: 'login' };
        return { state: 'missing' };
      }

      const items: Array<Record<string, unknown>> = [];
      let inlineBytesUsed = 0;
      for (const file of uploads) {
        const raw = Buffer.from(file.data ?? '', 'base64');
        if (shouldUploadAsFileRef(raw.length, inlineBytesUsed)) {
          try {
            items.push(await activeClient.uploadFileRef(raw, file.type, file.name));
          } catch (err) {
            if (err instanceof MuseProtocolAuthError) return { state: 'login' };
            if (err instanceof MuseProtocolRateLimitError) return { state: 'rate' };
            // /fs/write 发生在 /chat/stream 之前，此时 100% 未向 Muse 发送任务；标记节点离线以便账号池自动换健康号重排
            return { state: 'offline' };
          }
        } else {
          inlineBytesUsed += raw.length;
          items.push({
            type: file.type.startsWith('image/') ? 'image' : 'file',
            mime_type: file.type,
            data_base64: file.data,
            filename: file.name,
          });
        }
      }
      items.push({ type: 'text', text: opts.task.prompt });

      // 提交前先排空订阅回放的历史事件与旧成品路径，杜绝把账号以往旧视频误当成本次新成片
      return sendChatItems(activeClient, items);
    },

    async resume(savedNodeId: string) {
      const cleanId = savedNodeId.trim();
      if (!cleanId) throw new Error('缺少原任务会话标识，无法续追');
      nodeId = cleanId;
      submitted = true;
      submittedAt = Date.now();
      resumedMode = true;
      resumedAt = Date.now();
      sawTurnStarted = false;
      seenSeq.clear();
      baselinePaths.clear();
      baselineApprovalIds.clear();
      textParts.length = 0;
      candidates.length = 0;
      extractedOptions.length = 0;
      bufferedEvents.length = 0;
      pendingApproval = null;
      externalApproval = null;
      pendingSentinelApprovals = [];
      terminalFailure = null;
      terminalRetryAt = undefined;
      terminalErrorText = undefined;
      selectedResourcePath = null;
      settledSample = null;
      done = false;
      doneAt = 0;
      progress = 30;
      try {
        await ensureClient({ wakeVm: false, timeoutMs: readReconnectConnectTimeoutMs });
        sentinelDirty = true;
        ingestEvents();
      } catch (err) {
        if (err instanceof MuseProtocolAuthError) throw err;
        lastDisconnectErr = err instanceof Error ? err : new Error(String(err));
      }
    },

    async replyOption(optionText: string) {
      if (fallbackWorker?.replyOption) return fallbackWorker.replyOption(optionText);
      const clean = optionText.trim();
      if (!clean) return { state: 'blocked' };
      let activeClient: ProtocolClientLike;
      try {
        activeClient = await ensureClient();
      } catch (err) {
        if (err instanceof MuseProtocolAuthError) return { state: 'login' };
        if (err instanceof MuseProtocolRateLimitError) return { state: 'rate' };
        return { state: 'offline' };
      }
      return sendChatItems(activeClient, [{ type: 'text', text: clean }]);
    },

    getPartialReply() {
      if (fallbackWorker?.getPartialReply) return fallbackWorker.getPartialReply();
      const rawText = textParts.join('').trim();
      if (!rawText && extractedOptions.length === 0) return null;
      return {
        text: rawText ? sanitizeProtocolSampleText(rawText) : 'Muse 已返回部分选项或说明',
        options: [...extractedOptions],
      };
    },

    async read() {
      if (fallbackWorker) return fallbackWorker.read();
      ingestEvents();
      if (reconnectedSinceLastIngest && textParts.length > 0 && done) {
        reconnectedSinceLastIngest = false;
      }

      if (terminalFailure) {
        const rawErrDisplay = textParts.join('').trim() || terminalErrorText || '';
        const errSample = rawErrDisplay
          ? {
              text: sanitizeProtocolSampleText(rawErrDisplay),
              options: [...extractedOptions],
              expires: [],
              streaming: false,
              media: [],
            }
          : null;
        return {
          sample: errSample,
          failure: terminalFailure,
          ...(terminalRetryAt ? { retryAt: terminalRetryAt } : {}),
          ...(terminalErrorText ? { errorText: terminalErrorText } : {}),
        };
      }

      const matching = candidates.filter((c) => c.kind === expectKind);
      if (matching.length > 0 && (presentationReady || done)) {
        pendingApproval = null;
        pendingSentinelApprovals = [];
        if (!selectedResourcePath || !settledSample) {
          selectedResourcePath = matching[matching.length - 1]!.path;
          const sanitized = sanitizeProtocolSampleText(textParts.join(''));
          // 若同条回复既有成品又附带「本次用完最后额度」提醒，避免被 dialogue 误判为 request_limit 阻塞下载
          const safeText = museLimitKind(sanitized) ? '纯协议后台生成已完成' : sanitized;
          settledSample = {
            text: safeText,
            options: [],
            expires: [],
            streaming: false,
            media: [{ kind: expectKind, label: expectKind === 'video' ? '视频' : expectKind === 'audio' ? '音频' : '图片' }],
          };
        }
        return {
          progress: 100,
          sample: settledSample,
        };
      }

      await refreshSentinelApprovals(false);

      const activeApproval = pendingApproval ?? externalApproval;
      if (activeApproval) {
        return {
          progress,
          sample: { approval: activeApproval },
        };
      }

      if (done) {
        const fullText = textParts.join('').trim();
        const limit = detectFailureKind(fullText);
        if (limit === 'quota') {
          const retryAt = parseQuotaRetryAtFromText(fullText);
          return {
            sample: null,
            failure: 'quota',
            ...(retryAt ? { retryAt } : {}),
            errorText: fullText.slice(0, 480),
          };
        }
        if (limit === 'rate') {
          return { sample: null, failure: 'rate' };
        }
        if (limit === 'region') {
          return {
            sample: null,
            failure: 'region',
            errorText: fullText.slice(0, 480),
          };
        }
        if (limit === 'request') {
          return { sample: null, failure: 'failed' };
        }
        // 只要 Muse 主任务或后台子代理仍在运行，就不设固定时长上限，耐心等待长视频/慢速生成结束；
        // 若 Muse 明确回到空闲态并给出选项、服务繁忙提示或文字建议（未启动生成），及时回传给工作台与主 Agent，避免卡死。
        const stillWorking =
          subagentActive ||
          rootTaskActive ||
          (!sawRootTaskStatus && !sawExplicitIdle && (sawToolOrPlaceholder || isPreGenerationStatusText(fullText)));
        if (!stillWorking) {
          const confirmedServiceBusy =
            isMuseServiceBusyText(fullText) &&
            !COMPLETED_SUCCESS_TEXT_RE.test(fullText) &&
            (hasMuseNonDeliveryFailureCue(fullText) ||
              !/正在重试|正在重試|排队中|排隊中|retrying|still working/i.test(fullText));
          if (confirmedServiceBusy) {
            return {
              progress,
              settled: true,
              failure: 'service_busy',
              errorText: fullText.slice(0, 480),
              sample: {
                text: sanitizeProtocolSampleText(fullText),
                options: [...extractedOptions],
                expires: [],
                streaming: false,
                media: [],
              },
            };
          }
          if (extractedOptions.length > 0) {
            return {
              progress,
              settled: true,
              sample: {
                text: sanitizeProtocolSampleText(fullText || 'Muse 给出了候选选项，请查看并决定'),
                options: [...extractedOptions],
                expires: [],
                streaming: false,
                media: [],
              },
            };
          }
          const finishedAt = Math.max(doneAt, idleSince);
          const graceMs =
            sawExplicitIdle && fullText && !isPreGenerationStatusText(fullText)
              ? IDLE_TEXT_REPLY_GRACE_MS
              : PRESENTATION_GRACE_MS;
          if (client && !client.isClosed() && Date.now() - finishedAt >= graceMs) {
            if (fullText) {
              return {
                progress,
                settled: true,
                noMediaReply: true,
                sample: {
                  text: sanitizeProtocolSampleText(fullText),
                  options: [],
                  expires: [],
                  streaming: false,
                  media: [],
                },
              };
            }
            return { sample: null, failure: 'failed' };
          }
        }
      }

      if (
        Number.isFinite(maxGenerationMs) &&
        submittedAt > 0 &&
        Date.now() - submittedAt >= maxGenerationMs
      ) {
        const fullText = textParts.join('').trim();
        if (detectFailureKind(fullText) === 'quota') {
          const retryAt = parseQuotaRetryAtFromText(fullText);
          return {
            sample: null,
            failure: 'quota',
            ...(retryAt ? { retryAt } : {}),
            errorText: fullText.slice(0, 480),
          };
        }
        return { sample: null, failure: 'failed' };
      }

      if (submitted && (!client || client.isClosed())) {
        lastDisconnectErr = client?.getDisconnectError() ?? lastDisconnectErr ?? new Error('纯协议连接中断');
        if (Date.now() < nextReadReconnectAt) {
          return { sample: { userTurn: true }, progress };
        }
        readReconnectAttempts += 1;
        if (client) {
          client.close();
          client = null;
        }
        try {
          // 断线重连跳过冗余 VM 唤醒轮询并严格限时 40s，避免被外层 90s 操作超时硬暂停
          await ensureClient({ wakeVm: false, timeoutMs: readReconnectConnectTimeoutMs });
          readReconnectAttempts = 0;
          nextReadReconnectAt = 0;
          lastDisconnectErr = null;
          sentinelDirty = true;
          reconnectedSinceLastIngest = true;
          if (done) doneAt = Date.now();
          // 给重连后的 /chat/subscribe 短暂时间接收服务端回放事件，立即在本次 read 消费
          await new Promise((r) => setTimeout(r, Math.min(300, readReconnectDelayMs)));
          ingestEvents();
          if (terminalFailure) {
            const rawErrDisplay = textParts.join('').trim() || terminalErrorText || '';
            return {
              sample: rawErrDisplay
                ? {
                    text: sanitizeProtocolSampleText(rawErrDisplay),
                    options: [...extractedOptions],
                    expires: [],
                    streaming: false,
                    media: [],
                  }
                : null,
              failure: terminalFailure,
              ...(terminalRetryAt ? { retryAt: terminalRetryAt } : {}),
              ...(terminalErrorText ? { errorText: terminalErrorText } : {}),
            };
          }
          const postReconnectMatching = candidates.filter((c) => c.kind === expectKind);
          if (postReconnectMatching.length > 0 && (presentationReady || done)) {
            pendingApproval = null;
            pendingSentinelApprovals = [];
            selectedResourcePath = postReconnectMatching[postReconnectMatching.length - 1]!.path;
            const sanitized = sanitizeProtocolSampleText(textParts.join(''));
            const safeText = museLimitKind(sanitized) ? '纯协议后台生成已完成' : sanitized;
            settledSample = {
              text: safeText,
              options: [],
              expires: [],
              streaming: false,
              media: [{ kind: expectKind, label: expectKind === 'video' ? '视频' : expectKind === 'audio' ? '音频' : '图片' }],
            };
            return { progress: 100, sample: settledSample };
          }
          return { sample: { userTurn: true }, progress };
        } catch (err) {
          if (err instanceof MuseProtocolAuthError) {
            return { sample: null, failure: 'login' };
          }
          if (err instanceof MuseProtocolRateLimitError) {
            return { sample: null, failure: 'rate' };
          }
          lastDisconnectErr = err instanceof Error ? err : new Error(String(err));
          if (readReconnectAttempts >= maxReadReconnects) {
            throw lastDisconnectErr;
          }
          nextReadReconnectAt =
            Date.now() +
            Math.min(
              READ_RECONNECT_MAX_DELAY_MS,
              readReconnectDelayMs * 2 ** Math.max(0, readReconnectAttempts - 1),
            );
          return { sample: { userTurn: true }, progress };
        }
      }

      // 重启续追模式下若长时间未在回放事件流中匹配到原 nodeId 且无活跃任务/审批，安全退出让用户核对，绝不空转或重发
      if (
        resumedMode &&
        !sawTurnStarted &&
        !rootTaskActive &&
        !subagentActive &&
        candidates.length === 0 &&
        !pendingApproval &&
        client &&
        !client.isClosed() &&
        Date.now() - resumedAt >= resumeVerifyTimeoutMs
      ) {
        throw new Error('重启后未在会话回放中找到原任务，请核对原对话，勿重复提交');
      }

      return { sample: { userTurn: true }, progress };
    },

    async collect(sample) {
      if (fallbackWorker) return fallbackWorker.collect(sample);
      if (!selectedResourcePath) {
        throw new Error('尚未获取到可下载的沙箱成品路径');
      }
      if (downloadPath !== selectedResourcePath) {
        downloadPath = selectedResourcePath;
        downloadOffset = 0;
        downloadChunks = [];
      }
      let lastErr: unknown;
      for (let attempt = 1; attempt <= MAX_DOWNLOAD_CHUNK_RETRIES; attempt++) {
        if (closed) throw new Error('后台任务已取消');
        try {
          const activeClient =
            client && !client.isClosed()
              ? client
              : await ensureClient({ wakeVm: false, timeoutMs: readReconnectConnectTimeoutMs });
          let streamedViaChunks = false;
          const directBytes = await activeClient.downloadBytes(
            selectedResourcePath,
            128 * 1024 * 1024,
            downloadOffset,
            (chunk, nextOffset) => {
              streamedViaChunks = true;
              downloadChunks.push(chunk);
              downloadOffset = nextOffset;
            },
          );
          if (streamedViaChunks || downloadChunks.length > 0) {
            const full =
              !streamedViaChunks && directBytes.length > 0
                ? new Uint8Array(Buffer.concat([...downloadChunks, Buffer.from(directBytes)]))
                : new Uint8Array(Buffer.concat(downloadChunks));
            downloadChunks = [];
            downloadOffset = 0;
            return full;
          }
          return directBytes;
        } catch (err) {
          lastErr = err;
          if (
            err instanceof MuseProtocolAuthError ||
            (err instanceof Error && err.message.includes('成品大小超过'))
          ) {
            throw err;
          }
          // 中途分片失败时关闭断连隧道并在下轮循环直接从 downloadOffset 续传，保留已下载字节
          if (client) {
            client.close();
            client = null;
          }
          if (attempt < MAX_DOWNLOAD_CHUNK_RETRIES) {
            await new Promise((r) => setTimeout(r, Math.min(4_000, readReconnectDelayMs * attempt)));
          }
        }
      }
      throw lastErr instanceof Error ? lastErr : new Error('下载成品中断');
    },

    async decideApproval(decision: 'allow_once' | 'deny', approvalId?: string) {
      if (fallbackWorker?.decideApproval) {
        return fallbackWorker.decideApproval(decision, approvalId);
      }
      const activeClient = client && !client.isClosed() ? client : await ensureClient();
      if (!activeClient.decideApproval) {
        throw new Error('当前协议通道暂不支持卡片直批，请点击「去 Muse 授权」在原页处理');
      }
      if (
        pendingSentinelApprovals.length === 0 ||
        (approvalId && !pendingSentinelApprovals.some((item) => item.id === approvalId))
      ) {
        await refreshSentinelApprovals(true);
      }
      const targets: SentinelApprovalItem[] = approvalId
        ? pendingSentinelApprovals.filter((item) => item.id === approvalId)
        : [...pendingSentinelApprovals];
      if (targets.length === 0 && approvalId) {
        targets.push({
          id: approvalId,
          title: 'Muse 授权确认',
          summary: '',
          file: '',
          size: '',
          expires: '',
          decisionOptions: [{ kind: 'allow_once' }, { kind: 'deny' }],
        });
      }
      if (targets.length === 0) {
        pendingApproval = null;
        return { decided: 0, remaining: 0 };
      }
      let decided = 0;
      for (const item of targets) {
        const res = await activeClient.decideApproval(item.id, decision, {
          expectedMessageRevision: item.messageRevision,
          decisionOptions: item.decisionOptions,
        });
        if (!res.ok && res.status !== 404 && res.status !== 409) {
          throw new Error(`Muse 审批提交失败 (HTTP ${res.status})，请重试或去 Muse 原页处理`);
        }
        decided += 1;
      }
      await refreshSentinelApprovals(true);
      if (pendingSentinelApprovals.length === 0) {
        markApprovalCleared();
      }
      return { decided, remaining: pendingSentinelApprovals.length };
    },

    reportExternalApproval(approval: PublicUpload | null) {
      if (approval) {
        externalApproval = {
          ...approval,
          requestedAt: approval.requestedAt || externalApproval?.requestedAt || new Date().toISOString(),
        };
        sentinelDirty = true;
      } else {
        externalApproval = null;
        if (pendingApproval && !pendingApproval.approvalId) {
          sentinelDirty = true;
        }
      }
    },

    canReveal() {
      return Boolean(fallbackWorker?.reveal || opts.openAccountPage);
    },

    reveal() {
      if (fallbackWorker?.reveal) {
        fallbackWorker.reveal();
        return;
      }
      if (opts.openAccountPage) {
        opts.openAccountPage();
        return;
      }
      throw new Error('当前任务正在后台纯协议静默生成，无需打开网页对话');
    },

    close() {
      closed = true;
      fallbackWorker?.close();
      fallbackWorker = null;
      client?.close();
      client = null;
    },
  };
}
