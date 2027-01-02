export type MuseQuotaErrorCode =
  | 'signed_out'
  | 'needs_renewal'
  | 'challenge'
  | 'action_not_found'
  | 'timeout'
  | 'parse'
  | 'proxy_blocked'
  | 'http'
  | 'aborted';

export interface MuseQuotaTier {
  tierId: string;
  name: string;
  tierCode: string;
  isPaid: boolean;
  rank: number;
}

export interface MuseQuotaUsage {
  state: 'METERED' | 'UNLIMITED' | 'UNKNOWN';
  percentUsed: number;
  resetsAt: number | null;
  quotaStatus: string;
}

export interface MuseSubscription {
  tier: MuseQuotaTier;
  usage: MuseQuotaUsage;
  statusSubtitle: string | null;
  usageRowLabel: string | null;
  usageRowValueLabel: string | null;
  usageRowFooter: string | null;
  billingSubtitle: string | null;
  topupBalance: number | null;
  topupTotal: number | null;
  topupRowLabel: string | null;
  topupRowValueLabel: string | null;
  topupEligible: boolean | null;
  entryPointCtaLabel: string | null;
}

export interface MuseQuotaSnapshot {
  accountId: string;
  fetchedAt: number;
  stale: boolean;
  success: boolean;
  subscription: MuseSubscription | null;
  /** 当前已登录该隔离分区的 Muse 账户邮箱（自动从 OTP 登录或页面探测获取） */
  viewerEmail?: string;
  error?: string;
  errorCode?: MuseQuotaErrorCode;
  errorStatus?: number;
}

export type MuseQuotaLevel = 'ok' | 'low' | 'exhausted' | 'unlimited' | 'unknown';

export interface MuseQuotaSummary {
  level: MuseQuotaLevel;
  /** Remaining percentage in [0, 100] when metered; 100 when unlimited; undefined when unknown. */
  remainingPercent?: number;
  /** Used percentage in [0, 100] when metered; 0 when unlimited; undefined when unknown. */
  percentUsed?: number;
  /** Epoch milliseconds for quota reset when provided by Muse. */
  resetAtMs?: number;
  tierName?: string;
  /** Localized Chinese fallback subtitle when no reset countdown is available. */
  statusLabel?: string;
  topupLabel?: string;
  topupBalance?: number;
  stale: boolean;
  signedOut: boolean;
  proxyBlocked: boolean;
  challenge: boolean;
  rateLimited: boolean;
}

export interface GlobalAccountPoolConfig {
  /** null means default-all accounts enabled; array means explicit allowlist of account IDs. */
  enabledAccountIds: string[] | null;
  defaultParallel: number;
}

export type QuotaLimitSource = 'pool' | 'browser' | 'route';
export type QuotaRetryAtKind = 'exact' | 'recheck';

export interface AccountPoolMemberStatus {
  state: 'ready' | 'loading' | 'busy' | 'login' | 'quota' | 'offline' | 'blocked' | 'rate';
  remaining?: number;
  checked?: number;
  retryAt?: number;
  /** 触发视频/额度上限的时间戳（毫秒） */
  quotaTriggeredAt?: number;
  /** 'exact' = 官方/报错原文返回的精确恢复时间；'recheck' = 官方未给精确时间，按递增退避自动复检 */
  retryAtKind?: QuotaRetryAtKind;
  /** 连续触发额度上限次数（用于递增复检退避） */
  quotaHits?: number;
  /** 触发来源：后台制片 / 前台窗口 / 网页路由 */
  quotaSource?: QuotaLimitSource;
  /** 限额作用范围：'video' = 仅阻断视频任务（生图/配音仍可用），'all' = 全类型阻断 */
  quotaScope?: 'all' | 'video';
  /** 限额观察期时间戳（复检冷却到期后、真正交付新视频前用于调度降权与递增退避） */
  quotaProbationAt?: number;
  /** 阻断细类（如地区限制） */
  blockedKind?: 'region';
  /** 阻断作用范围：'video' = 仅阻断视频任务，'all' = 全类型阻断 */
  blockedScope?: 'all' | 'video';
  /** 阻断原因摘要 */
  blockedReason?: string;
  task?: string;
  projectRoot?: string;
  projectName?: string;
}

export interface GlobalAccountPoolPatch {
  enabledAccountIds?: string[] | null;
  defaultParallel?: number;
  /** Atomic single-account or bulk toggle delta to prevent stale-closure overwrites. */
  addAccountIds?: string[];
  removeAccountIds?: string[];
}

export interface QuotaBatchRefreshState {
  running: boolean;
  completed: number;
  total: number;
}

export const LOW_QUOTA_REMAINING_PERCENT = 20;
const EXHAUSTED_NO_RESET_TTL_MS = 6 * 3_600_000;

const MAX_EPOCH_MS = 8_640_000_000_000_000;
const EXHAUSTED_QUOTA_STATUS_RE =
  /\b(?:exhausted|depleted|insufficient|blocked|over_limit|rate_limited|limited)\b/i;

export function sanitizeMuseQuotaErrorText(raw: string): string {
  return raw
    .replace(
      /\b(__Host-hatch_[a-z0-9_]+|hatch_sess|hatch_gw|hatch_vml|ecto_[a-z0-9_]+|authorization|cookie)=?[^;\s]*/gi,
      '$1=[redacted]',
    )
    .replace(/\bBearer\s+[A-Za-z0-9._~+/-]+/gi, 'Bearer [redacted]')
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
}

export function normalizeQuotaResetEpochMs(value: number | null | undefined): number | undefined {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
  const ms = value < 1_000_000_000_000 ? Math.round(value * 1000) : Math.round(value);
  if (!Number.isFinite(ms) || ms <= 0 || ms > MAX_EPOCH_MS) return undefined;
  return ms;
}

function formatCompactChineseNumber(n: number): string {
  if (!Number.isFinite(n) || n < 0) return '0';
  const trimZero = (v: string) => v.replace(/\.0+$/, '').replace(/(\.\d*[1-9])0+$/, '$1');
  if (n >= 1e8) return `${trimZero((n / 1e8).toFixed(2))} 亿`;
  if (n >= 1e4) return `${trimZero((n / 1e4).toFixed(1))} 万`;
  return Math.round(n).toLocaleString('zh-CN');
}

export function localizeMuseTierName(
  tier: Pick<MuseQuotaTier, 'name' | 'tierCode' | 'tierId'> | null | undefined,
): string | undefined {
  if (!tier) return undefined;
  const raw = `${tier.tierCode || ''} ${tier.name || ''} ${tier.tierId || ''}`.trim();
  if (!raw) return undefined;
  if (/\bfree\b|無料|免費|免费/i.test(raw)) return '免费版';
  if (/\bultra\b/i.test(raw)) return 'Ultra 尊享版';
  if (/\bmax\b/i.test(raw)) return 'Max 旗舰版';
  if (/\bpro\b|プロ|專業|专业/i.test(raw)) return 'Pro 专业版';
  if (/\bplus\b/i.test(raw)) return 'Plus 会员';
  if (/\bstarter\b|basic|標準|标准/i.test(raw)) return '标准版';
  if (/\bteam\b|チーム|團隊|团队/i.test(raw)) return '团队版';
  if (/\benterprise\b|エンタープライズ|企業|企业/i.test(raw)) return '企业版';
  const cleaned = (tier.name || tier.tierCode || '').replace(/^muse\s+/i, '').trim();
  return cleaned || undefined;
}

export function localizeMuseTopupLabel(
  sub: Pick<MuseSubscription, 'topupBalance' | 'topupTotal' | 'topupRowValueLabel'> | null | undefined,
): string | undefined {
  if (!sub) return undefined;
  const bal = typeof sub.topupBalance === 'number' && Number.isFinite(sub.topupBalance) ? sub.topupBalance : null;
  const tot = typeof sub.topupTotal === 'number' && Number.isFinite(sub.topupTotal) ? sub.topupTotal : null;
  const rawLabel = sub.topupRowValueLabel?.trim() || '';
  const unitLabel = /credit|积分|積分|クレジット/i.test(rawLabel) ? '积分' : '额度';

  if (bal !== null && tot !== null && tot > 0) {
    const usedPct = Math.max(0, Math.min(100, Math.round(((tot - bal) / tot) * 100)));
    return `已用 ${usedPct}% · 剩余 ${formatCompactChineseNumber(bal)} ${unitLabel}`;
  }
  if (bal !== null && bal >= 0) {
    return `剩余 ${formatCompactChineseNumber(bal)} ${unitLabel}`;
  }
  if (!rawLabel) return undefined;

  let text = rawLabel;
  // Convert compact English quantities like "4B tokens left", "1.5M credits remaining"
  text = text.replace(
    /(\d+(?:\.\d+)?)\s*([KMBkmb])\s*(?:tokens?|credits?|points?)\s*(?:left|remaining)/gi,
    (_m, numStr: string, unit: string) => {
      const mul = unit.toUpperCase() === 'B' ? 1e9 : unit.toUpperCase() === 'M' ? 1e6 : 1e3;
      return `剩余 ${formatCompactChineseNumber(Number(numStr) * mul)} ${unitLabel}`;
    },
  );
  text = text
    .replace(/(\d+(?:\.\d+)?)%\s*(?:used|利用済み|使用済み|已使用)/gi, '已用 $1%')
    .replace(/(\d+(?:\.\d+)?)%\s*(?:left|remaining|残り|剩餘)/gi, '剩余 $1%')
    .replace(/\b(\d[\d,.]*)\s*(?:tokens?|credits?|points?)\s*(?:left|remaining)\b/gi, `剩余 $1 ${unitLabel}`)
    .replace(/\bunlimited\b|無制限|無限/gi, '不限量')
    .replace(/\b(?:exhausted|depleted|used up|out of credits?)\b/gi, '已耗尽')
    .replace(/\bremaining\b|\bleft\b|残り|剩餘/gi, '剩余')
    .replace(/\bused\b|利用済み|使用済み/gi, '已用')
    .replace(/\btokens?\b|トークン/gi, '额度')
    .replace(/\bcredits?\b|クレジット|積分/gi, '积分')
    .replace(/\s*\(\s*/g, '（')
    .replace(/\s*\)\s*/g, '）')
    .replace(/\s+/g, ' ')
    .trim();
  return text || undefined;
}

export function localizeMuseStatusSubtitle(
  raw: string | null | undefined,
  now = Date.now(),
): string | undefined {
  const s = raw?.trim();
  if (!s) return undefined;
  const parsedReset = parseQuotaRetryAtFromText(s, now);
  if (parsedReset) {
    return formatQuotaResetCountdown(parsedReset, now) ?? undefined;
  }
  if (/unlimited|無制限|無限|不限/i.test(s)) return '不限量套餐';
  if (/exhausted|depleted|limit reached|上限|用尽|用完|耗尽/i.test(s)) return '当前周期额度已用尽';
  if (/low\b|不足|偏低|残りわずか/i.test(s)) return '剩余额度偏低';
  if (/free plan|free tier|無料プラン|免費方案/i.test(s)) return '免费版周期额度';
  if (/active|sufficient|healthy|正常|有効|有效/i.test(s)) return '额度正常可用';
  if (/weekly|7\s*days?|每周|週/i.test(s)) return '按周滚动刷新额度';
  if (/[\u4e00-\u9fa5]/.test(s)) return s;
  return undefined;
}

const MONTH_INDEX: Record<string, number> = {
  jan: 0, january: 0,
  feb: 1, february: 1,
  mar: 2, march: 2,
  apr: 3, april: 3,
  may: 4,
  jun: 5, june: 5,
  jul: 6, july: 6,
  aug: 7, august: 7,
  sep: 8, sept: 8, september: 8,
  oct: 9, october: 9,
  nov: 10, november: 10,
  dec: 11, december: 11,
};

const MIN_VALID_RETRY_OFFSET_MS = 30_000;
const MAX_VALID_RETRY_OFFSET_MS = 31 * 86_400_000;

function isReasonableFutureMs(ts: number, nowMs: number): boolean {
  return (
    Number.isFinite(ts) &&
    ts >= nowMs + MIN_VALID_RETRY_OFFSET_MS &&
    ts <= nowMs + MAX_VALID_RETRY_OFFSET_MS
  );
}

/** Parse HTTP Retry-After header (delta-seconds or HTTP-date) into epoch ms. */
export function parseRetryAfterHeader(
  headerValue: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  const s = headerValue?.trim();
  if (!s) return undefined;
  if (/^\d{1,7}$/.test(s)) {
    const ms = nowMs + Number(s) * 1000;
    return isReasonableFutureMs(ms, nowMs) ? ms : undefined;
  }
  const parsed = Date.parse(s);
  return isReasonableFutureMs(parsed, nowMs) ? parsed : undefined;
}

/**
 * Parse an explicit future recovery timestamp or countdown from Muse's limit text.
 * Deliberately ignores rolling window descriptions like "past 7 days" / "过去 7 天".
 */
export function parseQuotaRetryAtFromText(
  rawText: string | null | undefined,
  nowMs = Date.now(),
): number | undefined {
  if (!rawText) return undefined;
  const text = rawText.normalize('NFKC').replace(/\s+/g, ' ').trim();
  if (!text) return undefined;

  // 1. Explicit ISO timestamp in text (e.g. 2026-12-31T14:00:00Z or 2026-12-31 14:00)
  const isoMatch = /\b(\d{4}-\d{2}-\d{2}(?:[T\s]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?)\b/.exec(text);
  if (isoMatch) {
    const rawIso = isoMatch[1]!;
    const ts = Date.parse(rawIso.includes('T') || rawIso.endsWith('Z') ? rawIso : rawIso.replace(' ', 'T'));
    if (isReasonableFutureMs(ts, nowMs)) return ts;
  }

  // 2. English relative countdown: "try again in 2 hours 30 minutes", "resets in 3d 5h", "wait 45 mins"
  const enRel = /(?:try again|available|resets?|wait|retry|unlocks?|back|renews?)\s+(?:in|after)\s+([^.,;!?()]{1,42})/i.exec(
    text,
  );
  if (enRel) {
    const seg = enRel[1]!;
    let offsetMs = 0;
    for (const m of seg.matchAll(/(\d+(?:\.\d+)?)\s*(d(?:ays?)?|h(?:ours?|rs?)?|m(?:in(?:ute)?s?)?|s(?:ec(?:ond)?s?)?)\b/gi)) {
      const val = Number(m[1]);
      const u = m[2]!.toLowerCase();
      if (u.startsWith('d')) offsetMs += val * 86_400_000;
      else if (u.startsWith('h')) offsetMs += val * 3_600_000;
      else if (u.startsWith('m')) offsetMs += val * 60_000;
      else if (u.startsWith('s')) offsetMs += val * 1_000;
    }
    const ts = nowMs + Math.round(offsetMs);
    if (offsetMs > 0 && isReasonableFutureMs(ts, nowMs)) return ts;
  }

  // 3. Chinese/Japanese relative countdown: "2 小时 30 分后再试", "3天后重置", "45分後に再試行"
  const cjkRel =
    /(?:(\d+)\s*(?:天|日)\s*)?(?:(\d+)\s*(?:小时|小時|時間|時)\s*)?(?:(\d+)\s*(?:分钟|分鐘|分)\s*)?(?:后|後)\s*(?:再试|再試|恢复|恢復|重置|刷新|可用|再試行|リセット)/.exec(
      text,
    );
  if (cjkRel && (cjkRel[1] || cjkRel[2] || cjkRel[3])) {
    const offsetMs =
      Number(cjkRel[1] || 0) * 86_400_000 +
      Number(cjkRel[2] || 0) * 3_600_000 +
      Number(cjkRel[3] || 0) * 60_000;
    const ts = nowMs + offsetMs;
    if (offsetMs > 0 && isReasonableFutureMs(ts, nowMs)) return ts;
  }

  // 4. English month-day date: "resets on Dec 31, 2026 at 14:00" / "on Jan 2 at 2:30 PM"
  const enDate =
    /(?:resets?|available|until|after|on)\s+(?:on\s+)?(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t|tember)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+(\d{1,2})(?:st|nd|rd|th)?(?:,?\s*(\d{4}))?(?:\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?)?/i.exec(
      text,
    );
  if (enDate) {
    const month = MONTH_INDEX[enDate[1]!.toLowerCase()];
    const day = Number(enDate[2]);
    if (month !== undefined && day >= 1 && day <= 31) {
      const base = new Date(nowMs);
      let year = enDate[3] ? Number(enDate[3]) : base.getFullYear();
      let hour = enDate[4] ? Number(enDate[4]) : 0;
      const minute = enDate[5] ? Number(enDate[5]) : 0;
      const ampm = enDate[6]?.toLowerCase();
      if (ampm === 'pm' && hour < 12) hour += 12;
      if (ampm === 'am' && hour === 12) hour = 0;
      let candidate = new Date(year, month, day, hour, minute, 0, 0).getTime();
      if (!enDate[3] && candidate <= nowMs) {
        year += 1;
        candidate = new Date(year, month, day, hour, minute, 0, 0).getTime();
      }
      if (isReasonableFutureMs(candidate, nowMs)) return candidate;
    }
  }

  // 5. Tomorrow/next-day clock time in Chinese: "明天 08:00" / "次日 00:00"
  const cjkTomorrow = /(?:明天|明日|次日)\s*(\d{1,2})[:：](\d{2})/.exec(text);
  if (cjkTomorrow) {
    const d = new Date(nowMs + 86_400_000);
    d.setHours(Number(cjkTomorrow[1]), Number(cjkTomorrow[2]), 0, 0);
    if (isReasonableFutureMs(d.getTime(), nowMs)) return d.getTime();
  }

  // 6. Chinese/Japanese explicit month-day recovery time in sentence/clause context:
  // Supports both suffix cues ("12月30日 17:25 重置", "1月2日下午起，名额会陆续腾出来")
  // and prefix cues ("稳妥的时间点是 1月2日下午", "预计 1月2日 14:00 恢复").
  // Rejects past generation dates ("12月26日生成的") and prefers video-specific estimates
  // over disclaimed account-weekly dates when both appear in the same message.
  const cjkDateTokenRe =
    /(?:(\d{4})\s*年\s*)?(\d{1,2})\s*月\s*(\d{1,2})\s*[日号號]\s*(?:(上午|下午|晚上|晚|凌晨|中午)?\s*(\d{1,2})[:：](\d{2})|(上午|下午|晚上|晚|凌晨|中午))?/g;
  const CJK_RECOVERY_CUE_RE =
    /恢复|恢復|重置|刷新|可用|再试|再試|解封|腾出|騰出|名额|名額|稳妥的时间点|穩妥的時間點|恢复时间|恢復時間|预计|預計|要到|リセット|回復/;
  const CJK_VIDEO_PRIORITY_CUE_RE =
    /稳妥的时间点|穩妥的時間點|名额|名額|腾出|騰出|视频额度|視頻額度|滚动满|滾動滿|要到/;
  const CJK_WEEKLY_DISCLAIMED_RE =
    /(?:账户周额度|帳戶周額度|免费周额度|免費周額度).{0,24}(?:不一定同步|不保证|不保證)|(?:不一定同步|不保证|不保證).{0,24}(?:账户周额度|帳戶周額度|免费周额度|免費周額度)/;
  const CJK_PAST_EVENT_RE = /^\s*(?:生成|创建|創建|制作|製作|提交|发送|發送)(?:的|了|于|於)/;

  let bestCjkCandidate: { ts: number; score: number } | null = null;
  const sentences = text.split(/[。！？!?\n]+/).filter(Boolean);
  for (const sentence of sentences) {
    const hasRecoveryCue = CJK_RECOVERY_CUE_RE.test(sentence);
    if (!hasRecoveryCue) continue;
    const isWeeklyDisclaimed = CJK_WEEKLY_DISCLAIMED_RE.test(sentence);
    for (const m of sentence.matchAll(cjkDateTokenRe)) {
      const idx = m.index ?? 0;
      const before = sentence.slice(Math.max(0, idx - 24), idx);
      const after = sentence.slice(idx + m[0].length, idx + m[0].length + 28);
      if (CJK_PAST_EVENT_RE.test(after)) continue;

      const localContext = `${before} ${after}`;
      const localHasCue = CJK_RECOVERY_CUE_RE.test(localContext);
      if (!localHasCue) continue;

      const month = Number(m[2]) - 1;
      const day = Number(m[3]);
      if (month < 0 || month > 11 || day < 1 || day > 31) continue;
      const base = new Date(nowMs);
      let year = m[1] ? Number(m[1]) : base.getFullYear();
      let hour = m[5] ? Number(m[5]) : 0;
      const minute = m[6] ? Number(m[6]) : 0;
      const period = m[4] || m[7] || '';
      if (m[5]) {
        if ((period === '下午' || period === '晚上' || period === '晚') && hour < 12) hour += 12;
        if (period === '凌晨' && hour === 12) hour = 0;
      } else if (period === '上午') {
        hour = 9;
      } else if (period === '中午') {
        hour = 12;
      } else if (period === '下午') {
        hour = 14;
      } else if (period === '晚上' || period === '晚') {
        hour = 20;
      }
      let candidate = new Date(year, month, day, hour, minute, 0, 0).getTime();
      if (!m[1] && candidate <= nowMs) {
        year += 1;
        candidate = new Date(year, month, day, hour, minute, 0, 0).getTime();
      }
      if (!isReasonableFutureMs(candidate, nowMs)) continue;

      const isVideoPriority = CJK_VIDEO_PRIORITY_CUE_RE.test(localContext);
      const isLocalWeeklyOnly =
        isWeeklyDisclaimed && !isVideoPriority && /账户周额度|帳戶周額度|免费周额度|免費周額度|重置/.test(localContext);
      if (isLocalWeeklyOnly) continue;

      const score = (isVideoPriority ? 3 : 1) + (m[5] ? 1 : 0);
      if (!bestCjkCandidate || score >= bestCjkCandidate.score) {
        bestCjkCandidate = { ts: candidate, score };
      }
    }
  }
  if (bestCjkCandidate) return bestCjkCandidate.ts;

  return undefined;
}

const RECHECK_BACKOFF_BASE_MS = 30 * 60_000; // 30m -> 1h -> 2h -> 4h (capped at official resetsAt if sooner)
const RECHECK_BACKOFF_MAX_MS = 4 * 3_600_000;

/**
 * Dynamically determine recovery/recheck timestamp when an account hits a video/quota limit:
 * 1. Exact timestamp from HTTP Retry-After or explicit text in Muse's reply -> retryAtKind = 'exact'
 * 2. Official weekly resetsAt when weekly quota is confirmed exhausted -> retryAtKind = 'exact'
 * 3. Adaptive exponential backoff recheck (30m -> 1h -> 2h -> 4h, capped by official resetsAt if sooner)
 *    when Muse does not disclose an exact unlock minute (e.g. rolling 7-day video sub-limit) -> 'recheck'
 */
export function computeDynamicQuotaRecovery(params: {
  nowMs?: number;
  explicitRetryAtMs?: number;
  errorText?: string;
  quotaSnapshot?: MuseQuotaSnapshot | null;
  previousHits?: number;
}): { retryAt: number; retryAtKind: QuotaRetryAtKind; hits: number } {
  const nowMs = params.nowMs ?? Date.now();
  const hits = Math.max(1, (params.previousHits ?? 0) + 1);

  if (params.explicitRetryAtMs && isReasonableFutureMs(params.explicitRetryAtMs, nowMs)) {
    return { retryAt: params.explicitRetryAtMs, retryAtKind: 'exact', hits };
  }

  const parsedFromText = parseQuotaRetryAtFromText(params.errorText, nowMs);
  if (parsedFromText) {
    return { retryAt: parsedFromText, retryAtKind: 'exact', hits };
  }

  const summary = params.quotaSnapshot ? summarizeMuseQuota(params.quotaSnapshot, nowMs) : null;
  const officialResetMs =
    summary?.resetAtMs && isReasonableFutureMs(summary.resetAtMs, nowMs)
      ? summary.resetAtMs
      : undefined;

  if (officialResetMs && summary?.level === 'exhausted') {
    return { retryAt: officialResetMs, retryAtKind: 'exact', hits };
  }

  const backoffMs = Math.min(
    RECHECK_BACKOFF_BASE_MS * 2 ** Math.min(hits - 1, 3),
    RECHECK_BACKOFF_MAX_MS,
  );
  const recheckAt = nowMs + backoffMs;
  if (officialResetMs && officialResetMs <= recheckAt) {
    return { retryAt: officialResetMs, retryAtKind: 'exact', hits };
  }
  return { retryAt: recheckAt, retryAtKind: 'recheck', hits };
}

export function formatCompactDateTime(ms: number, nowMs = Date.now()): string {
  const d = new Date(ms);
  const ref = new Date(nowMs);
  const hhmm = d.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false });
  if (
    d.getFullYear() === ref.getFullYear() &&
    d.getMonth() === ref.getMonth() &&
    d.getDate() === ref.getDate()
  ) {
    return hhmm;
  }
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return `${mm}/${dd} ${hhmm}`;
}

export const QUOTA_SOURCE_LABELS: Record<QuotaLimitSource, string> = {
  pool: '后台制片',
  browser: '前台窗口',
  route: '网页自动路由',
};

export function formatQuotaLimitBadge(
  member: Pick<
    AccountPoolMemberStatus,
    'state' | 'retryAt' | 'quotaTriggeredAt' | 'retryAtKind'
  >,
  nowMs = Date.now(),
): string | null {
  if (member.state !== 'quota' || !member.retryAt || member.retryAt <= nowMs) return null;
  const triggered = member.quotaTriggeredAt
    ? `${formatCompactDateTime(member.quotaTriggeredAt, nowMs)} 触发`
    : null;
  const targetTime = formatCompactDateTime(member.retryAt, nowMs);
  const recovery =
    member.retryAtKind === 'exact'
      ? `预计 ${targetTime} 恢复`
      : `官方未返恢复时间 · ${targetTime} 复检`;
  return triggered ? `视频限额受限 · ${triggered} · ${recovery}` : `视频限额受限 · ${recovery}`;
}

export function formatRegionBlockBadge(
  member: Pick<AccountPoolMemberStatus, 'state' | 'retryAt' | 'blockedKind' | 'blockedScope'>,
  nowMs = Date.now(),
): string | null {
  if (
    member.state !== 'blocked' ||
    member.blockedKind !== 'region' ||
    !member.retryAt ||
    member.retryAt <= nowMs
  ) {
    return null;
  }
  return member.blockedScope === 'video' ? '地区限制 · 暂停视频接单' : '地区限制 · 暂停接单';
}

export function summarizeMuseQuota(
  snap: MuseQuotaSnapshot | null | undefined,
  now = Date.now(),
): MuseQuotaSummary {
  if (!snap) {
    return {
      level: 'unknown',
      stale: false,
      signedOut: false,
      proxyBlocked: false,
      challenge: false,
      rateLimited: false,
    };
  }
  const signedOut = snap.errorCode === 'signed_out';
  const proxyBlocked = snap.errorCode === 'proxy_blocked';
  const challenge = snap.errorCode === 'challenge';
  const rateLimited = snap.errorStatus === 429;
  const sub = snap.subscription;

  if (!sub) {
    return {
      level: 'unknown',
      stale: snap.stale,
      signedOut,
      proxyBlocked,
      challenge,
      rateLimited,
    };
  }

  const usage = sub.usage;
  const resetAtMs = normalizeQuotaResetEpochMs(usage.resetsAt);
  const tierName = localizeMuseTierName(sub.tier);
  const statusLabel = localizeMuseStatusSubtitle(sub.statusSubtitle, now);
  const topupBalance =
    typeof sub.topupBalance === 'number' && Number.isFinite(sub.topupBalance)
      ? sub.topupBalance
      : undefined;
  const topupLabel = localizeMuseTopupLabel(sub);

  if (usage.state === 'UNLIMITED') {
    return {
      level: 'unlimited',
      remainingPercent: 100,
      percentUsed: 0,
      resetAtMs,
      tierName,
      statusLabel,
      topupLabel,
      topupBalance,
      stale: snap.stale,
      signedOut,
      proxyBlocked,
      challenge,
      rateLimited: false,
    };
  }

  if (usage.state === 'UNKNOWN') {
    return {
      level: 'unknown',
      resetAtMs,
      tierName,
      statusLabel,
      topupLabel,
      topupBalance,
      stale: snap.stale,
      signedOut,
      proxyBlocked,
      challenge,
      rateLimited,
    };
  }

  const percentUsedRaw = Math.max(0, Math.min(100, Number.isFinite(usage.percentUsed) ? usage.percentUsed : 0));
  const rawRemaining = Math.max(0, Math.min(100, 100 - percentUsedRaw));
  const remainingPercent = rawRemaining > 0 && rawRemaining < 1 ? 1 : Math.round(rawRemaining);
  const percentUsed = percentUsedRaw > 99 && percentUsedRaw < 100 ? 99 : Math.round(percentUsedRaw);
  const hasTopup = typeof topupBalance === 'number' && topupBalance > 0;
  const resetPassed = resetAtMs !== undefined && resetAtMs <= now;
  if (resetPassed) {
    return {
      level: 'unknown',
      remainingPercent: undefined,
      percentUsed: undefined,
      resetAtMs,
      tierName,
      statusLabel,
      topupLabel,
      topupBalance,
      stale: true,
      signedOut,
      proxyBlocked,
      challenge,
      rateLimited,
    };
  }

  const exhausted =
    !hasTopup &&
    (percentUsedRaw >= 100 || rawRemaining <= 0 || EXHAUSTED_QUOTA_STATUS_RE.test(usage.quotaStatus));

  const level: MuseQuotaLevel = exhausted
    ? 'exhausted'
    : rawRemaining <= LOW_QUOTA_REMAINING_PERCENT
      ? 'low'
      : 'ok';

  return {
    level,
    remainingPercent,
    percentUsed,
    resetAtMs,
    tierName,
    statusLabel,
    topupLabel,
    topupBalance,
    stale: snap.stale,
    signedOut,
    proxyBlocked,
    challenge,
    rateLimited,
  };
}

export function formatQuotaResetCountdown(
  resetAtMs: number | undefined,
  now = Date.now(),
): string | null {
  if (!resetAtMs || !Number.isFinite(resetAtMs)) return null;
  const diffMs = resetAtMs - now;
  if (diffMs <= 0) return '已到重置时间';
  const mins = Math.ceil(diffMs / 60_000);
  if (mins < 60) return `${mins} 分钟后重置`;
  const hours = Math.floor(diffMs / 3_600_000);
  if (hours < 24) {
    const remMins = Math.floor((diffMs % 3_600_000) / 60_000);
    return remMins > 0 ? `${hours} 小时 ${remMins} 分后重置` : `${hours} 小时后重置`;
  }
  const days = Math.floor(hours / 24);
  const remHours = hours % 24;
  return remHours > 0 ? `${days} 天 ${remHours} 小时后重置` : `${days} 天后重置`;
}

export function describeMuseQuotaError(
  snap: Pick<MuseQuotaSnapshot, 'error' | 'errorCode' | 'errorStatus'> | null | undefined,
): string | null {
  if (!snap || (!snap.error && !snap.errorCode)) return null;
  const suffix = snap.errorStatus ? ` (HTTP ${snap.errorStatus})` : '';
  switch (snap.errorCode) {
    case 'signed_out':
      return '未登录 Muse 或登录已过期，请打开账号窗口登录';
    case 'needs_renewal':
      return '会话待免密续签，接单或再次刷新时会自动续期';
    case 'proxy_blocked':
      return snap.error ? sanitizeMuseQuotaErrorText(snap.error) : '代理节点未就绪，已阻断查询';
    case 'challenge':
      return `Muse 安全验证拦截${suffix}，请打开账号窗口完成验证后重试`;
    case 'action_not_found':
      return 'Muse 额度接口暂未发现，请稍后重试或打开网页确认';
    case 'timeout':
      return '获取 Muse 额度超时，请检查代理节点后重试';
    case 'parse':
      return 'Muse 额度响应解析异常，请稍后重试';
    case 'aborted':
      return '额度查询已取消';
    case 'http':
    default:
      if (snap.errorStatus === 429) return 'Muse 查询过于频繁 (HTTP 429)，请稍后重试';
      return `获取 Muse 额度失败${suffix}`;
  }
}

/**
 * Resolve whether an account is enabled in the global account pool.
 * `enabledAccountIds === null` means all accounts are enabled by default.
 */
export function isAccountInGlobalPool(
  config: GlobalAccountPoolConfig | null | undefined,
  accountId: string,
): boolean {
  if (!config || config.enabledAccountIds === null) return true;
  return config.enabledAccountIds.includes(accountId);
}

/**
 * Scheduling priority rank for quota-aware account selection:
 * Lower tuple wins:
 * - tier 0: unlimited or healthy (>20% remaining)
 * - tier 1: unknown quota (not queried yet)
 * - tier 2: low quota (1..20% remaining)
 * - tier 3: exhausted or signed_out (last resort)
 */
export function quotaScheduleScore(
  snap: MuseQuotaSnapshot | null | undefined,
  now = Date.now(),
): { tier: number; sortRemaining: number; definitivelyUnavailable: boolean } {
  const summary = summarizeMuseQuota(snap, now);
  if (summary.signedOut && !snap?.stale) {
    return { tier: 3, sortRemaining: -2, definitivelyUnavailable: true };
  }
  if (summary.rateLimited && !snap?.subscription) {
    return { tier: 2, sortRemaining: 10, definitivelyUnavailable: false };
  }
  if (summary.level === 'unlimited') {
    return { tier: 0, sortRemaining: 101, definitivelyUnavailable: false };
  }
  if (summary.level === 'ok' && summary.remainingPercent !== undefined) {
    return { tier: 0, sortRemaining: summary.remainingPercent, definitivelyUnavailable: false };
  }
  if (summary.level === 'unknown') {
    return { tier: 1, sortRemaining: 50, definitivelyUnavailable: false };
  }
  if (summary.level === 'low' && summary.remainingPercent !== undefined) {
    return { tier: 2, sortRemaining: summary.remainingPercent, definitivelyUnavailable: false };
  }
  const hasTopup = typeof summary.topupBalance === 'number' && summary.topupBalance > 0;
  const resetStillFuture =
    summary.resetAtMs !== undefined
      ? summary.resetAtMs > now
      : Boolean(snap && now - snap.fetchedAt < EXHAUSTED_NO_RESET_TTL_MS);
  const freshExhausted =
    Boolean(snap && !snap.stale) &&
    summary.level === 'exhausted' &&
    !hasTopup &&
    resetStillFuture;
  return {
    tier: 3,
    sortRemaining: summary.remainingPercent ?? 0,
    definitivelyUnavailable: freshExhausted,
  };
}
