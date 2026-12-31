/**
 * Batch Muse account email-OTP import parser and retry helpers.
 * Supports one account per line: `email | https://inbox-url`
 * Tolerates `----`, tabs, commas, semicolons, runs of spaces, blank lines, and `#`/`//` comments.
 */

import { allocateNextAccountNumbers, formatSlotNumber } from './accountNaming';

export interface MuseBatchOtpItem {
  /** 1-based source line number. */
  line: number;
  /** Optional explicit slot/account hint (e.g. "Muse-05" or "05") for in-place overwrite. */
  targetHint?: string;
  email: string;
  /** HTTPS URL of the web inbox receiving Muse/Meta login verification codes. */
  inboxUrl: string;
}

export interface MuseBatchOtpParseError {
  line: number;
  reason: 'missing-inbox' | 'bad-email' | 'bad-url' | 'duplicate';
}

export type MuseAutoLoginFailure =
  | 'no-email-field'
  | 'email-rejected'
  | 'no-code-field'
  | 'inbox-unreachable'
  | 'code-timeout'
  | 'code-rejected'
  | 'needs-human'
  | 'proxy-blocked'
  | 'account-busy'
  | 'cancelled'
  | 'timeout'
  | 'error';

export interface MuseAutoLoginStartInput {
  clientRequestId?: string;
  /** Existing account ID to overwrite in place (keeps slot name, proxy, pool & project bindings). */
  targetAccountId?: string;
  /** Regenerate browser fingerprint when overwriting an existing slot (recommended for replacing banned accounts). */
  regenerateFingerprint?: boolean;
  accountName: string;
  groupName?: string;
  email: string;
  inboxUrl: string;
  importKey?: string;
  nodeKeywordFilter?: string;
  proxyMode?: 'node' | 'system';
  addToGlobalPool?: boolean;
}

export interface MuseAutoLoginResult {
  ok: boolean;
  accountId?: string;
  accountName?: string;
  boundNodeName?: string | null;
  reason?: MuseAutoLoginFailure;
  /** Login window stays alive (hidden) so user can click to open and pass human verification. */
  canShow?: boolean;
  errorMessage?: string;
}

export interface MuseAutoLoginEvent {
  clientRequestId?: string;
  accountId: string;
  phase: 'opening' | 'reading-baseline' | 'submitting-email' | 'polling-code' | 'submitting-code' | 'needs-human' | 'signed-in' | 'window-closed';
  signedIn?: boolean;
  windowClosed?: boolean;
}

const EMAIL_RE = /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/;
// 匹配 URL，但遇到 3 个及以上连续连字符（---- 卡密分隔符）、竖线、空白、中文括号/全角标点即停止，
// 同时保留 URL 路径中的合法双连字符（如 /my--inbox/delta）
const URL_TOKEN_RE = /https?:\/\/(?:(?!-{3,})[^\s|,，;；【】（）「」<>])+/gi;
const SEP_SPLIT_RE = /\s*(?:\||-{2,}|\t|,|，|；|;)\s*|\s+/;
const EMAIL_LABEL_PREFIX_RE = /^(?:账号|帳號|邮箱|郵箱|卡密|account|email|mail|user(?:name)?)\s*[:：=]\s*/i;
const IGNORED_HINT_LABEL_RE = /^(?:账号|帳號|邮箱|郵箱|卡密|验证码网址|驗證碼網址|接码网址|接碼網址|收件箱|account|email|mail|url|link)$/i;
const NON_INBOX_HOST_RE = /^(?:[\w-]+\.)*(?:muse\.ai|meta\.com|facebook\.com|instagram\.com)$/i;
const TWO_FA_PATH_RE = /^\/2fa(?:\/|$)/i;

function isPrivateOrLoopbackHost(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local')) return true;
  if (h === '::1' || h === '0:0:0:0:0:0:0:1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) {
    return true;
  }
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(h);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 127 || a === 10 || a === 0) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
  }
  return false;
}

export function isSafePublicInboxUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return false;
  if (parsed.username || parsed.password) return false;
  if (isPrivateOrLoopbackHost(parsed.hostname)) return false;
  return true;
}

export function isTempMailPlusUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'tempmail.plus' || host === 'www.tempmail.plus';
  } catch {
    return false;
  }
}

export function extractAcalmsToken(rawUrl: string): string | null {
  try {
    const parsed = new URL(rawUrl);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'redeem.acalms.com' && !host.endsWith('.acalms.com')) return null;
    const m = /^\/(?:a|api\/code|api\/v1\/code)\/([^/?#\s]+)/.exec(parsed.pathname);
    if (!m?.[1]) return null;
    const token = decodeURIComponent(m[1]).trim();
    return /^[A-Za-z0-9._@+-]{6,160}$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

export function isYich9CodeUrl(rawUrl: string): boolean {
  try {
    const host = new URL(rawUrl).hostname.toLowerCase();
    return host === 'code.yich9.com' || host.endsWith('.yich9.com');
  } catch {
    return false;
  }
}

/** 识别 XMmail 裸 IP HTTP 接码接口（如 http://192.0.2.10:8080/api/mail/<uuid>） */
export function isXmmailApiUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    return /^\/api\/mail\/[A-Za-z0-9_-]{8,128}\/?$/.test(parsed.pathname);
  } catch {
    return false;
  }
}

function isNonInboxReferenceUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    if (NON_INBOX_HOST_RE.test(parsed.hostname)) return true;
    if (TWO_FA_PATH_RE.test(parsed.pathname)) return true;
    return false;
  } catch {
    return false;
  }
}

export function parseMuseBatchOtp(text: string): {
  items: MuseBatchOtpItem[];
  errors: MuseBatchOtpParseError[];
  skippedProseLines: number;
} {
  const items: MuseBatchOtpItem[] = [];
  const errors: MuseBatchOtpParseError[] = [];
  const seen = new Set<string>();
  let skippedProseLines = 0;

  text.split(/\r?\n/).forEach((raw, index) => {
    const line = index + 1;
    const trimmed = raw.replace(/^\uFEFF/, '').trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) return;

    // 扫描整行所有 URL，跳过教程中常提到的 muse.ai / meta.com / 2fa 页面，选取真正的接码收件箱 URL
    const urlMatches = [...trimmed.matchAll(URL_TOKEN_RE)];
    let chosenMatch: RegExpExecArray | undefined;
    let rawUrl: string | undefined;
    for (const m of urlMatches) {
      const cleaned = m[0].replace(/[-–—.,，;；:：！?？]+$/, '').replace(/(?<!#)!+$/, '');
      if (!isNonInboxReferenceUrl(cleaned)) {
        chosenMatch = m;
        rawUrl = cleaned;
        break;
      }
    }

    // 剥离行内所有 URL 后再提取邮箱，避免教程文本干扰
    let withoutUrls = trimmed;
    for (let i = urlMatches.length - 1; i >= 0; i--) {
      const m = urlMatches[i]!;
      const start = m.index ?? 0;
      withoutUrls = `${withoutUrls.slice(0, start)} ${withoutUrls.slice(start + m[0].length)}`;
    }
    const rawParts = withoutUrls.split(SEP_SPLIT_RE).filter(Boolean);
    let emailIdx = -1;
    let email: string | undefined;
    for (let i = 0; i < rawParts.length; i++) {
      const stripped = rawParts[i]!.replace(EMAIL_LABEL_PREFIX_RE, '').trim();
      if (EMAIL_RE.test(stripped) && !/^https?:/i.test(stripped)) {
        emailIdx = i;
        email = stripped;
        break;
      }
    }

    // 纯标题、分割线、教程说明或邀请码行（既无邮箱也无有效接码链接）：静默跳过，不刷红错
    if (!email && !rawUrl) {
      skippedProseLines += 1;
      return;
    }

    // 仅有教程链接（如“2.提取验证码方式：把邮箱账户输入到网站里提取验证码 https://code.yich9.com/”）且不含邮箱、不含分隔符：视作说明行跳过
    if (!email && rawUrl && !/[|]|-{2,}|\t/.test(trimmed) && /教程|说明|提取|输入|打开|步骤|情况|通用要求|Q群/i.test(trimmed)) {
      skippedProseLines += 1;
      return;
    }

    if (!email) {
      errors.push({ line, reason: 'bad-email' });
      return;
    }
    if (!rawUrl || !chosenMatch) {
      errors.push({ line, reason: 'missing-inbox' });
      return;
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      errors.push({ line, reason: 'bad-url' });
      return;
    }
    if (!isSafePublicInboxUrl(parsed.toString())) {
      errors.push({ line, reason: 'bad-url' });
      return;
    }

    const key = email.toLowerCase();
    if (seen.has(key)) {
      errors.push({ line, reason: 'duplicate' });
      return;
    }
    seen.add(key);

    // Optional explicit target slot hint before the email column (e.g. "Muse-05 | email | url" or "05 | email | url")
    let targetHint: string | undefined;
    if (emailIdx > 0) {
      const candidate = rawParts
        .slice(0, emailIdx)
        .join(' ')
        .replace(/^[\[\(（#]+|[\]\)）:：]+$/g, '')
        .trim();
      if (
        candidate &&
        candidate.length <= 40 &&
        !/^https?:/i.test(candidate) &&
        !IGNORED_HINT_LABEL_RE.test(candidate)
      ) {
        targetHint = candidate;
      }
    }

    items.push({ line, ...(targetHint ? { targetHint } : {}), email, inboxUrl: parsed.toString() });
  });

  return { items, errors, skippedProseLines };
}

/** Masked email (`abc***@example.com`) for logs and UI rows. */
export function maskEmail(email: string): string {
  const [local = '', domain = ''] = email.split('@');
  if (!domain) return '***';
  return `${local.slice(0, Math.min(3, local.length))}***@${domain}`;
}

const LOGIN_CODE_RE =
  /(?:code|验证码|驗證碼|安全码|安全碼|登录码|登入碼|代码|コード)\D{0,40}?(\d{6}|\d(?: \d){5})(?!\d)|(?<!\d)(\d{6})(?!\d)\s*(?:is your|是你的|为你的|為你的)/gi;
const MAIL_ARRIVAL_TIME_RE =
  /(?:邮件时间|郵件時間|发件时间|發件時間|收件时间|收件時間|received(?:\s+at)?|sent(?:\s+at)?)\s*[:：]\s*(\d{4}[/-]\d{1,2}[/-]\d{1,2}\s+\d{1,2}:\d{2}(?::\d{2})?)/i;

export interface InboxOtpEntry {
  code: string;
  /** Arrival marker (e.g. mail_id, email timestamp, or occurrence count) so repeated identical 6-digit codes from newly arrived emails are still detected. */
  marker?: string;
}

export interface InboxOtpSnapshot {
  codes: string[];
  entries: InboxOtpEntry[];
}

/** Extract 6-digit verification codes from rendered web-inbox innerText (in page order). */
export function extractLoginCodes(text: string): string[] {
  const out: string[] = [];
  const push = (raw: string | undefined) => {
    if (!raw) return;
    const digits = raw.replace(/\s+/g, '');
    if (/^\d{6}$/.test(digits) && !out.includes(digits)) {
      out.push(digits);
    }
  };
  for (const m of text.matchAll(LOGIN_CODE_RE)) {
    push(m[1] ?? m[2]);
  }
  return out;
}

/** Extract both unique codes and arrival-marked entries from an HTML inbox page snapshot. */
export function extractInboxOtpSnapshotFromText(
  text: string,
  directCodes: readonly string[] = [],
): InboxOtpSnapshot {
  const codes: string[] = [];
  const entries: InboxOtpEntry[] = [];
  const pushCode = (digits: string) => {
    if (/^\d{6}$/.test(digits) && !codes.includes(digits)) codes.push(digits);
  };

  for (const raw of directCodes) {
    const clean = raw.replace(/\s+/g, '');
    if (/^\d{6}$/.test(clean)) pushCode(clean);
  }

  const occurrences: string[] = [];
  for (const m of text.matchAll(LOGIN_CODE_RE)) {
    const digits = (m[1] ?? m[2] ?? '').replace(/\s+/g, '');
    if (/^\d{6}$/.test(digits)) {
      pushCode(digits);
      occurrences.push(digits);
    }
  }

  const mailTimeMatch = MAIL_ARRIVAL_TIME_RE.exec(text);
  const mailTime = mailTimeMatch?.[1]?.trim();
  if (mailTime && codes[0]) {
    entries.push({ code: codes[0], marker: `mt:${mailTime}:${codes[0]}` });
  }

  // Track per-code occurrence count so list-based inboxes (e.g. multiple "Use code 606722" rows) detect newly arrived duplicates
  const seenCounts = new Map<string, number>();
  for (const code of occurrences) {
    const nextCount = (seenCounts.get(code) ?? 0) + 1;
    seenCounts.set(code, nextCount);
    entries.push({ code, marker: `cnt:${code}:${nextCount}` });
  }

  for (const code of codes) {
    if (!entries.some((e) => e.code === code)) {
      entries.push({ code });
    }
  }

  return { codes, entries };
}

/** Return the first code not already present in the baseline inbox snapshot. */
export function pickFreshCode(before: readonly string[], now: readonly string[]): string | undefined {
  const seen = new Set(before);
  return now.find((c) => !seen.has(c));
}

/**
 * Pick a newly arrived verification code from `now` compared against `before`.
 * Handles Meta's habit of reusing the exact same 6-digit code across consecutive emails
 * by checking arrival markers (`mail_id`, `邮件时间`, or row count) in addition to code value.
 */
export function pickFreshInboxCode(
  before: InboxOtpSnapshot,
  now: InboxOtpSnapshot,
): string | undefined {
  const beforeCodes = new Set(before.codes);
  const beforeMarkers = new Set(
    before.entries.map((e) => e.marker).filter((m): m is string => Boolean(m)),
  );
  for (const entry of now.entries) {
    if (entry.marker && !beforeMarkers.has(entry.marker)) {
      return entry.code;
    }
    if (!beforeCodes.has(entry.code)) {
      return entry.code;
    }
  }
  return pickFreshCode(before.codes, now.codes);
}

export const MUSE_AUTO_LOGIN_MAX_ATTEMPTS = 3;

const RETRYABLE_FAILURES: ReadonlySet<MuseAutoLoginFailure> = new Set([
  'no-email-field',
  'email-rejected',
  'inbox-unreachable',
  'code-timeout',
  'code-rejected',
  'timeout',
  'error',
]);

export function shouldAutoRetryOtp(
  reason: MuseAutoLoginFailure | undefined,
  attempt: number,
): boolean {
  if (!reason || attempt >= MUSE_AUTO_LOGIN_MAX_ATTEMPTS) return false;
  return RETRYABLE_FAILURES.has(reason);
}

export function otpRetryDelayMs(attempt: number, random: () => number = Math.random): number {
  const base = Math.min(4_000 * 2 ** Math.max(0, attempt - 1), 30_000);
  return base + Math.floor(random() * 1_000);
}

/** Non-reversible SHA-256 hash key for duplicate-import detection without storing raw emails. */
export async function museOtpImportKey(email: string): Promise<string> {
  const data = new TextEncoder().encode(`muse-workbench-otp-import:${email.trim().toLowerCase()}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return Array.from(new Uint8Array(digest).slice(0, 16), (b) => b.toString(16).padStart(2, '0')).join('');
}

export const OTP_FAILURE_LABELS: Record<MuseAutoLoginFailure | 'window-closed', string> = {
  'no-email-field': '登录页未出现邮箱输入框',
  'email-rejected': 'Muse 未接受该邮箱地址',
  'no-code-field': '未出现验证码输入框',
  'inbox-unreachable': '无法打开临时收件箱页面',
  'code-timeout': '超时未收到新验证码',
  'code-rejected': '验证码被拒绝或已过期',
  'needs-human': '触发人机验证，请点「打开窗口」手动完成',
  'proxy-blocked': '代理节点未就绪，已阻断直连',
  'account-busy': '该账号正在后台制片，请等待本单完成后再覆盖登录',
  cancelled: '已取消',
  timeout: '等待登录完成超时',
  error: '登录过程出现异常',
  'window-closed': '验证窗口已关闭',
};

export interface OtpTargetAccountLite {
  id: string;
  name: string;
}

export type OtpBatchMatchReason =
  | 'explicit-slot'
  | 'same-email-expired'
  | 'same-email-force'
  | 'same-email-healthy'
  | 'replace-expired'
  | 'create-new';

export interface OtpPlannedTarget {
  action: 'create' | 'overwrite' | 'skip';
  matchReason: OtpBatchMatchReason;
  targetAccountId?: string;
  accountName: string;
  /** True when the email hash differs from the previous OTP binding on this slot (e.g. swapping accounts). */
  isDifferentEmail?: boolean;
}

function extractTrailingSlotNum(name: string): number | null {
  const m = /(?:^|[^\d])(\d{1,4})(?:\s|$|[^\d])/.exec(name.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isInteger(n) && n > 0 ? n : null;
}

export function matchAccountByTargetHint(
  hint: string | undefined,
  accounts: readonly OtpTargetAccountLite[],
): OtpTargetAccountLite | undefined {
  const clean = hint?.trim();
  if (!clean) return undefined;
  const lower = clean.toLowerCase();
  const exact = accounts.find((a) => a.name.trim().toLowerCase() === lower);
  if (exact) return exact;

  // Match pure slot number ("5", "05") against numbered slots (e.g. "Muse-05")
  const numMatch = /^#?(\d{1,4})$/.exec(clean);
  if (numMatch) {
    const targetNum = Number(numMatch[1]);
    const hits = accounts.filter((a) => extractTrailingSlotNum(a.name) === targetNum);
    if (hits.length === 1) return hits[0];
  }
  return undefined;
}

function makeFreshSlotName(base: string, taken: Set<string>): string {
  const clean = base.replace(/[^\w\u4e00-\u9fa5.-]+/g, '').slice(0, 24) || 'Muse';
  if (!taken.has(clean.toLowerCase())) {
    taken.add(clean.toLowerCase());
    return clean;
  }
  for (let n = 2; ; n++) {
    const candidate = `${clean}-${n}`;
    if (!taken.has(candidate.toLowerCase())) {
      taken.add(candidate.toLowerCase());
      return candidate;
    }
  }
}

export function planOtpBatchTargets(params: {
  items: readonly MuseBatchOtpItem[];
  importKeys: readonly string[];
  accounts: readonly OtpTargetAccountLite[];
  importedOtpBindings: Readonly<Record<string, string>>;
  expiredAccountIds: ReadonlySet<string>;
  namingMode: 'sequence' | 'email';
  prefix: string;
  overwriteHealthySameEmail: boolean;
  replaceExpiredSlots: boolean;
}): OtpPlannedTarget[] {
  const {
    items,
    importKeys,
    accounts,
    importedOtpBindings,
    expiredAccountIds,
    namingMode,
    overwriteHealthySameEmail,
    replaceExpiredSlots,
  } = params;
  const prefix = params.prefix || 'Muse-';
  const accountById = new Map(accounts.map((a) => [a.id, a]));
  const boundKeyByAccount = new Map<string, string>();
  for (const [k, accId] of Object.entries(importedOtpBindings)) {
    if (accountById.has(accId)) boundKeyByAccount.set(accId, k);
  }

  const claimedAccountIds = new Set<string>();
  const prelim: Array<OtpPlannedTarget | null> = new Array(items.length).fill(null);

  // Pass 1: deterministic explicit target hints and same-email bindings
  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const key = importKeys[i] ?? '';

    if (item.targetHint) {
      const matched = matchAccountByTargetHint(item.targetHint, accounts);
      if (matched && !claimedAccountIds.has(matched.id)) {
        claimedAccountIds.add(matched.id);
        const prevKey = boundKeyByAccount.get(matched.id);
        prelim[i] = {
          action: 'overwrite',
          matchReason: 'explicit-slot',
          targetAccountId: matched.id,
          accountName: matched.name,
          isDifferentEmail: prevKey !== undefined ? prevKey !== key : true,
        };
        continue;
      }
    }

    const boundId = key ? importedOtpBindings[key] : undefined;
    const boundAcc = boundId ? accountById.get(boundId) : undefined;
    if (boundAcc && !claimedAccountIds.has(boundAcc.id)) {
      claimedAccountIds.add(boundAcc.id);
      if (expiredAccountIds.has(boundAcc.id)) {
        prelim[i] = {
          action: 'overwrite',
          matchReason: 'same-email-expired',
          targetAccountId: boundAcc.id,
          accountName: boundAcc.name,
          isDifferentEmail: false,
        };
      } else if (overwriteHealthySameEmail) {
        prelim[i] = {
          action: 'overwrite',
          matchReason: 'same-email-force',
          targetAccountId: boundAcc.id,
          accountName: boundAcc.name,
          isDifferentEmail: false,
        };
      } else {
        prelim[i] = {
          action: 'skip',
          matchReason: 'same-email-healthy',
          targetAccountId: boundAcc.id,
          accountName: boundAcc.name,
          isDifferentEmail: false,
        };
      }
    }
  }

  // Pass 2: optional auto-replace unclaimed expired/unlogged-in slots
  if (replaceExpiredSlots) {
    const unclaimedExpired = accounts.filter(
      (a) => expiredAccountIds.has(a.id) && !claimedAccountIds.has(a.id),
    );
    let expIdx = 0;
    for (let i = 0; i < items.length; i++) {
      if (prelim[i]) continue;
      if (items[i]!.targetHint) continue;
      const target = unclaimedExpired[expIdx++];
      if (!target) break;
      claimedAccountIds.add(target.id);
      const prevKey = boundKeyByAccount.get(target.id);
      const key = importKeys[i] ?? '';
      prelim[i] = {
        action: 'overwrite',
        matchReason: 'replace-expired',
        targetAccountId: target.id,
        accountName: target.name,
        isDifferentEmail: prevKey !== undefined ? prevKey !== key : true,
      };
    }
  }

  // Pass 3: allocate names for new slots (filling deleted gaps first)
  const takenNames = new Set(accounts.map((a) => a.name.toLowerCase()));
  const createIndices: number[] = [];
  for (let i = 0; i < items.length; i++) {
    if (!prelim[i]) createIndices.push(i);
  }
  const needSeqCount = createIndices.filter((idx) => !items[idx]!.targetHint && namingMode === 'sequence').length;
  const seqNums =
    needSeqCount > 0
      ? allocateNextAccountNumbers(
          accounts.map((a) => a.name),
          prefix,
          needSeqCount,
          1,
        )
      : [];
  let seqCursor = 0;

  for (const idx of createIndices) {
    const item = items[idx]!;
    let accountName: string;
    if (item.targetHint) {
      const numOnly = /^#?(\d{1,4})$/.exec(item.targetHint);
      const desired = numOnly ? `${prefix}${formatSlotNumber(Number(numOnly[1]))}` : item.targetHint;
      accountName = makeFreshSlotName(desired, takenNames);
    } else if (namingMode === 'sequence') {
      const nextNum = seqNums[seqCursor++] ?? idx + 1;
      accountName = makeFreshSlotName(`${prefix}${formatSlotNumber(nextNum)}`, takenNames);
    } else {
      const localPart = item.email.split('@')[0] ?? 'Muse';
      accountName = makeFreshSlotName(`Muse-${localPart}`, takenNames);
    }
    prelim[idx] = {
      action: 'create',
      matchReason: 'create-new',
      accountName,
    };
  }

  return prelim.map((entry) => entry!);
}

export const OTP_PARSE_REASON_LABELS: Record<MuseBatchOtpParseError['reason'], string> = {
  'missing-inbox': '缺少收件箱链接',
  'bad-email': '邮箱格式无效',
  'bad-url': '收件箱链接必须是公网 http(s):// 地址',
  duplicate: '重复邮箱',
};
