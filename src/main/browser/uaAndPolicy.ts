const ALLOWED_POPUP_HOSTS = [
  'muse.ai',
  'meta.com',
  'facebook.com',
  'fb.com',
  'instagram.com',
  'threads.net',
  'accounts.google.com',
  'appleid.apple.com',
  'auth.meta.com',
  'challenges.cloudflare.com',
];

export const MUSE_HOME_URL = 'https://muse.ai';

export function sanitizeChromeUserAgent(rawUa: string): string {
  // Remove Electron/x.y.z and custom app name tokens like muse-workbench/0.1.0 before Chrome/
  let cleaned = rawUa
    .replace(/\sElectron\/[^\s]+/g, '')
    .replace(/\s(?:muse-workbench|Muse\s*Workbench)\/[^\s]+/gi, '');

  // Normalize any duplicate spaces
  cleaned = cleaned.replace(/\s{2,}/g, ' ').trim();
  return cleaned;
}

export function shouldAllowInSessionPopup(rawUrl: string): boolean {
  if (!rawUrl) return false;
  if (rawUrl === 'about:blank') return true;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return false;
  }
  const host = parsed.hostname.toLowerCase();
  return ALLOWED_POPUP_HOSTS.some((allowed) => host === allowed || host.endsWith(`.${allowed}`));
}
