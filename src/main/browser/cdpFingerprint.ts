import type { Session, WebContents } from 'electron';
import type { AccountFingerprintProfile, ResolvedGeoFingerprint } from '../../shared/types';
import {
  buildCoherentMacChromeUa,
  buildFingerprintInjectionScript,
  isAllowedSessionPermission,
} from './fingerprintProfile';

const injectedScriptIdByWc = new WeakMap<WebContents, string>();
const detachBoundWc = new WeakSet<WebContents>();
const latestProfileByWc = new WeakMap<
  WebContents,
  { profile: AccountFingerprintProfile; resolved: ResolvedGeoFingerprint }
>();
const sessionHeaderConfig = new Map<string, { acceptLanguage: string; userAgent: string }>();
const boundHeaderSessions = new Set<string>();

export function releaseSessionHeaderIsolation(partition: string): void {
  sessionHeaderConfig.delete(partition);
  boundHeaderSessions.delete(partition);
}

export function applySessionHeaderAndPermissionIsolation(
  partition: string,
  ses: Session,
  resolved: ResolvedGeoFingerprint,
  baseUa: string,
  macOsVersion: string,
): void {
  const { userAgent } = buildCoherentMacChromeUa(baseUa, macOsVersion);
  sessionHeaderConfig.set(partition, {
    acceptLanguage: resolved.acceptLanguage,
    userAgent,
  });

  if (boundHeaderSessions.has(partition)) return;
  boundHeaderSessions.add(partition);

  ses.webRequest.onBeforeSendHeaders((details, callback) => {
    const cfg = sessionHeaderConfig.get(partition);
    if (!cfg) {
      callback({ requestHeaders: details.requestHeaders });
      return;
    }
    const headers = { ...details.requestHeaders };
    // Remove any existing casing variants before setting normalized headers
    for (const key of Object.keys(headers)) {
      const lower = key.toLowerCase();
      if (lower === 'accept-language' || lower === 'user-agent') {
        delete headers[key];
      }
    }
    headers['Accept-Language'] = cfg.acceptLanguage;
    headers['User-Agent'] = cfg.userAgent;
    callback({ requestHeaders: headers });
  });

  // Strict least-privilege allowlist: deny geolocation, media, clipboard-read, USB/HID/serial/bluetooth, etc.
  ses.setPermissionRequestHandler((_wc, permission, callback) => {
    callback(isAllowedSessionPermission(permission));
  });
  ses.setPermissionCheckHandler((_wc, permission) => {
    return isAllowedSessionPermission(permission);
  });
}

async function sendCdpCommand<T = unknown>(
  wc: WebContents,
  method: string,
  params?: Record<string, unknown>,
  timeoutMs = 3000,
): Promise<T | null> {
  if (wc.isDestroyed() || !wc.debugger.isAttached()) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    return await Promise.race([
      wc.debugger.sendCommand(method, params) as Promise<T>,
      new Promise<null>((resolve) => {
        timer = setTimeout(() => resolve(null), timeoutMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

export async function applyCdpFingerprintToWebContents(
  wc: WebContents,
  profile: AccountFingerprintProfile,
  resolved: ResolvedGeoFingerprint,
): Promise<void> {
  if (wc.isDestroyed()) return;

  latestProfileByWc.set(wc, { profile, resolved });

  const { userAgent, chromeFullVersion, chromeMajor, platformVersion } = buildCoherentMacChromeUa(
    wc.getUserAgent(),
    profile.macOsVersion,
  );
  wc.setUserAgent(userAgent);
  wc.setWebRTCIPHandlingPolicy('disable_non_proxied_udp');

  // Chromium 134 / Electron 35 中，未挂载且未加载任何文档的新建 WebContentsView 尚未初始化 RenderFrameHost，
  // 直接发送 CDP 命令会永久挂起。先本地加载 about:blank（零网络请求）以激活帧宿主，再注入指纹。
  if (!wc.getURL()) {
    await wc.loadURL('about:blank').catch(() => {});
    if (wc.isDestroyed()) return;
  }

  if (!detachBoundWc.has(wc)) {
    detachBoundWc.add(wc);
    wc.debugger.on('detach', (_evt, reason) => {
      injectedScriptIdByWc.delete(wc);
      // If Chromium detached unexpectedly (not target closed or user DevTools), re-apply overrides
      if (reason !== 'target closed' && reason !== 'canceled_by_user' && !wc.isDestroyed()) {
        const latest = latestProfileByWc.get(wc);
        if (latest) {
          setTimeout(() => {
            if (!wc.isDestroyed() && !wc.debugger.isAttached()) {
              void applyCdpFingerprintToWebContents(wc, latest.profile, latest.resolved);
            }
          }, 200);
        }
      }
    });
  }

  try {
    if (!wc.debugger.isAttached()) {
      wc.debugger.attach('1.3');
    }
  } catch {
    // If debugger attach fails on a transient destroyed WC, bail cleanly
    return;
  }

  await sendCdpCommand(wc, 'Page.enable');

  // 1. Native Chromium V8/ICU Timezone override
  const tzRes = await sendCdpCommand(wc, 'Emulation.setTimezoneOverride', {
    timezoneId: resolved.timezoneId,
  });
  if (tzRes === null) {
    // Fallback to America/Los_Angeles if custom timezone string is invalid
    await sendCdpCommand(wc, 'Emulation.setTimezoneOverride', {
      timezoneId: 'America/Los_Angeles',
    });
  }

  // 2. Native Chromium Locale override
  await sendCdpCommand(wc, 'Emulation.setLocaleOverride', {
    locale: resolved.locale,
  });

  // 3. Native Chromium HardwareConcurrency override (works in main thread + workers)
  await sendCdpCommand(wc, 'Emulation.setHardwareConcurrencyOverride', {
    hardwareConcurrency: profile.hardwareConcurrency,
  });

  // 4. Native Chromium User-Agent + Accept-Language + Sec-CH-UA Client Hints override
  await sendCdpCommand(wc, 'Emulation.setUserAgentOverride', {
    userAgent,
    acceptLanguage: resolved.acceptLanguage,
    platform: 'MacIntel',
    userAgentMetadata: {
      brands: [
        { brand: 'Chromium', version: chromeMajor },
        { brand: 'Google Chrome', version: chromeMajor },
        { brand: 'Not:A-Brand', version: '24' },
      ],
      fullVersionList: [
        { brand: 'Chromium', version: chromeFullVersion },
        { brand: 'Google Chrome', version: chromeFullVersion },
        { brand: 'Not:A-Brand', version: '24.0.0.0' },
      ],
      fullVersion: chromeFullVersion,
      platform: 'macOS',
      platformVersion,
      architecture: 'arm',
      model: '',
      mobile: false,
      bitness: '64',
      wow64: false,
    },
  });

  // 5. Early document injection (runs before ANY site JS in top frame & iframes)
  const prevScriptId = injectedScriptIdByWc.get(wc);
  if (prevScriptId) {
    await sendCdpCommand(wc, 'Page.removeScriptToEvaluateOnNewDocument', {
      identifier: prevScriptId,
    });
  }

  const source = buildFingerprintInjectionScript(profile, resolved);
  const res = await sendCdpCommand<{ identifier?: string }>(
    wc,
    'Page.addScriptToEvaluateOnNewDocument',
    { source },
  );
  if (res?.identifier) {
    injectedScriptIdByWc.set(wc, res.identifier);
  }
}
