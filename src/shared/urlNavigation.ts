export type AddressNormalizeResult =
  | { ok: true; url: string }
  | { ok: false; error: string };

const EXPLICIT_SCHEME_RE = /^([a-zA-Z][a-zA-Z0-9+.-]*):/;
const LOCAL_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?(\/.*)?$/i;
const BARE_DOMAIN_RE = /^[^\s/]+\.[^\s/]+(\/.*)?$/;

/**
 * 将用户在地址栏输入的网址或关键词规范化为安全的 http/https 地址。
 * 拒绝 file://、javascript:、data:、chrome:// 等非网页协议。
 */
export function normalizeAddressInput(raw: string): AddressNormalizeResult {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: '请输入网址或搜索关键词' };
  }

  const schemeMatch = trimmed.match(EXPLICIT_SCHEME_RE);
  if (schemeMatch) {
    const scheme = schemeMatch[1].toLowerCase();
    // 兼容 host:port/path 形式（如 localhost:3000/test 或 127.0.0.1:8080）
    if (LOCAL_HOST_RE.test(trimmed)) {
      try {
        return { ok: true, url: new URL(`http://${trimmed}`).toString() };
      } catch {
        return { ok: false, error: '网址格式无效' };
      }
    }
    if (scheme !== 'http' && scheme !== 'https') {
      return { ok: false, error: '仅支持访问 http:// 或 https:// 网页' };
    }
    try {
      return { ok: true, url: new URL(trimmed).toString() };
    } catch {
      return { ok: false, error: '网址格式无效' };
    }
  }

  if (!/\s/.test(trimmed) && BARE_DOMAIN_RE.test(trimmed)) {
    try {
      return { ok: true, url: new URL(`https://${trimmed}`).toString() };
    } catch {
      return { ok: false, error: '网址格式无效' };
    }
  }

  return {
    ok: true,
    url: `https://www.google.com/search?q=${encodeURIComponent(trimmed)}`,
  };
}
