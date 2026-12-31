import { app, BrowserWindow, session as electronSession } from 'electron';
import {
  extractAcalmsToken,
  extractInboxOtpSnapshotFromText,
  extractLoginCodes,
  isSafePublicInboxUrl,
  isTempMailPlusUrl,
  isXmmailApiUrl,
  isYich9CodeUrl,
  pickFreshInboxCode,
  type InboxOtpEntry,
  type InboxOtpSnapshot,
  type MuseAutoLoginEvent,
  type MuseAutoLoginFailure,
  type MuseAutoLoginResult,
  type MuseAutoLoginStartInput,
} from '../../shared/museBatchImport';
import { formatShortNodeName } from '../../shared/nodeDisplay';
import type { AccountRecord, ProxyNodeSummary } from '../../shared/types';
import { autoAssignDistinctNodes } from '../proxy/batchAssign';
import type { MihomoManager } from '../proxy/mihomoManager';
import type { AppRepositories } from '../storage/repositories';
import { applyCdpFingerprintToWebContents } from './cdpFingerprint';
import type { AccountSessionManager } from './sessionManager';
import { sanitizeChromeUserAgent } from './uaAndPolicy';

const EMAIL_FIELD =
  'input[autocomplete~="username"], input[type="email"], input[placeholder*="邮箱"], input[placeholder*="email" i]';
const CODE_FIELD = 'input[autocomplete="one-time-code"], input[inputmode="numeric"][maxlength="6"]';
const CHECKPOINT_RE =
  /checkpoints?\b|confirm you.?re human|确认你是真人|請確認你是真人|请确认你是|captcha|add (?:a )?(?:payment )?card|绑卡|綁卡|自拍|人脸验证|人臉驗證|recover your account|恢复账户|恢復帳戶/i;
const CONTINUE_RE = /^(继续|繼續|Continue|下一步|Next)$/i;
const SUBMIT_RE = /^(下一步|Next|继续|繼續|Continue|确认|確認|Confirm|提交|Submit)$/i;
const RESEND_RE =
  /^(重新发送(验证码|安全码)?|重新發送(驗證碼|安全碼)?|重发(验证码|安全码)?|重發(驗證碼|安全碼)?|Resend( code)?|Send (a )?new code|发送新验证码)$/i;
const INBOX_LOAD_TIMEOUT_MS = 22_000;
const MUSE_URL = 'https://muse.ai/';
const MAX_CONCURRENT_OTP = 2;
const EMAIL_STRICT_RE = /^[^\s@|]+@[^\s@|]+\.[^\s@|]+$/;

let inboxPartitionSeq = 0;

const ACCOUNT_COLORS = ['#f4b8c7', '#f7c99b', '#cfc7fa', '#b2ecc8', '#b9e0fd', '#fbe396'];

class AbortedError extends Error {
  constructor() {
    super('aborted');
    this.name = 'AbortedError';
  }
}

class ProxyBlockedError extends Error {
  constructor(message = '收件箱代理配置失败，已阻断访问以防止真实 IP 泄漏') {
    super(message);
    this.name = 'ProxyBlockedError';
  }
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new AbortedError());
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(new AbortedError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function clickScript(labels: RegExp): string {
  return `(() => { const re = ${labels.toString()}; const b = [...document.querySelectorAll('button,[role=button],input[type=submit]')].find((el) => re.test((el.textContent || el.value || '').trim()) && !el.disabled && el.getAttribute('aria-disabled') !== 'true'); if (b) { b.click(); return true; } return false; })()`;
}

function submitScript(selector: string): string {
  return `(() => { const i = document.querySelector(${JSON.stringify(selector)}); const f = i && i.form; if (f && f.requestSubmit) { f.requestSubmit(); return true; } return false; })()`;
}

async function evalJs<T>(win: BrowserWindow, code: string): Promise<T | undefined> {
  if (win.isDestroyed()) return undefined;
  try {
    return (await win.webContents.executeJavaScript(code, true)) as T;
  } catch {
    return undefined;
  }
}

async function waitForSelector(
  win: BrowserWindow,
  code: string,
  timeoutMs: number,
  signal: AbortSignal,
): Promise<boolean> {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (signal.aborted || win.isDestroyed()) return false;
    if (await evalJs<boolean>(win, code)) return true;
    await sleep(500, signal).catch(() => undefined);
  }
  return false;
}

async function typeIntoField(win: BrowserWindow, selector: string, text: string): Promise<boolean> {
  const focused = await evalJs<boolean>(
    win,
    `(() => { const i = document.querySelector(${JSON.stringify(selector)}); if (!i) return false; i.focus(); i.select?.(); return true; })()`,
  );
  if (!focused || win.isDestroyed()) return false;
  await win.webContents.insertText(text);
  return true;
}

async function submitForm(win: BrowserWindow, labels: RegExp, fieldSelector: string): Promise<void> {
  if (await evalJs<boolean>(win, clickScript(labels))) return;
  if (await evalJs<boolean>(win, submitScript(fieldSelector))) return;
  if (win.isDestroyed()) return;
  win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Enter' });
  win.webContents.sendInputEvent({ type: 'char', keyCode: '\r' });
  win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Enter' });
}

async function readPageText(win: BrowserWindow): Promise<string> {
  if (win.isDestroyed()) return '';
  const body = (await evalJs<string>(win, 'document.body ? document.body.innerText : ""')) ?? '';
  return `${win.webContents.getURL()} ${body}`;
}

/**
 * 隐藏内存窗口读取临时收件箱（JS 渲染后的 innerText）。
 * 严格 Fail-Closed：requireProxy=true 且无代理端口或代理配置失败时拒绝访问；
 * 禁用弹窗、私网/环回跳转、非代理 UDP WebRTC、所有浏览器权限，并在每次复用前清空会话状态。
 */
const INBOX_TIPS_DISMISS_SCRIPT = `(() => {
  const CAPTCHA_RE = /captcha|turnstile|recaptcha|hcaptcha|cloudflare|verify you are human|i am not a robot|人机验证|人機驗證|行为验证|滑块验证|点选验证|拼图验证/i;
  const CONFIRM_BTN_RE = /(?:已知晓|我知道了|我已阅读|已阅读并同意|同意并|确认提醒|立即获取验证码|获取验证码|查看验证码|解锁查看|开始接码|继续查看|got it|i understand|i agree|accept|continue to inbox|view code)/i;
  const dialogs = Array.from(document.querySelectorAll('[role="dialog"],[aria-modal="true"],#gateModal,.gate-backdrop,.modal,[class*="modal" i]'));
  for (const dlg of dialogs) {
    const st = getComputedStyle(dlg);
    if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') continue;
    const r = dlg.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const txt = (dlg.innerText || '').trim();
    if (!txt) continue;
    if (CAPTCHA_RE.test(txt)) return 'captcha';
    const iframes = Array.from(dlg.querySelectorAll('iframe'));
    if (iframes.some((f) => CAPTCHA_RE.test((f.src || '') + ' ' + (f.title || '')))) return 'captcha';

    const btns = Array.from(dlg.querySelectorAll('button,[role="button"]')).filter((b) => {
      const bst = getComputedStyle(b);
      if (bst.display === 'none' || bst.visibility === 'hidden') return false;
      const br = b.getBoundingClientRect();
      return br.width > 0 && br.height > 0 && CONFIRM_BTN_RE.test((b.innerText || b.getAttribute('aria-label') || '').trim());
    });
    if (btns.length === 0) continue;

    for (const cb of dlg.querySelectorAll('input[type="checkbox"]')) {
      if (cb.disabled) continue;
      if (!cb.checked) {
        cb.checked = true;
        cb.dispatchEvent(new Event('input', { bubbles: true }));
        cb.dispatchEvent(new Event('change', { bubbles: true }));
      }
    }

    const target = btns[0];
    if (target.disabled || target.getAttribute('aria-disabled') === 'true') {
      return 'waiting-countdown';
    }
    target.click();
    return 'dismissed';
  }
  return 'none';
})()`;

const INBOX_REFRESH_CLICK_SCRIPT = `(() => {
  const REFRESH_RE = /^(?:立即刷新|刷新|重新获取|重新加载|检查新邮件|refresh|reload|check mail|check inbox)$/i;
  const btns = Array.from(document.querySelectorAll('#refresh, button, [role="button"]'));
  for (const b of btns) {
    const st = getComputedStyle(b);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    const r = b.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    const label = (b.innerText || b.getAttribute('aria-label') || '').trim();
    if (b.id === 'refresh' || REFRESH_RE.test(label)) {
      if (b.disabled || b.getAttribute('aria-disabled') === 'true') return 'busy';
      b.click();
      return 'clicked';
    }
  }
  const bodyTxt = document.body ? document.body.innerText : '';
  if (/秒后自动刷新|auto.?refresh/i.test(bodyTxt)) return 'auto-refresh';
  return 'none';
})()`;

const INBOX_EXTRACT_SNAPSHOT_SCRIPT = `(() => {
  const directCodes = [];
  const pushDirect = (raw) => {
    const clean = String(raw || '').replace(/\\s+/g, '').trim();
    if (/^\\d{6}$/.test(clean) && !directCodes.includes(clean)) directCodes.push(clean);
  };
  for (const el of document.querySelectorAll('#code, .code-num, [data-testid*="code" i], [class*="verify-code" i], [class*="otp-code" i]')) {
    const st = getComputedStyle(el);
    if (st.display === 'none' || st.visibility === 'hidden') continue;
    pushDirect(el.innerText || el.textContent);
  }
  let text = document.body ? document.body.innerText : '';
  for (const frame of document.querySelectorAll('iframe')) {
    try {
      const ftxt = frame.contentDocument && frame.contentDocument.body ? frame.contentDocument.body.innerText : '';
      if (ftxt) text += '\\n' + ftxt;
    } catch {}
  }
  return { directCodes, text };
})()`;

export class InboxReader {
  private win: BrowserWindow | null = null;
  private readonly partition: string;
  private prepared = false;
  private loadedUrl: string | null = null;

  constructor(
    slotId: number,
    private readonly proxyPort: number | null,
    private readonly requireProxy: boolean,
  ) {
    // 每次实例化使用独立内存分区（无 persist:），避免前一个 BrowserWindow 销毁时
    // 与新实例在同一 partition 上并发 closeAllConnections/clearStorageData 触发 Electron 35 SIGSEGV
    this.partition = `muse-otp-inbox-${slotId}-${++inboxPartitionSeq}`;
  }

  private async ensureSession(): Promise<Electron.Session> {
    if (this.requireProxy && (!this.proxyPort || this.proxyPort <= 0)) {
      throw new ProxyBlockedError();
    }
    const ses = electronSession.fromPartition(this.partition);
    if (!this.prepared) {
      this.prepared = true;
      ses.setPermissionRequestHandler((_wc, _permission, callback) => callback(false));
      if (typeof ses.setPermissionCheckHandler === 'function') {
        ses.setPermissionCheckHandler(() => false);
      }
      if (this.requireProxy) {
        // Fail-Closed：绝不吞掉 setProxy 错误，也不绕过 <local>
        await ses.setProxy({
          mode: 'fixed_servers',
          proxyRules: `http://127.0.0.1:${this.proxyPort}`,
        });
      } else if (this.proxyPort && this.proxyPort > 0) {
        await ses.setProxy({
          mode: 'fixed_servers',
          proxyRules: `http://127.0.0.1:${this.proxyPort}`,
        });
      } else {
        await ses.setProxy({ mode: 'system' });
      }
    }
    return ses;
  }

  private async ensureWindow(): Promise<BrowserWindow> {
    await this.ensureSession();
    if (this.win && !this.win.isDestroyed()) return this.win;

    const win = new BrowserWindow({
      show: false,
      width: 1000,
      height: 900,
      webPreferences: {
        partition: this.partition,
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const wc = win.webContents;
    wc.setUserAgent(sanitizeChromeUserAgent(app.userAgentFallback || wc.getUserAgent()));
    wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');
    wc.setWindowOpenHandler(() => ({ action: 'deny' }));
    wc.on('will-navigate', (evt, targetUrl) => {
      if (!isSafePublicInboxUrl(targetUrl)) evt.preventDefault();
    });
    wc.on('will-redirect', (evt, targetUrl) => {
      if (!isSafePublicInboxUrl(targetUrl)) evt.preventDefault();
    });

    this.win = win;
    return win;
  }

  private async navigateOrReload(
    win: BrowserWindow,
    url: string,
    reloadOnly: boolean,
    signal?: AbortSignal,
  ): Promise<void> {
    const load = reloadOnly
      ? new Promise<void>((resolve) => {
          const done = () => {
            win.webContents.removeListener('did-finish-load', done);
            win.webContents.removeListener('did-fail-load', done);
            resolve();
          };
          win.webContents.once('did-finish-load', done);
          win.webContents.once('did-fail-load', done);
          win.webContents.reload();
        })
      : win.loadURL(url).catch((error: unknown) => {
          const code = (error as { errno?: number })?.errno;
          if (code !== -3) throw error;
        });

    let timer: ReturnType<typeof setTimeout> | undefined;
    let onAbort: (() => void) | undefined;
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('inbox load timeout')), INBOX_LOAD_TIMEOUT_MS);
    });
    const aborted = new Promise<never>((_, reject) => {
      if (!signal) return;
      if (signal.aborted) {
        reject(new AbortedError());
        return;
      }
      onAbort = () => reject(new AbortedError());
      signal.addEventListener('abort', onAbort, { once: true });
    });

    try {
      await Promise.race([load, timeout, aborted]);
    } catch (error) {
      if (!win.isDestroyed()) win.webContents.stop();
      throw error;
    } finally {
      clearTimeout(timer);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  private async dismissTipsIfPresent(win: BrowserWindow, signal?: AbortSignal): Promise<void> {
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new AbortedError();
      const res = await evalJs<string>(win, INBOX_TIPS_DISMISS_SCRIPT);
      if (res === 'none' || res === 'captcha') return;
      if (res === 'dismissed') {
        await sleep(600, signal);
        return;
      }
      await sleep(500, signal);
    }
  }

  private async fetchJsonWithTimeout<T>(
    ses: Electron.Session,
    targetUrl: string,
    signal?: AbortSignal,
    opts?: { method?: 'GET' | 'POST'; body?: string; contentType?: string },
  ): Promise<T> {
    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), 15_000);
    const onParentAbort = () => reqCtrl.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const headers: Record<string, string> = {
        Accept: 'application/json',
        'User-Agent': sanitizeChromeUserAgent(app.userAgentFallback || ''),
      };
      if (opts?.contentType) headers['Content-Type'] = opts.contentType;
      const res = await ses.fetch(targetUrl, {
        method: opts?.method ?? 'GET',
        headers,
        body: opts?.body,
        signal: reqCtrl.signal,
      });
      if (!res.ok) {
        throw new Error(`inbox http ${res.status}`);
      }
      return (await res.json()) as T;
    } catch (error) {
      if (signal?.aborted) throw new AbortedError();
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }
  }

  private async readAcalmsApi(
    url: string,
    signal?: AbortSignal,
  ): Promise<InboxOtpSnapshot | null> {
    const token = extractAcalmsToken(url);
    if (!token) return null;
    const ses = await this.ensureSession();
    const origin = new URL(url).origin;
    const apiUrl = `${origin}/api/code/${encodeURIComponent(token)}`;
    const payload = await this.fetchJsonWithTimeout<{
      status_code?: number;
      data?: {
        status?: string;
        code?: string;
        received_at?: string | null;
        sent_at?: string | null;
      };
    }>(ses, apiUrl, signal);
    const d = payload?.data;
    if (!d) return null;
    if (d.status === 'waiting') {
      return { codes: [], entries: [] };
    }
    if (d.status === 'ok') {
      const rawCode = String(d.code ?? '').replace(/\s+/g, '');
      if (/^\d{6}$/.test(rawCode)) {
        const ts = String(d.received_at || d.sent_at || '');
        return {
          codes: [rawCode],
          entries: [{ code: rawCode, marker: ts ? `acalms:${ts}:${rawCode}` : undefined }],
        };
      }
    }
    if (d.status === 'invalid') {
      throw new Error('acalms inbox token invalid');
    }
    return { codes: [], entries: [] };
  }

  private async readYich9Api(
    apiOrigin: string,
    inputValue: string,
    signal?: AbortSignal,
  ): Promise<InboxOtpSnapshot | null> {
    const cleanInput = inputValue.trim();
    if (!cleanInput) return null;
    const ses = await this.ensureSession();
    const payload = await this.fetchJsonWithTimeout<{
      ok?: boolean;
      status?: string;
      code?: string;
      mail?: { mboxId?: number | string; receivedAt?: string | null };
      mails?: Array<{ mboxId?: number | string; receivedAt?: string | null }>;
    }>(ses, `${apiOrigin}/api/code`, signal, {
      method: 'POST',
      contentType: 'application/json',
      body: JSON.stringify({ input: cleanInput }),
    });
    if (!payload || payload.ok === false) return { codes: [], entries: [] };
    const rawCode = String(payload.code ?? '').replace(/\s+/g, '');
    if (/^\d{6}$/.test(rawCode)) {
      const mailCount = Array.isArray(payload.mails) ? payload.mails.length : 0;
      const mark = payload.mail?.receivedAt
        ? String(payload.mail.receivedAt)
        : mailCount > 0 || payload.mail?.mboxId !== undefined
          ? `n${mailCount}:m${payload.mail?.mboxId ?? ''}`
          : '';
      return {
        codes: [rawCode],
        entries: [{ code: rawCode, marker: mark ? `yich9:${mark}:${rawCode}` : undefined }],
      };
    }
    return { codes: [], entries: [] };
  }

  private async readXmmailDirectOrFallback(
    url: string,
    signal?: AbortSignal,
  ): Promise<InboxOtpSnapshot | null> {
    const ses = await this.ensureSession();
    // 1) 优先同代理直连裸 IP HTML 接口（6s 短超时，避免单节点掉包长时间阻塞）
    const reqCtrl = new AbortController();
    const timer = setTimeout(() => reqCtrl.abort(), 6_000);
    const onParentAbort = () => reqCtrl.abort();
    signal?.addEventListener('abort', onParentAbort, { once: true });
    try {
      const res = await ses.fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'text/html,application/xhtml+xml,*/*',
          'User-Agent': sanitizeChromeUserAgent(app.userAgentFallback || ''),
        },
        signal: reqCtrl.signal,
      });
      if (res.ok) {
        const html = await res.text();
        const plain = html
          .replace(/<script[\s\S]*?<\/script>/gi, ' ')
          .replace(/<style[\s\S]*?<\/style>/gi, ' ')
          .replace(/<[^>]+>/g, '\n');
        const snap = extractInboxOtpSnapshotFromText(plain);
        if (snap.codes.length > 0) return snap;
      }
    } catch (error) {
      if (signal?.aborted) throw new AbortedError();
      // 裸 IP 8080 端口在部分网络会 ERR_EMPTY_RESPONSE，继续无缝回退到官方 HTTPS 聚合接口
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onParentAbort);
    }

    // 2) 回退通过官方 yich9 HTTPS 接口代取同一 XMmail 链接
    return this.readYich9Api('https://code.yich9.com', url, signal);
  }

  private async readTempMailPlusApi(
    email: string,
    signal?: AbortSignal,
  ): Promise<InboxOtpSnapshot | null> {
    const cleanEmail = email.trim();
    if (!EMAIL_STRICT_RE.test(cleanEmail)) return null;
    const ses = await this.ensureSession();
    const listUrl = `https://tempmail.plus/api/mails?email=${encodeURIComponent(cleanEmail)}&limit=20&epin=`;
    const data = await this.fetchJsonWithTimeout<{
      mail_list?: Array<{
        mail_id?: number | string;
        subject?: string;
        from_mail?: string;
        from_name?: string;
        timestamp?: number;
      }>;
    }>(ses, listUrl, signal);
    if (!data || !Array.isArray(data.mail_list)) return null;

    const codes: string[] = [];
    const entries: InboxOtpEntry[] = [];
    const pushEntry = (code: string, mailId: string) => {
      if (!/^\d{6}$/.test(code)) return;
      if (!codes.includes(code)) codes.push(code);
      entries.push({ code, marker: `tm:${mailId}:${code}` });
    };

    const detailCandidates: Array<{ mailId: string; priority: number }> = [];
    for (const item of data.mail_list) {
      const mailId = String(item.mail_id ?? item.timestamp ?? '');
      if (!mailId) continue;
      const subject = String(item.subject ?? '');
      const subjectCodes = extractLoginCodes(subject);
      if (subjectCodes.length > 0) {
        for (const c of subjectCodes) pushEntry(c, mailId);
      } else if (detailCandidates.length < 2) {
        const metaHint = /meta|muse|facebook|login|code|安全码|验证/i.test(
          `${item.from_name ?? ''} ${item.from_mail ?? ''} ${subject}`,
        );
        detailCandidates.push({ mailId, priority: metaHint ? 0 : 1 });
      }
    }

    // 若最新几封邮件标题本身未带 6 位码，再拉取正文详情解析
    if (entries.length === 0 && detailCandidates.length > 0) {
      detailCandidates.sort((a, b) => a.priority - b.priority);
      for (const cand of detailCandidates.slice(0, 2)) {
        if (signal?.aborted) throw new AbortedError();
        try {
          const detailUrl = `https://tempmail.plus/api/mails/${encodeURIComponent(cand.mailId)}?email=${encodeURIComponent(cleanEmail)}&epin=`;
          const detail = await this.fetchJsonWithTimeout<{
            text?: string;
            html?: string;
            subject?: string;
          }>(ses, detailUrl, signal);
          const bodyText = [
            detail?.subject ?? '',
            detail?.text ?? '',
            String(detail?.html ?? '').replace(/<[^>]+>/g, ' '),
          ].join('\n');
          for (const c of extractLoginCodes(bodyText)) pushEntry(c, cand.mailId);
          if (entries.length > 0) break;
        } catch (err) {
          if (err instanceof AbortedError) throw err;
        }
      }
    }

    return { codes, entries };
  }

  private async configureTempMailPlusDomIfNeeded(
    win: BrowserWindow,
    url: string,
    email?: string,
    signal?: AbortSignal,
  ): Promise<void> {
    if (!email || !isTempMailPlusUrl(url)) return;
    const at = email.indexOf('@');
    if (at <= 0) return;
    const local = email.slice(0, at).trim();
    const domain = `@${email.slice(at + 1).trim().toLowerCase()}`;
    const changed = await evalJs<boolean>(
      win,
      `(() => {
        const pre = document.querySelector('#pre_button');
        const domBtn = document.querySelector('#domain');
        if (!pre) return false;
        const curLocal = (pre.value || '').trim();
        const curDom = (domBtn?.textContent || '').trim().toLowerCase();
        if (curLocal === ${JSON.stringify(local)} && (!domBtn || curDom === ${JSON.stringify(domain)})) {
          return false;
        }
        pre.focus();
        pre.value = ${JSON.stringify(local)};
        pre.dispatchEvent(new Event('input', { bubbles: true }));
        pre.dispatchEvent(new Event('change', { bubbles: true }));
        if (domBtn && curDom !== ${JSON.stringify(domain)}) {
          const items = Array.from(document.querySelectorAll('.dropdown-item, [data-domain], button, a'));
          const hit = items.find((el) => (el.textContent || '').trim().toLowerCase() === ${JSON.stringify(domain)});
          if (hit) hit.click();
        }
        pre.blur();
        return true;
      })()`,
    );
    if (changed) {
      await sleep(1_500, signal);
    }
  }

  async readSnapshot(url: string, signal?: AbortSignal, email?: string): Promise<InboxOtpSnapshot> {
    if (signal?.aborted) throw new AbortedError();
    if (!isSafePublicInboxUrl(url)) {
      throw new Error('unsafe inbox url');
    }

    // 优先使用同代理隔离会话直读已知接码平台的干净 JSON API（避免首页随机地址与 SPA 加载阻塞）
    if (extractAcalmsToken(url)) {
      try {
        const apiSnap = await this.readAcalmsApi(url, signal);
        if (apiSnap) return apiSnap;
      } catch (error) {
        if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
      }
    }
    if (email && isTempMailPlusUrl(url)) {
      try {
        const apiSnap = await this.readTempMailPlusApi(email, signal);
        if (apiSnap) return apiSnap;
      } catch (error) {
        if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
      }
    }
    if (email && isYich9CodeUrl(url)) {
      try {
        const apiSnap = await this.readYich9Api(new URL(url).origin, email, signal);
        if (apiSnap) return apiSnap;
      } catch (error) {
        if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
      }
    }
    if (isXmmailApiUrl(url)) {
      try {
        const apiSnap = await this.readXmmailDirectOrFallback(url, signal);
        if (apiSnap) return apiSnap;
      } catch (error) {
        if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
      }
    }

    const win = await this.ensureWindow();
    if (signal?.aborted) throw new AbortedError();

    if (this.loadedUrl !== url) {
      await this.navigateOrReload(win, url, false, signal);
      this.loadedUrl = url;
      await sleep(400, signal);
      await this.dismissTipsIfPresent(win, signal);
      await this.configureTempMailPlusDomIfNeeded(win, url, email, signal);
    } else {
      // 同一收件箱页不整页重开（避免把已确认的提醒弹窗重置），优先点页面刷新按钮或等待自动刷新
      await this.dismissTipsIfPresent(win, signal);
      await this.configureTempMailPlusDomIfNeeded(win, url, email, signal);
      const refreshAction = await evalJs<string>(win, INBOX_REFRESH_CLICK_SCRIPT);
      if (refreshAction === 'none') {
        await this.navigateOrReload(win, url, true, signal);
        await sleep(400, signal);
        await this.dismissTipsIfPresent(win, signal);
        await this.configureTempMailPlusDomIfNeeded(win, url, email, signal);
      } else {
        await sleep(1_200, signal);
      }
    }

    let result: InboxOtpSnapshot = { codes: [], entries: [] };
    for (let i = 0; i < 8; i++) {
      await sleep(750, signal);
      const snap = await evalJs<{ directCodes?: string[]; text?: string }>(
        win,
        INBOX_EXTRACT_SNAPSHOT_SCRIPT,
      );
      result = extractInboxOtpSnapshotFromText(snap?.text ?? '', snap?.directCodes ?? []);
      if (result.codes.length > 0 || i >= 5) break;
    }
    return result;
  }

  async read(url: string, signal?: AbortSignal, email?: string): Promise<string[]> {
    const snap = await this.readSnapshot(url, signal, email);
    return snap.codes;
  }

  dispose(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
    this.loadedUrl = null;
  }
}

async function readInboxBaseline(
  inbox: InboxReader,
  url: string,
  email: string,
  signal: AbortSignal,
): Promise<InboxOtpSnapshot | null> {
  const codes: string[] = [];
  const entries: InboxOtpEntry[] = [];
  const seenMarkers = new Set<string>();
  const targetReads =
    isTempMailPlusUrl(url) ||
    Boolean(extractAcalmsToken(url)) ||
    isYich9CodeUrl(url) ||
    isXmmailApiUrl(url)
      ? 1
      : 2;
  let ok = 0;
  for (let attempt = 0; attempt < 3 && ok < targetReads; attempt++) {
    try {
      const snap = await inbox.readSnapshot(url, signal, email);
      for (const c of snap.codes) {
        if (!codes.includes(c)) codes.push(c);
      }
      for (const entry of snap.entries) {
        if (entry.marker) {
          if (!seenMarkers.has(entry.marker)) {
            seenMarkers.add(entry.marker);
            entries.push(entry);
          }
        } else if (!entries.some((e) => !e.marker && e.code === entry.code)) {
          entries.push(entry);
        }
      }
      ok += 1;
    } catch (error) {
      if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
    }
    if (ok < targetReads) await sleep(1_500 * (attempt + 1), signal);
  }
  return ok > 0 ? { codes, entries } : null;
}

export async function driveEmailOtpWindow(
  win: BrowserWindow,
  params: {
    email: string;
    inboxUrl: string;
    proxyPort: number | null;
    requireProxy: boolean;
    inboxSlot: number;
    signal: AbortSignal;
    isSignedIn: () => Promise<boolean>;
    onPhase?: (phase: MuseAutoLoginEvent['phase']) => void;
    codeTimeoutMs?: number;
  },
): Promise<{ ok: boolean; reason?: MuseAutoLoginFailure; canShow?: boolean }> {
  const { signal, isSignedIn, onPhase } = params;
  const inbox = new InboxReader(params.inboxSlot, params.proxyPort, params.requireProxy);
  const onAbort = () => inbox.dispose();
  signal.addEventListener('abort', onAbort, { once: true });

  const checkSignedIn = async (): Promise<boolean> => {
    if (signal.aborted || win.isDestroyed()) throw new AbortedError();
    const ok = await isSignedIn();
    if (signal.aborted) throw new AbortedError();
    return ok;
  };

  try {
    if (await checkSignedIn()) return { ok: true };
    onPhase?.('opening');

    const hasEmailField = await waitForSelector(
      win,
      `!!document.querySelector(${JSON.stringify(EMAIL_FIELD)})`,
      25_000,
      signal,
    );
    if (!hasEmailField) {
      if (signal.aborted) throw new AbortedError();
      if (await checkSignedIn()) return { ok: true };
      if (CHECKPOINT_RE.test(await readPageText(win))) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      return { ok: false, reason: 'no-email-field', canShow: true };
    }

    onPhase?.('reading-baseline');
    const before = await readInboxBaseline(inbox, params.inboxUrl, params.email, signal);
    if (!before) return { ok: false, reason: 'inbox-unreachable' };

    onPhase?.('submitting-email');
    if (!(await typeIntoField(win, EMAIL_FIELD, params.email))) {
      return { ok: false, reason: 'no-email-field', canShow: true };
    }
    await sleep(400, signal);
    await submitForm(win, CONTINUE_RE, EMAIL_FIELD);

    const hasCodeField = await waitForSelector(
      win,
      `!!document.querySelector(${JSON.stringify(CODE_FIELD)})`,
      30_000,
      signal,
    );
    if (!hasCodeField) {
      if (signal.aborted) throw new AbortedError();
      if (await checkSignedIn()) return { ok: true };
      if (CHECKPOINT_RE.test(await readPageText(win))) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      return { ok: false, reason: 'email-rejected', canShow: true };
    }

    onPhase?.('polling-code');
    let code: string | undefined;
    const timeoutMs = params.codeTimeoutMs ?? 120_000;
    const started = Date.now();
    let resent = false;
    while (!code && Date.now() - started < timeoutMs) {
      await sleep(4_000, signal);
      try {
        code = pickFreshInboxCode(
          before,
          await inbox.readSnapshot(params.inboxUrl, signal, params.email),
        );
      } catch (error) {
        if (error instanceof AbortedError || error instanceof ProxyBlockedError) throw error;
      }
      if (!code && !resent && Date.now() - started > timeoutMs / 2) {
        resent = true;
        await evalJs(win, clickScript(RESEND_RE));
      }
    }
    if (!code) return { ok: false, reason: 'code-timeout', canShow: true };

    onPhase?.('submitting-code');
    if (!(await typeIntoField(win, CODE_FIELD, code))) {
      return { ok: false, reason: 'no-code-field', canShow: true };
    }
    code = undefined;
    await sleep(500, signal);
    await submitForm(win, SUBMIT_RE, CODE_FIELD);

    const doneDeadline = Date.now() + 45_000;
    while (Date.now() < doneDeadline) {
      if (await checkSignedIn()) return { ok: true };
      if (win.isDestroyed()) {
        if (signal.aborted) throw new AbortedError();
        return (await isSignedIn()) ? { ok: true } : { ok: false, reason: 'timeout' };
      }
      const text = await readPageText(win);
      if (CHECKPOINT_RE.test(text)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      if (
        /(验证码|驗證碼|安全码|安全碼|code).{0,20}(不正确|不正確|错误|錯誤|无效|無效|incorrect|invalid|wrong)/i.test(
          text,
        )
      ) {
        return { ok: false, reason: 'code-rejected', canShow: true };
      }
      await sleep(1_000, signal);
    }
    return { ok: false, reason: 'timeout', canShow: !win.isDestroyed() };
  } catch (error) {
    if (error instanceof AbortedError || signal.aborted) {
      return { ok: false, reason: 'cancelled' };
    }
    if (error instanceof ProxyBlockedError) {
      return { ok: false, reason: 'proxy-blocked' };
    }
    return { ok: false, reason: 'error' };
  } finally {
    signal.removeEventListener('abort', onAbort);
    inbox.dispose();
  }
}

interface PendingOtpSession {
  clientRequestId?: string;
  accountId: string;
  accountName: string;
  email: string;
  importKey?: string;
  addToGlobalPool: boolean;
  isOverwrite: boolean;
  window: BrowserWindow;
  controller: AbortController;
  finalized: boolean;
  cancelled: boolean;
  waitingHuman: boolean;
  watchTimer?: ReturnType<typeof setInterval>;
}

export interface MuseAutoLoginManagerDeps {
  repos: AppRepositories;
  mihomo: MihomoManager;
  sessionManager: AccountSessionManager;
  getNodes: () => ProxyNodeSummary[];
  rebindActiveSessions?: () => Promise<void>;
  isAccountBusy?: (accountId: string) => boolean;
  prepareOverwriteAccount?: (
    accountId: string,
    regenerateFingerprint: boolean,
  ) => Promise<{ ok: boolean; error?: string }>;
  onEvent: (event: MuseAutoLoginEvent) => void;
  onAccountFinalized: (
    account: AccountRecord,
    opts: { email: string; importKey?: string; addToGlobalPool: boolean; isOverwrite: boolean },
  ) => void;
  onStateChanged: () => void;
}

export class MuseAutoLoginManager {
  private readonly sessions = new Map<string, PendingOtpSession>();
  private readonly provisionalIds = new Set<string>();
  private readonly activeOverwriteIds = new Set<string>();
  private readonly requestToAccount = new Map<string, string>();
  private readonly cancelledRequests = new Set<string>();
  private readonly freeInboxSlots: number[] = Array.from({ length: MAX_CONCURRENT_OTP }, (_, i) => i);
  private readonly slotWaiters: Array<{ resolve: (slot: number) => void; reject: (err: Error) => void }> = [];
  private proxyAssignTail: Promise<void> = Promise.resolve();
  private disposed = false;

  constructor(private readonly deps: MuseAutoLoginManagerDeps) {}

  getProvisionalAccountIds(): ReadonlySet<string> {
    return this.provisionalIds;
  }

  isAccountInOtpLogin(accountId: string): boolean {
    return (
      this.provisionalIds.has(accountId) ||
      this.activeOverwriteIds.has(accountId) ||
      this.sessions.has(accountId)
    );
  }

  hasActiveSessions(): boolean {
    return this.sessions.size > 0 || this.provisionalIds.size > 0 || this.activeOverwriteIds.size > 0;
  }

  private withProxyAssignLock<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.proxyAssignTail.then(fn, fn);
    this.proxyAssignTail = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  private acquireInboxSlot(signal: AbortSignal): Promise<number> {
    if (signal.aborted || this.disposed) {
      return Promise.reject(new AbortedError());
    }
    const immediate = this.freeInboxSlots.shift();
    if (immediate !== undefined) return Promise.resolve(immediate);
    return new Promise<number>((resolve, reject) => {
      const waiter = {
        resolve: (slot: number) => {
          signal.removeEventListener('abort', onAbort);
          resolve(slot);
        },
        reject: (err: Error) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        },
      };
      const onAbort = () => {
        const idx = this.slotWaiters.indexOf(waiter);
        if (idx >= 0) this.slotWaiters.splice(idx, 1);
        reject(new AbortedError());
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.slotWaiters.push(waiter);
    });
  }

  private releaseInboxSlot(slot: number): void {
    const nextWaiter = this.slotWaiters.shift();
    if (nextWaiter) {
      nextWaiter.resolve(slot);
      return;
    }
    if (!this.freeInboxSlots.includes(slot)) {
      this.freeInboxSlots.push(slot);
    }
  }

  private ensureUniqueAccountName(requested: string): string {
    const taken = new Set(this.deps.repos.listAccounts().map((a) => a.name.toLowerCase()));
    const base = requested.trim() || 'Muse';
    if (!taken.has(base.toLowerCase())) return base;
    for (let n = 2; ; n++) {
      const candidate = `${base}-${n}`;
      if (!taken.has(candidate.toLowerCase())) return candidate;
    }
  }

  private pickProxyNodeForNewAccount(accountId: string, keywordFilter?: string): string | null {
    const nodes = this.deps.getNodes();
    if (nodes.length === 0) return null;
    const keyword = (keywordFilter ?? '').trim().toLowerCase();
    const matchesKeyword = (name: string) =>
      !keyword ||
      name.toLowerCase().includes(keyword) ||
      formatShortNodeName(name).shortName.toLowerCase().includes(keyword);

    const aliveYaml = nodes.filter(
      (n) => n.source === 'yaml' && n.delayMs !== -1 && matchesKeyword(n.name),
    );
    const candidates = (aliveYaml.length > 0 ? aliveYaml : nodes)
      .filter((n) => matchesKeyword(n.name))
      .map((n) => n.name);
    if (candidates.length === 0) return null;

    const existingBindings = new Map(
      this.deps.repos.listAccounts().map((a) => [a.id, a.boundNodeName]),
    );
    const assigned = autoAssignDistinctNodes([accountId], candidates, existingBindings);
    return assigned.get(accountId) ?? null;
  }

  private async hasSignedInCookie(ses: Electron.Session, win?: BrowserWindow): Promise<boolean> {
    const cookies = await ses.cookies.get({ url: MUSE_URL }).catch(() => []);
    const nowSec = Math.floor(Date.now() / 1000);
    const hasFreshSess = cookies.some(
      (c) =>
        c.name === 'hatch_sess' &&
        Boolean(c.value?.trim()) &&
        (!c.expirationDate || c.expirationDate > nowSec),
    );
    if (!hasFreshSess) return false;
    // 确认已经跳离 OIDC / login / auth.meta.com / checkpoints 中间页，并且 muse.ai 工作台已完成落地
    // （避免提交验证码后先写入 hatch_sess、1~2 秒后才跳向 Meta 人机验证 checkpoint 时被误判为已登录）
    if (win && !win.isDestroyed()) {
      const url = win.webContents.getURL();
      if (
        !url ||
        /auth\.meta\.com|accountscenter\.meta\.com|\/(?:oidc|login|auth|checkpoints?|recover|verify)\b/i.test(
          url,
        )
      ) {
        return false;
      }
      const domState = await evalJs<{
        len: number;
        hasWorkspace: boolean;
        hasLogin: boolean;
        hasCheckpoint: boolean;
      }>(
        win,
        `(() => {
          const txt = (document.body ? document.body.innerText : '').trim();
          const hasLogin = !!document.querySelector(${JSON.stringify(`${EMAIL_FIELD}, ${CODE_FIELD}`)});
          const hasWorkspace = !!document.querySelector('textarea,[contenteditable="true"],[aria-label="チャットメッセージ"],[aria-label="Chat messages" i],[aria-label="聊天消息"]');
          const hasCheckpoint = ${CHECKPOINT_RE.toString()}.test(location.href + ' ' + txt.slice(0, 800));
          return { len: txt.length, hasWorkspace, hasLogin, hasCheckpoint };
        })()`,
      );
      if (!domState || domState.hasLogin || domState.hasCheckpoint) return false;
      const hasOneTap = cookies.some(
        (c) =>
          (c.name === '__Host-hatch_one_tap' || c.name === 'hatch_gw') &&
          Boolean(c.value?.trim()) &&
          (!c.expirationDate || c.expirationDate > nowSec),
      );
      if (!domState.hasWorkspace && !(hasOneTap && domState.len > 60) && domState.len < 120) {
        return false;
      }
    }
    return true;
  }

  private isRequestCancelled(clientRequestId?: string, accountId?: string): boolean {
    if (this.disposed) return true;
    if (clientRequestId && this.cancelledRequests.has(clientRequestId)) return true;
    if (accountId) {
      const entry = this.sessions.get(accountId);
      if (entry && (entry.cancelled || entry.controller.signal.aborted)) return true;
    }
    return false;
  }

  private async cleanupProvisionalAccount(accountId: string): Promise<void> {
    const entry = this.sessions.get(accountId);
    if (entry) {
      if (entry.finalized) {
        this.sessions.delete(accountId);
        this.activeOverwriteIds.delete(accountId);
        return;
      }
      entry.cancelled = true;
      entry.waitingHuman = false;
      if (entry.watchTimer) {
        clearInterval(entry.watchTimer);
        entry.watchTimer = undefined;
      }
      entry.controller.abort();
      if (entry.clientRequestId) {
        this.requestToAccount.delete(entry.clientRequestId);
      }
      this.sessions.delete(accountId);
      if (!entry.window.isDestroyed()) {
        entry.window.removeAllListeners('closed');
        entry.window.destroy();
      }
    }

    for (const [reqId, mappedId] of this.requestToAccount.entries()) {
      if (mappedId === accountId) this.requestToAccount.delete(reqId);
    }

    if (!this.provisionalIds.has(accountId)) {
      this.activeOverwriteIds.delete(accountId);
      return;
    }
    this.provisionalIds.delete(accountId);
    if (this.disposed) {
      try {
        this.deps.repos.deleteAccount(accountId);
      } catch {
        // db may already be closing on app quit
      }
      return;
    }

    await this.deps.mihomo.releaseAccountSlot(accountId).catch(() => undefined);
    await this.deps.sessionManager.destroyAccountPartition(accountId).catch(() => undefined);
    this.deps.repos.deleteAccount(accountId);
    this.deps.onStateChanged();
  }

  private finalizeSession(entry: PendingOtpSession): boolean {
    if (
      this.disposed ||
      entry.finalized ||
      entry.cancelled ||
      entry.controller.signal.aborted ||
      this.sessions.get(entry.accountId) !== entry
    ) {
      return false;
    }
    const account = this.deps.repos.getAccount(entry.accountId);
    if (!account) return false;

    entry.finalized = true;
    this.provisionalIds.delete(entry.accountId);
    this.activeOverwriteIds.delete(entry.accountId);
    if (entry.clientRequestId) {
      this.requestToAccount.delete(entry.clientRequestId);
    }
    if (entry.watchTimer) {
      clearInterval(entry.watchTimer);
      entry.watchTimer = undefined;
    }
    this.sessions.delete(entry.accountId);
    if (!entry.window.isDestroyed()) {
      entry.window.removeAllListeners('closed');
      entry.window.destroy();
    }

    this.deps.onAccountFinalized(account, {
      email: entry.email,
      importKey: entry.importKey,
      addToGlobalPool: entry.addToGlobalPool,
      isOverwrite: entry.isOverwrite,
    });
    this.deps.onEvent({
      clientRequestId: entry.clientRequestId,
      accountId: entry.accountId,
      phase: 'signed-in',
      signedIn: true,
    });
    this.deps.onStateChanged();
    return true;
  }

  async start(input: MuseAutoLoginStartInput): Promise<MuseAutoLoginResult> {
    if (this.disposed) {
      return { ok: false, reason: 'cancelled' };
    }
    const clientRequestId = input.clientRequestId?.trim() || undefined;
    if (clientRequestId && this.cancelledRequests.has(clientRequestId)) {
      this.cancelledRequests.delete(clientRequestId);
      return { ok: false, reason: 'cancelled' };
    }

    const rawName = input.accountName.trim();
    if (!rawName) {
      return { ok: false, reason: 'error', errorMessage: '账号名称不能为空' };
    }
    const email = input.email.trim();
    if (!EMAIL_STRICT_RE.test(email)) {
      return { ok: false, reason: 'email-rejected', errorMessage: '邮箱格式不正确' };
    }
    const inboxUrl = input.inboxUrl.trim();
    if (!isSafePublicInboxUrl(inboxUrl)) {
      return {
        ok: false,
        reason: 'inbox-unreachable',
        errorMessage: '收件箱链接必须是公网 http(s):// 地址',
      };
    }

    const targetAccountId = input.targetAccountId?.trim() || undefined;
    const isOverwrite = Boolean(targetAccountId);
    const requestedProxyMode = input.proxyMode === 'system' ? 'system' : 'node';
    const setup = await this.withProxyAssignLock(async () => {
      if (this.isRequestCancelled(clientRequestId)) {
        return { ok: false as const, result: { ok: false, reason: 'cancelled' as const } };
      }

      if (targetAccountId) {
        const existing = this.deps.repos.getAccount(targetAccountId);
        if (!existing) {
          return {
            ok: false as const,
            result: { ok: false, reason: 'error' as const, errorMessage: '目标账号槽位不存在' },
          };
        }
        const existingSession = this.sessions.get(targetAccountId);
        // 若上一次验证停留在等待人工过验证、已取消或窗口已关，自动清理旧会话并允许立即重新发起
        if (
          existingSession &&
          (existingSession.waitingHuman ||
            existingSession.cancelled ||
            existingSession.window.isDestroyed())
        ) {
          await this.cleanupProvisionalAccount(targetAccountId);
        } else if (!existingSession && this.activeOverwriteIds.has(targetAccountId)) {
          this.activeOverwriteIds.delete(targetAccountId);
        }
        if (this.sessions.has(targetAccountId) || this.activeOverwriteIds.has(targetAccountId)) {
          return {
            ok: false as const,
            result: { ok: false, reason: 'error' as const, errorMessage: '该槽位正在执行 OTP 登录，请勿重复启动' },
          };
        }
        if (this.deps.isAccountBusy?.(targetAccountId)) {
          return {
            ok: false as const,
            result: {
              ok: false,
              reason: 'account-busy' as const,
              errorMessage: '该账号正在后台制片，请等待本单完成后再覆盖登录',
            },
          };
        }

        this.activeOverwriteIds.add(targetAccountId);
        if (clientRequestId) {
          this.requestToAccount.set(clientRequestId, targetAccountId);
        }

        if (this.deps.prepareOverwriteAccount) {
          const prep = await this.deps.prepareOverwriteAccount(
            targetAccountId,
            Boolean(input.regenerateFingerprint),
          );
          if (!prep.ok) {
            this.activeOverwriteIds.delete(targetAccountId);
            if (clientRequestId) this.requestToAccount.delete(clientRequestId);
            return {
              ok: false as const,
              result: {
                ok: false,
                reason: 'error' as const,
                errorMessage: prep.error || '准备原地覆盖登录失败',
              },
            };
          }
        }

        const refreshed = this.deps.repos.getAccount(targetAccountId) ?? existing;
        let boundNodeName = refreshed.boundNodeName;
        if (refreshed.proxyMode === 'node' && !boundNodeName) {
          boundNodeName = this.pickProxyNodeForNewAccount(refreshed.id, input.nodeKeywordFilter);
          if (boundNodeName) {
            this.deps.repos.upsertAccount({
              id: refreshed.id,
              name: refreshed.name,
              groupName: refreshed.groupName,
              notes: refreshed.notes,
              colorTag: refreshed.colorTag,
              proxyMode: 'node',
              boundNodeName,
            });
            const assignRes = await this.deps.mihomo.assignAccountNode(refreshed.id, boundNodeName);
            if (!assignRes.ok) {
              this.activeOverwriteIds.delete(targetAccountId);
              if (clientRequestId) this.requestToAccount.delete(clientRequestId);
              return {
                ok: false as const,
                result: {
                  ok: false,
                  reason: 'proxy-blocked' as const,
                  errorMessage:
                    assignRes.reason === 'node_missing' ? '所选代理节点不存在' : '代理引擎未运行，已阻断登录',
                },
              };
            }
            if (assignRes.reloaded) {
              await this.deps.rebindActiveSessions?.().catch(() => undefined);
            }
            this.deps.repos.updateAccountHealth(refreshed.id, { healthStatus: 'ok', healthMessage: null });
          }
        }

        return {
          ok: true as const,
          accountId: refreshed.id,
          boundNodeName,
          effectiveProxyMode: refreshed.proxyMode,
        };
      }

      const accountName = this.ensureUniqueAccountName(rawName);
      const existingCount = this.deps.repos.listAccounts().length;
      const account = this.deps.repos.upsertAccount({
        name: accountName,
        groupName: input.groupName?.trim() || '默认分组',
        notes: '',
        colorTag: ACCOUNT_COLORS[existingCount % ACCOUNT_COLORS.length],
        proxyMode: requestedProxyMode,
        boundNodeName: null,
      });
      this.provisionalIds.add(account.id);
      if (clientRequestId) {
        this.requestToAccount.set(clientRequestId, account.id);
      }

      let boundNodeName: string | null = null;
      if (requestedProxyMode === 'node') {
        boundNodeName = this.pickProxyNodeForNewAccount(account.id, input.nodeKeywordFilter);
        if (boundNodeName) {
          this.deps.repos.upsertAccount({
            id: account.id,
            name: account.name,
            groupName: account.groupName,
            notes: account.notes,
            colorTag: account.colorTag,
            proxyMode: 'node',
            boundNodeName,
          });
          const assignRes = await this.deps.mihomo.assignAccountNode(account.id, boundNodeName);
          if (!assignRes.ok) {
            await this.cleanupProvisionalAccount(account.id);
            return {
              ok: false as const,
              result: {
                ok: false,
                reason: 'proxy-blocked' as const,
                errorMessage:
                  assignRes.reason === 'node_missing' ? '所选代理节点不存在' : '代理引擎未运行，已阻断登录',
              },
            };
          }
          if (assignRes.reloaded) {
            await this.deps.rebindActiveSessions?.().catch(() => undefined);
          }
          this.deps.repos.updateAccountHealth(account.id, { healthStatus: 'ok', healthMessage: null });
        }
      }
      return {
        ok: true as const,
        accountId: account.id,
        boundNodeName,
        effectiveProxyMode: requestedProxyMode,
      };
    });

    if (!setup.ok) {
      if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
      return setup.result;
    }

    const { accountId, boundNodeName, effectiveProxyMode } = setup;
    try {
      if (this.isRequestCancelled(clientRequestId, accountId)) {
        await this.cleanupProvisionalAccount(accountId);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }

      const latestAccount = this.deps.repos.getAccount(accountId);
      if (!latestAccount) {
        await this.cleanupProvisionalAccount(accountId);
        return { ok: false, reason: 'cancelled' };
      }

      const ensured = await this.deps.sessionManager.ensureAccountSession(latestAccount);
      if (this.isRequestCancelled(clientRequestId, accountId)) {
        await this.cleanupProvisionalAccount(accountId);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }
      if (!ensured.ok) {
        await this.cleanupProvisionalAccount(accountId);
        return {
          ok: false,
          reason: 'proxy-blocked',
          errorMessage: ensured.message,
        };
      }

      const loginWindow = new BrowserWindow({
        show: false,
        width: 1080,
        height: 760,
        title: `Muse 登录验证 · ${latestAccount.name}`,
        webPreferences: {
          partition: ensured.partition,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      loginWindow.webContents.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

      const controller = new AbortController();
      const entry: PendingOtpSession = {
        clientRequestId,
        accountId: latestAccount.id,
        accountName: latestAccount.name,
        email,
        importKey: input.importKey,
        addToGlobalPool: input.addToGlobalPool !== false,
        isOverwrite,
        window: loginWindow,
        controller,
        finalized: false,
        cancelled: false,
        waitingHuman: false,
      };
      this.sessions.set(latestAccount.id, entry);

      loginWindow.on('closed', () => {
        if (entry.finalized || entry.cancelled || this.disposed) return;
        entry.cancelled = true;
        entry.waitingHuman = false;
        entry.controller.abort();
        if (entry.watchTimer) {
          clearInterval(entry.watchTimer);
          entry.watchTimer = undefined;
        }
        this.deps.onEvent({
          clientRequestId: entry.clientRequestId,
          accountId: entry.accountId,
          phase: 'window-closed',
          windowClosed: true,
        });
        void this.cleanupProvisionalAccount(entry.accountId);
      });

      await applyCdpFingerprintToWebContents(
        loginWindow.webContents,
        latestAccount.fingerprint,
        ensured.resolvedGeo,
      ).catch(() => undefined);

      if (this.isRequestCancelled(clientRequestId, latestAccount.id) || loginWindow.isDestroyed()) {
        await this.cleanupProvisionalAccount(latestAccount.id);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }

      this.deps.onEvent({
        clientRequestId: entry.clientRequestId,
        accountId: entry.accountId,
        phase: 'opening',
      });

      try {
        await loginWindow.loadURL(MUSE_URL).catch((error: unknown) => {
          const code = (error as { errno?: number })?.errno;
          if (code !== -3) throw error;
        });
      } catch {
        await this.cleanupProvisionalAccount(latestAccount.id);
        return {
          ok: false,
          reason: 'timeout',
          errorMessage: '打开 muse.ai 登录页失败',
        };
      }

      if (this.isRequestCancelled(clientRequestId, latestAccount.id) || loginWindow.isDestroyed()) {
        await this.cleanupProvisionalAccount(latestAccount.id);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }

      let inboxSlot: number;
      try {
        inboxSlot = await this.acquireInboxSlot(controller.signal);
      } catch {
        await this.cleanupProvisionalAccount(latestAccount.id);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }

      let outcome: { ok: boolean; reason?: MuseAutoLoginFailure; canShow?: boolean };
      try {
        outcome = await driveEmailOtpWindow(loginWindow, {
          email,
          inboxUrl,
          proxyPort: ensured.proxyPort,
          requireProxy: effectiveProxyMode !== 'system',
          inboxSlot,
          signal: controller.signal,
          isSignedIn: () => this.hasSignedInCookie(ensured.session, loginWindow),
          onPhase: (phase) => {
            if (!entry.cancelled && !entry.finalized) {
              this.deps.onEvent({
                clientRequestId: entry.clientRequestId,
                accountId: latestAccount.id,
                phase,
              });
            }
          },
        });
      } finally {
        this.releaseInboxSlot(inboxSlot);
      }

      if (this.isRequestCancelled(clientRequestId, latestAccount.id)) {
        await this.cleanupProvisionalAccount(latestAccount.id);
        if (clientRequestId) this.cancelledRequests.delete(clientRequestId);
        return { ok: false, reason: 'cancelled' };
      }

      if (outcome.ok) {
        // 给 OIDC 回调短暂 1.2s 落盘其余 Cookie（如 __Host-hatch_one_tap / hatch_gw）
        await sleep(1_200, controller.signal).catch(() => undefined);
        if (!this.finalizeSession(entry)) {
          await this.cleanupProvisionalAccount(latestAccount.id);
          return { ok: false, reason: 'cancelled' };
        }
        return {
          ok: true,
          accountId: latestAccount.id,
          accountName: latestAccount.name,
          boundNodeName,
        };
      }

      if (outcome.reason === 'needs-human' && outcome.canShow && !loginWindow.isDestroyed()) {
        entry.waitingHuman = true;
        entry.watchTimer = setInterval(() => {
          if (entry.finalized || entry.cancelled || this.disposed || loginWindow.isDestroyed()) return;
          void this.hasSignedInCookie(ensured.session, loginWindow).then((signedIn) => {
            if (
              signedIn &&
              !entry.finalized &&
              !entry.cancelled &&
              !entry.controller.signal.aborted &&
              !this.disposed
            ) {
              setTimeout(() => {
                this.finalizeSession(entry);
              }, 1_200);
            }
          });
        }, 1_500);

        return {
          ok: false,
          accountId: latestAccount.id,
          accountName: latestAccount.name,
          boundNodeName,
          reason: 'needs-human',
          canShow: true,
        };
      }

      await this.cleanupProvisionalAccount(latestAccount.id);
      return {
        ok: false,
        accountId: latestAccount.id,
        accountName: latestAccount.name,
        boundNodeName,
        reason: outcome.reason ?? 'error',
      };
    } catch (err) {
      await this.cleanupProvisionalAccount(accountId);
      return {
        ok: false,
        accountId,
        reason: 'error',
        errorMessage: err instanceof Error ? err.message : 'OTP 自动登录发生异常',
      };
    }
  }

  showWindow(accountId: string): boolean {
    const entry = this.sessions.get(accountId);
    if (!entry || entry.cancelled || entry.finalized || entry.window.isDestroyed()) return false;
    entry.window.show();
    entry.window.focus();
    return true;
  }

  async cancel(idOrRequestId: string): Promise<void> {
    if (!idOrRequestId) return;
    const mappedAccountId = this.requestToAccount.get(idOrRequestId);
    if (mappedAccountId) {
      this.cancelledRequests.add(idOrRequestId);
      await this.cleanupProvisionalAccount(mappedAccountId);
      return;
    }
    if (this.sessions.has(idOrRequestId) || this.provisionalIds.has(idOrRequestId) || this.activeOverwriteIds.has(idOrRequestId)) {
      await this.cleanupProvisionalAccount(idOrRequestId);
      return;
    }
    // 尚未创建 accountId（正在排队/分配代理）：记入取消集合，start() 醒来即刻中止
    this.cancelledRequests.add(idOrRequestId);
  }

  disposeAll(): void {
    this.disposed = true;
    for (const waiter of this.slotWaiters.splice(0)) {
      waiter.reject(new AbortedError());
    }
    for (const entry of [...this.sessions.values()]) {
      entry.cancelled = true;
      if (entry.watchTimer) {
        clearInterval(entry.watchTimer);
        entry.watchTimer = undefined;
      }
      entry.controller.abort();
      if (!entry.window.isDestroyed()) {
        entry.window.removeAllListeners('closed');
        entry.window.destroy();
      }
    }
    for (const id of [...this.provisionalIds]) {
      try {
        this.deps.repos.deleteAccount(id);
      } catch {
        // ignore if DB already closed
      }
    }
    this.provisionalIds.clear();
    this.activeOverwriteIds.clear();
    this.requestToAccount.clear();
    this.cancelledRequests.clear();
    this.sessions.clear();
  }
}
