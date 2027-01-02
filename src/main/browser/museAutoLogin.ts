import { app, BrowserWindow, session as electronSession } from 'electron';
import {
  classifyVerificationStep,
  extractAcalmsToken,
  extractInboxOtpSnapshotFromText,
  extractLoginCodes,
  isSafePublicInboxUrl,
  isTempMailPlusUrl,
  isXmmailApiUrl,
  isYich9CodeUrl,
  normalizeBase32Secret,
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
import { generateTotpCode, totpSecondsRemaining } from './totp';
import { sanitizeChromeUserAgent } from './uaAndPolicy';

const EMAIL_FIELD =
  'input[autocomplete~="username"], input[type="email"], input[placeholder*="邮箱"], input[placeholder*="email" i]';
const PASSWORD_FIELD = 'input[type="password"]';
const CODE_FIELD = [
  'input[autocomplete="one-time-code"]',
  'input[name="approvals_code"]',
  'input[inputmode="numeric"][maxlength="6"]',
  'input[inputmode="numeric"][maxlength="8"]',
  'input[inputmode="numeric"]:not([type="hidden"]):not([type="password"]):not([type="email"])',
  'input[name*="code" i]:not([type="hidden"]):not([type="password"]):not([type="email"]):not([type="checkbox"])',
  'input[name*="otp" i]:not([type="hidden"]):not([type="password"]):not([type="email"]):not([type="checkbox"])',
  'input[aria-label*="验证码"]:not([type="hidden"])',
  'input[aria-label*="驗證碼"]:not([type="hidden"])',
  'input[aria-label*="安全码"]:not([type="hidden"])',
  'input[aria-label*="安全碼"]:not([type="hidden"])',
  'input[aria-label*="code" i]:not([type="hidden"]):not([type="password"])',
  'input[placeholder*="验证码"]:not([type="hidden"])',
  'input[placeholder*="驗證碼"]:not([type="hidden"])',
  'input[placeholder*="安全码"]:not([type="hidden"])',
  'input[placeholder*="code" i]:not([type="hidden"]):not([type="password"])',
  'input[maxlength="1"][inputmode="numeric"]',
].join(', ');
const HUMAN_CHECKPOINT_RE =
  /confirm you.?re human|确认你是真人|請確認你是真人|请确认你是|captcha|turnstile|recaptcha|hcaptcha|add (?:a )?(?:payment )?card|绑卡|綁卡|自拍|人脸验证|人臉驗證|recover your account|恢复账户|恢復帳戶|account (?:is )?(?:suspended|disabled|locked)|账号已被?(?:停用|封禁|锁定)/i;
const CHECKPOINT_RE =
  /checkpoints?\b|confirm you.?re human|确认你是真人|請確認你是真人|请确认你是|captcha|add (?:a )?(?:payment )?card|绑卡|綁卡|自拍|人脸验证|人臉驗證|recover your account|恢复账户|恢復帳戶/i;
const CONTINUE_RE =
  /^(继续|繼續|Continue|下一步|Next|次へ|続行|다음|계속|Weiter|Continuer|Suivant|Continuar|Siguiente|Avançar|Continua|Avanti|Продолжить|Далее)$/i;
const PASSWORD_SUBMIT_RE =
  /^(继续|繼續|Continue|下一步|Next|登录|登入|Log in|Sign in|确认|確認|Confirm|提交|Submit|次へ|続行|ログイン|다음|계속|로그인|Weiter|Anmelden|Continuer|Se connecter|Continuar|Iniciar sesión|Entrar|Accedi|Продолжить|Войти)$/i;
const SUBMIT_RE =
  /^(下一步|Next|继续|繼續|Continue|确认|確認|Confirm|提交|Submit|验证|驗證|Verify|登录|登入|Log in|Sign in|次へ|続行|確認|送信|ログイン|다음|계속|확인|로그인|Weiter|Bestätigen|Continuer|Confirmer|Continuar|Confirmar|Continua|Conferma|Продолжить|Подтвердить)$/i;
const POST_AUTH_CONTINUE_RE =
  /^(信任此设备|信任此裝置|信任设备|保存浏览器|保存瀏覽器|记住浏览器|記住瀏覽器|始终信任|继续|繼續|完成|确定|確定|下一步|跳过|跳過|暂不|暫不|Trust this device|Trust device|Save browser|Save|Remember browser|Continue|Next|Done|Confirm|Skip|Not now|続行|次へ|このデバイスを信頼|保存|スキップ|계속|다음|이 기기 신뢰|건너뛰기)$/i;
const SWITCH_TO_EMAIL_CODE_RE =
  /(用邮箱验证码登录|通过邮箱验证码|改为使用安全码|改用验证码|邮箱验证码|發送驗證碼|发送验证码|log in with (?:a )?code|use (?:a )?(?:security )?code|email me a code|get a code by email|use email code|send code to email|メールでコードを受け取る|이메일로 코드 받기)/i;
const SWITCH_TO_PASSWORD_RE =
  /(改为使用密码|改為使用密碼|改用密码|改用密碼|使用密码|使用密碼|用密码登录|用密碼登入|密码登录|密碼登入|use password(?:\s+instead)?|log in with password|sign in with password|enter password|代わりにパスワード|パスワードを使用|パスワードでログイン|대신 비밀번호|비밀번호 사용|비밀번호로 로그인|passwort verwenden|mot de passe|usar contraseña|usar senha|usa.*password|использовать пароль)/i;
const CHOOSE_TOTP_METHOD_RE =
  /(身份验证应用|身份驗證應用|身份验证器|身份驗證器|验证器应用|驗證器應用|验证应用|驗證應用|认证应用|認證應用|authenticator(?:\s+app)?|authentication\s+app|認証アプリ|인증\s*앱|authentifizierungs[- ]?app|application\s+d['’]authentification|aplicaci[oó]n\s+de\s+autenticaci[oó]n|app\s+de\s+autentica[cç][aã]o|app\s+di\s+autenticazione|приложение\s+аутентификации)/i;
const PASSWORD_REJECTED_RE =
  /(?:密码|密碼|password|パスワード|비밀번호).{0,32}(?:不正确|不正確|错误|錯誤|无效|無效|有误|有誤|incorrect|invalid|wrong|doesn.?t match|didn.?t match|正しくありません|올바르지|틀렸)|(?:incorrect|wrong)\s+(?:email\s+or\s+)?password|couldn.?t verify your (?:password|credentials)/i;
const CODE_REJECTED_RE =
  /(?:验证码|驗證碼|安全码|安全碼|登录码|登入碼|动态码|code|コード|코드).{0,28}(?:不正确|不正確|错误|錯誤|无效|無效|已过期|已過期|incorrect|invalid|wrong|expired|doesn.?t match|正しくありません|올바르지)|(?:incorrect|wrong|invalid)\s+(?:login\s+)?code/i;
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
  return `(() => {
    const re = ${labels.toString()};
    const isVis = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const b = [...document.querySelectorAll('button,[role="button"],input[type="submit"],a[role="button"]')].find(
      (el) => isVis(el) && re.test((el.textContent || el.value || el.getAttribute('aria-label') || '').trim()),
    );
    if (b) { b.click(); return true; }
    return false;
  })()`;
}

function clickInteractiveTextScript(labels: RegExp): string {
  return `(() => {
    const re = ${labels.toString()};
    const isVis = (el) => {
      if (!el || el.disabled || el.getAttribute('aria-disabled') === 'true') return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const matches = [...document.querySelectorAll('button,[role="button"],a,[role="link"],label,[role="radio"],input[type="submit"],input[type="button"]')]
      .filter(isVis)
      .map((el) => ({
        el,
        text: (el.textContent || el.value || el.getAttribute('aria-label') || '').trim().replace(/\\s+/g, ' '),
      }))
      .filter((item) => item.text.length > 0 && item.text.length <= 80 && re.test(item.text))
      .sort((a, b) => a.text.length - b.text.length);
    const hit = matches[0];
    if (hit) { hit.el.click(); return true; }
    return false;
  })()`;
}

function submitScript(selector: string): string {
  return `(() => {
    const isVis = (el) => {
      if (!el || el.disabled) return false;
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const i = [...document.querySelectorAll(${JSON.stringify(selector)})].find(isVis);
    const f = i && i.form;
    if (f && f.requestSubmit) { f.requestSubmit(); return true; }
    return false;
  })()`;
}

async function evalJs<T>(win: BrowserWindow, code: string): Promise<T | undefined> {
  if (win.isDestroyed()) return undefined;
  try {
    return (await win.webContents.executeJavaScript(code, true)) as T;
  } catch {
    return undefined;
  }
}

interface LoginDomSnapshot {
  url: string;
  bodyText: string;
  hasEmail: boolean;
  hasPassword: boolean;
  hasCode: boolean;
}

async function inspectLoginDom(win: BrowserWindow): Promise<LoginDomSnapshot> {
  if (win.isDestroyed()) {
    return { url: '', bodyText: '', hasEmail: false, hasPassword: false, hasCode: false };
  }
  const res = await evalJs<{
    bodyText: string;
    hasEmail: boolean;
    hasPassword: boolean;
    hasCode: boolean;
  }>(
    win,
    `(() => {
      const isVis = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const hasAny = (sel) => [...document.querySelectorAll(sel)].some(isVis);
      return {
        bodyText: document.body ? document.body.innerText : '',
        hasEmail: hasAny(${JSON.stringify(EMAIL_FIELD)}),
        hasPassword: hasAny(${JSON.stringify(PASSWORD_FIELD)}),
        hasCode: hasAny(${JSON.stringify(CODE_FIELD)}),
      };
    })()`,
  );
  return {
    url: win.isDestroyed() ? '' : win.webContents.getURL(),
    bodyText: res?.bodyText ?? '',
    hasEmail: Boolean(res?.hasEmail),
    hasPassword: Boolean(res?.hasPassword),
    hasCode: Boolean(res?.hasCode),
  };
}

async function typeIntoField(win: BrowserWindow, selector: string, text: string): Promise<boolean> {
  const focusInfo = await evalJs<{ ok: boolean; hadValue: boolean; singleCharBoxes: number }>(
    win,
    `(() => {
      const isVis = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const st = getComputedStyle(el);
        if (st.display === 'none' || st.visibility === 'hidden' || st.opacity === '0') return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const matches = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(isVis);
      const target = matches[0];
      if (!target) return { ok: false, hadValue: false, singleCharBoxes: 0 };
      target.scrollIntoView?.({ block: 'center', behavior: 'instant' });
      target.focus();
      const val = String(target.value || '');
      if (val) {
        try { target.select?.(); } catch {}
        try { target.setSelectionRange?.(0, val.length); } catch {}
      }
      const singleBoxes = matches.filter((m) => m.maxLength === 1).length;
      return { ok: true, hadValue: val.length > 0, singleCharBoxes: singleBoxes };
    })()`,
  );
  if (!focusInfo?.ok || win.isDestroyed()) return false;
  if (focusInfo.hadValue) {
    win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'Backspace' });
    win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'Backspace' });
  }
  await win.webContents.insertText(text);
  // 兼容 6 格拆分 OTP 输入框（若首格只收了第 1 位，则逐格填入其余字符）
  if (focusInfo.singleCharBoxes >= 6 && text.length === 6 && !win.isDestroyed()) {
    const filledAll = await evalJs<boolean>(
      win,
      `(() => {
        const boxes = [...document.querySelectorAll('input[maxlength="1"][inputmode="numeric"]')].filter((el) => {
          const r = el.getBoundingClientRect();
          return r.width > 0 && r.height > 0;
        });
        return boxes.slice(0, 6).every((b) => String(b.value || '').trim().length === 1);
      })()`,
    );
    if (!filledAll && !win.isDestroyed()) {
      for (let idx = 1; idx < text.length; idx++) {
        const nextFocused = await evalJs<boolean>(
          win,
          `(() => {
            const boxes = [...document.querySelectorAll('input[maxlength="1"][inputmode="numeric"]')].filter((el) => {
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            const box = boxes[${idx}];
            if (!box) return false;
            box.focus();
            box.select?.();
            return true;
          })()`,
        );
        if (!nextFocused || win.isDestroyed()) break;
        await win.webContents.insertText(text[idx]!);
      }
    }
  }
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
    inboxUrl?: string;
    password?: string;
    totpSecret?: string;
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
  const inbox = params.inboxUrl
    ? new InboxReader(params.inboxSlot, params.proxyPort, params.requireProxy)
    : null;
  const onAbort = () => inbox?.dispose();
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

    // 等待登录页出现任意可交互输入（邮箱 / 密码 / 验证码），兼容跳过邮箱直接进入下一步的情况
    const openDeadline = Date.now() + 25_000;
    let initialDom = await inspectLoginDom(win);
    while (
      Date.now() < openDeadline &&
      !initialDom.hasEmail &&
      !initialDom.hasPassword &&
      !initialDom.hasCode
    ) {
      if (await checkSignedIn()) return { ok: true };
      if (HUMAN_CHECKPOINT_RE.test(initialDom.bodyText)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      await sleep(500, signal);
      initialDom = await inspectLoginDom(win);
    }

    if (!initialDom.hasEmail && !initialDom.hasPassword && !initialDom.hasCode) {
      if (signal.aborted) throw new AbortedError();
      if (await checkSignedIn()) return { ok: true };
      if (CHECKPOINT_RE.test(`${initialDom.url} ${initialDom.bodyText}`)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      return { ok: false, reason: 'no-email-field', canShow: true };
    }

    let before: InboxOtpSnapshot | null = null;
    const preferPasswordTotp = Boolean(params.password && params.totpSecret);
    let passwordSubmitted = false;
    let emailOtpSubmitted = false;
    let totpAttempts = 0;
    let lastTotpCounter = -1;
    let triedSwitchToEmail = false;
    let triedSwitchToPassword = false;
    let methodChoiceClicks = 0;
    let postAuthContinueClicks = 0;

    if (initialDom.hasEmail) {
      // 密码+2FA 账号直接走密码登录，不预先读取收件箱基线，避免卡在收件箱或误走邮箱接码
      if (inbox && params.inboxUrl && !preferPasswordTotp) {
        onPhase?.('reading-baseline');
        before = await readInboxBaseline(inbox, params.inboxUrl, params.email, signal);
        if (!before) {
          return { ok: false, reason: 'inbox-unreachable' };
        }
      }

      onPhase?.('submitting-email');
      if (!(await typeIntoField(win, EMAIL_FIELD, params.email))) {
        return { ok: false, reason: 'no-email-field', canShow: true };
      }
      await sleep(400, signal);

      // 兼容邮箱与密码同屏渲染的登录表单
      const sameScreenDom = await inspectLoginDom(win);
      if (sameScreenDom.hasPassword && params.password) {
        onPhase?.('submitting-password');
        if (await typeIntoField(win, PASSWORD_FIELD, params.password)) {
          passwordSubmitted = true;
          await sleep(350, signal);
          await submitForm(win, PASSWORD_SUBMIT_RE, PASSWORD_FIELD);
        } else {
          await submitForm(win, CONTINUE_RE, EMAIL_FIELD);
        }
      } else {
        await submitForm(win, CONTINUE_RE, EMAIL_FIELD);
      }
      await sleep(1_000, signal);
    }

    // 动态多步状态机：按 Meta / Muse 实际弹出的步骤依次处理密码、2FA 验证器动态码、邮箱验证码与设备信任确认
    const overallDeadline = Date.now() + 210_000;
    let emailStuckSince = Date.now();
    let passwordWaitSince = passwordSubmitted ? Date.now() : 0;

    for (let round = 0; round < 10 && Date.now() < overallDeadline; round++) {
      // 等待当前页面进入某个明确可处理的阶段（最多 25 秒）
      const stepWaitDeadline = Math.min(overallDeadline, Date.now() + 25_000);
      let dom = await inspectLoginDom(win);
      let handledIntermediate = false;

      while (Date.now() < stepWaitDeadline) {
        if (await checkSignedIn()) return { ok: true };
        if (win.isDestroyed()) {
          if (signal.aborted) throw new AbortedError();
          return (await isSignedIn()) ? { ok: true } : { ok: false, reason: 'timeout' };
        }

        if (HUMAN_CHECKPOINT_RE.test(dom.bodyText)) {
          onPhase?.('needs-human');
          return { ok: false, reason: 'needs-human', canShow: true };
        }

        // 已提交密码但密码框报错
        if (passwordSubmitted && PASSWORD_REJECTED_RE.test(dom.bodyText)) {
          return { ok: false, reason: 'password-rejected', canShow: true };
        }

        // 已出现可操作的密码框（尚未提交，或无密码需切换/报错）
        if (dom.hasPassword && !passwordSubmitted) break;
        // 已出现可操作的验证码/2FA 输入框（邮箱验证后紧接 2FA 验证时立即响应）
        if (dom.hasCode) {
          const previewKind = classifyVerificationStep(`${dom.url}\n${dom.bodyText}`, {
            hasTotpSecret: Boolean(params.totpSecret),
            hasInboxUrl: Boolean(params.inboxUrl),
            passwordSubmitted,
          });
          if (previewKind === 'totp' || !emailOtpSubmitted || CODE_REJECTED_RE.test(dom.bodyText)) {
            break;
          }
        }

        // 若页面停在「选择验证方式」（例如选择身份验证器 App），自动点选后继续
        if (!dom.hasEmail && !dom.hasPassword && !dom.hasCode) {
          if (
            params.totpSecret &&
            methodChoiceClicks < 2 &&
            CHOOSE_TOTP_METHOD_RE.test(dom.bodyText) &&
            (await evalJs<boolean>(win, clickInteractiveTextScript(CHOOSE_TOTP_METHOD_RE)))
          ) {
            methodChoiceClicks += 1;
            await sleep(400, signal);
            await evalJs<boolean>(win, clickScript(CONTINUE_RE));
            await sleep(1_200, signal);
            handledIntermediate = true;
            break;
          }
          // 2FA / 密码通过后常见的「信任此设备 / 保存浏览器 / 继续」中间页
          if (
            postAuthContinueClicks < 2 &&
            (passwordSubmitted || totpAttempts > 0 || emailOtpSubmitted) &&
            (await evalJs<boolean>(win, clickScript(POST_AUTH_CONTINUE_RE)))
          ) {
            postAuthContinueClicks += 1;
            await sleep(1_500, signal);
            handledIntermediate = true;
            break;
          }
        }

        // 如果仍停在邮箱页且超过 20 秒没有切向密码/验证码页，则判定邮箱被拒
        if (
          dom.hasEmail &&
          !dom.hasPassword &&
          !dom.hasCode &&
          !passwordSubmitted &&
          !emailOtpSubmitted &&
          totpAttempts === 0 &&
          Date.now() - emailStuckSince > 20_000
        ) {
          if (CHECKPOINT_RE.test(`${dom.url} ${dom.bodyText}`)) {
            onPhase?.('needs-human');
            return { ok: false, reason: 'needs-human', canShow: true };
          }
          return { ok: false, reason: 'email-rejected', canShow: true };
        }

        // 已提交密码但密码页长时间未跳转
        if (dom.hasPassword && passwordSubmitted && passwordWaitSince > 0 && Date.now() - passwordWaitSince > 16_000) {
          if (CHECKPOINT_RE.test(`${dom.url} ${dom.bodyText}`)) {
            onPhase?.('needs-human');
            return { ok: false, reason: 'needs-human', canShow: true };
          }
          return { ok: false, reason: 'password-rejected', canShow: true };
        }

        await sleep(600, signal);
        dom = await inspectLoginDom(win);
      }

      if (handledIntermediate) continue;
      if (await checkSignedIn()) return { ok: true };

      if (HUMAN_CHECKPOINT_RE.test(dom.bodyText)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }

      // 分支 A：密码输入步骤
      if (dom.hasPassword && !passwordSubmitted) {
        if (!params.password) {
          if (
            params.inboxUrl &&
            !triedSwitchToEmail &&
            (await evalJs<boolean>(win, clickInteractiveTextScript(SWITCH_TO_EMAIL_CODE_RE)))
          ) {
            triedSwitchToEmail = true;
            emailStuckSince = Date.now();
            await sleep(1_500, signal);
            continue;
          }
          return { ok: false, reason: 'missing-password', canShow: true };
        }

        onPhase?.('submitting-password');
        if (!(await typeIntoField(win, PASSWORD_FIELD, params.password))) {
          return { ok: false, reason: 'error', canShow: true };
        }
        passwordSubmitted = true;
        passwordWaitSince = Date.now();
        await sleep(400, signal);
        await submitForm(win, PASSWORD_SUBMIT_RE, PASSWORD_FIELD);

        // 等待密码提交后的跳转或报错（最多 15 秒）
        const pwDeadline = Date.now() + 15_000;
        while (Date.now() < pwDeadline) {
          await sleep(700, signal);
          if (await checkSignedIn()) return { ok: true };
          const nextDom = await inspectLoginDom(win);
          if (HUMAN_CHECKPOINT_RE.test(nextDom.bodyText)) {
            onPhase?.('needs-human');
            return { ok: false, reason: 'needs-human', canShow: true };
          }
          if (PASSWORD_REJECTED_RE.test(nextDom.bodyText)) {
            return { ok: false, reason: 'password-rejected', canShow: true };
          }
          if (!nextDom.hasPassword || nextDom.hasCode) break;
        }
        continue;
      }

      // 分支 B：6 位验证码步骤（自动识别 2FA 验证器 TOTP 或邮箱验证码）
      if (dom.hasCode) {
        // 若当前是密码+2FA 账号（或未提供收件箱）且尚未输过密码，只要页面提供「改为使用密码 / Use password instead」，
        // 无论页面文案是什么语言，先无条件切到密码登录页，绝不误把 2FA 码填进邮箱安全码框或去轮询收件箱
        if (
          params.password &&
          !passwordSubmitted &&
          !triedSwitchToPassword &&
          (preferPasswordTotp || !params.inboxUrl || !inbox) &&
          (await evalJs<boolean>(win, clickInteractiveTextScript(SWITCH_TO_PASSWORD_RE)))
        ) {
          triedSwitchToPassword = true;
          await sleep(1_200, signal);
          continue;
        }

        const stepKind = classifyVerificationStep(`${dom.url}\n${dom.bodyText}`, {
          hasTotpSecret: Boolean(params.totpSecret),
          hasInboxUrl: Boolean(params.inboxUrl),
          passwordSubmitted,
        });

        if (stepKind === 'totp') {
          if (!params.totpSecret) {
            return { ok: false, reason: 'missing-totp', canShow: true };
          }
          if (totpAttempts >= 2) {
            return { ok: false, reason: 'totp-rejected', canShow: true };
          }

          onPhase?.('submitting-2fa');
          if (totpAttempts === 0) {
            const rem = totpSecondsRemaining();
            if (rem <= 3) {
              await sleep((rem + 1) * 1_000, signal);
            }
          } else {
            // 首次 2FA 未通过时，等待进入下一个 30 秒 TOTP 周期再重试一次（兜底轻微时钟偏移）
            const waitNextDeadline = Date.now() + 33_000;
            while (
              Math.floor(Date.now() / 30_000) === lastTotpCounter &&
              Date.now() < waitNextDeadline
            ) {
              await sleep(1_000, signal);
            }
          }

          lastTotpCounter = Math.floor(Date.now() / 30_000);
          let totpCode: string | undefined = generateTotpCode(params.totpSecret);
          const typed = await typeIntoField(win, CODE_FIELD, totpCode);
          totpCode = undefined;
          if (!typed) {
            return { ok: false, reason: 'no-code-field', canShow: true };
          }
          totpAttempts += 1;
          await sleep(450, signal);
          await submitForm(win, SUBMIT_RE, CODE_FIELD);

          const totpDeadline = Date.now() + 16_000;
          let rejectedThisAttempt = false;
          while (Date.now() < totpDeadline) {
            await sleep(800, signal);
            if (await checkSignedIn()) return { ok: true };
            const nextDom = await inspectLoginDom(win);
            if (HUMAN_CHECKPOINT_RE.test(nextDom.bodyText)) {
              onPhase?.('needs-human');
              return { ok: false, reason: 'needs-human', canShow: true };
            }
            if (CODE_REJECTED_RE.test(nextDom.bodyText)) {
              rejectedThisAttempt = true;
              break;
            }
            if (!nextDom.hasCode) break;
          }
          if (rejectedThisAttempt && totpAttempts >= 2) {
            return { ok: false, reason: 'totp-rejected', canShow: true };
          }
          continue;
        }

        // stepKind === 'email'
        // 当导入了「邮箱 + 密码 + 2FA」（或仅密码无收件箱）且尚未提交密码时，
        // 优先点击页面上的「改为使用密码 / Use password instead」切入密码+2FA 链路，绝不卡在收邮件验证码
        if (
          params.password &&
          !passwordSubmitted &&
          !triedSwitchToPassword &&
          (preferPasswordTotp || !params.inboxUrl || !inbox) &&
          (await evalJs<boolean>(win, clickInteractiveTextScript(SWITCH_TO_PASSWORD_RE)))
        ) {
          triedSwitchToPassword = true;
          await sleep(1_200, signal);
          continue;
        }
        if (!params.inboxUrl || !inbox) {
          return { ok: false, reason: 'missing-inbox', canShow: true };
        }
        if (emailOtpSubmitted) {
          if (CODE_REJECTED_RE.test(dom.bodyText)) {
            return { ok: false, reason: 'code-rejected', canShow: true };
          }
          // 已经提交过邮箱验证码且未报错，给一次跳离等待
          await sleep(1_500, signal);
          continue;
        }

        const baseline: InboxOtpSnapshot = before ?? { codes: [], entries: [] };
        onPhase?.('polling-code');
        let code: string | undefined;
        const timeoutMs = params.codeTimeoutMs ?? 120_000;
        const started = Date.now();
        let resent = false;
        while (!code && Date.now() - started < timeoutMs) {
          await sleep(4_000, signal);
          try {
            code = pickFreshInboxCode(
              baseline,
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
        emailOtpSubmitted = true;
        await sleep(500, signal);
        await submitForm(win, SUBMIT_RE, CODE_FIELD);

        const otpDeadline = Date.now() + 18_000;
        while (Date.now() < otpDeadline) {
          await sleep(800, signal);
          if (await checkSignedIn()) return { ok: true };
          const nextDom = await inspectLoginDom(win);
          if (HUMAN_CHECKPOINT_RE.test(nextDom.bodyText)) {
            onPhase?.('needs-human');
            return { ok: false, reason: 'needs-human', canShow: true };
          }
          if (CODE_REJECTED_RE.test(nextDom.bodyText)) {
            return { ok: false, reason: 'code-rejected', canShow: true };
          }
          if (!nextDom.hasCode) break;
        }
        continue;
      }

      // 既没有密码框也没有验证码框：判断是否落在非密码/非2FA 的人机检查页，或等待 OIDC 最终落地
      if (CHECKPOINT_RE.test(`${dom.url} ${dom.bodyText}`)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      break;
    }

    // 最终落地等待（等待 OIDC 回调与 muse.ai 会话 Cookie 就绪）
    const doneDeadline = Date.now() + 30_000;
    while (Date.now() < doneDeadline) {
      if (await checkSignedIn()) return { ok: true };
      if (win.isDestroyed()) {
        if (signal.aborted) throw new AbortedError();
        return (await isSignedIn()) ? { ok: true } : { ok: false, reason: 'timeout' };
      }
      const dom = await inspectLoginDom(win);
      if (HUMAN_CHECKPOINT_RE.test(dom.bodyText)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      if (
        postAuthContinueClicks < 2 &&
        !dom.hasEmail &&
        !dom.hasPassword &&
        !dom.hasCode &&
        (await evalJs<boolean>(win, clickScript(POST_AUTH_CONTINUE_RE)))
      ) {
        postAuthContinueClicks += 1;
        await sleep(1_500, signal);
        continue;
      }
      if (CHECKPOINT_RE.test(`${dom.url} ${dom.bodyText}`)) {
        onPhase?.('needs-human');
        return { ok: false, reason: 'needs-human', canShow: true };
      }
      if (CODE_REJECTED_RE.test(dom.bodyText)) {
        return {
          ok: false,
          reason: totpAttempts > 0 && !emailOtpSubmitted ? 'totp-rejected' : 'code-rejected',
          canShow: true,
        };
      }
      if (passwordSubmitted && PASSWORD_REJECTED_RE.test(dom.bodyText)) {
        return { ok: false, reason: 'password-rejected', canShow: true };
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
    inbox?.dispose();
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
          const hasLogin = !!document.querySelector(${JSON.stringify(`${EMAIL_FIELD}, ${PASSWORD_FIELD}, ${CODE_FIELD}`)});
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
    const inboxUrl = input.inboxUrl?.trim() || undefined;
    const password = typeof input.password === 'string' && input.password.length > 0 ? input.password : undefined;
    const totpSecret = input.totpSecret ? (normalizeBase32Secret(input.totpSecret) ?? undefined) : undefined;
    if (inboxUrl && !isSafePublicInboxUrl(inboxUrl)) {
      return {
        ok: false,
        reason: 'inbox-unreachable',
        errorMessage: '收件箱链接必须是公网 http(s):// 地址',
      };
    }
    if (!inboxUrl && !(password && totpSecret)) {
      return {
        ok: false,
        reason: 'missing-inbox',
        errorMessage: '请提供公网收件箱链接，或同时提供密码与 2FA 密钥',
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
          password,
          totpSecret,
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
