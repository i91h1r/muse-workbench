import { httpGetThroughLocalProxy } from './mihomoManager';

const CLASH_SUBSCRIPTION_UA = 'clash.meta/1.19.0';

async function fetchDirectSubscription(trimmedUrl: string, timeoutMs: number): Promise<string> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const res = await fetch(trimmedUrl, {
      headers: {
        'User-Agent': CLASH_SUBSCRIPTION_UA,
        Accept: 'text/yaml, text/plain, */*',
      },
      redirect: 'follow',
      signal: controller.signal,
    });
    if (!res.ok) {
      throw new Error(`拉取订阅失败 (HTTP ${res.status})`);
    }
    const text = await res.text();
    return decodeMaybeBase64Yaml(text);
  } finally {
    clearTimeout(timer);
  }
}

export async function fetchSubscriptionYaml(
  url: string,
  options?: { proxyUrl?: string | null; timeoutMs?: number },
): Promise<string> {
  const trimmedUrl = url.trim();
  if (!/^https?:\/\//i.test(trimmedUrl)) {
    throw new Error('订阅地址必须以 http:// 或 https:// 开头');
  }

  const timeoutMs = options?.timeoutMs ?? 15000;
  const proxyUrl = options?.proxyUrl?.trim();

  if (proxyUrl) {
    const parsedProxy = new URL(proxyUrl);
    if (parsedProxy.hostname !== '127.0.0.1' && parsedProxy.hostname !== 'localhost') {
      throw new Error('拉取订阅仅支持填写本机代理地址（如 http://127.0.0.1:10808）');
    }
    const proxyPort = Number(parsedProxy.port);
    if (!Number.isInteger(proxyPort) || proxyPort <= 0) {
      throw new Error('本地代理端口无效');
    }
    try {
      const res = await httpGetThroughLocalProxy(proxyPort, trimmedUrl, timeoutMs, 5, {
        userAgent: CLASH_SUBSCRIPTION_UA,
      });
      if (res.statusCode < 200 || res.statusCode >= 300) {
        throw new Error(`通过本地代理拉取订阅失败 (HTTP ${res.statusCode})`);
      }
      return decodeMaybeBase64Yaml(res.body);
    } catch (proxyErr) {
      // If user closed v2rayN (ECONNREFUSED on local proxy), fall back seamlessly to direct fetch
      const msg = proxyErr instanceof Error ? proxyErr.message : String(proxyErr);
      if (/ECONNREFUSED|本地代理通道连接失败/i.test(msg)) {
        return fetchDirectSubscription(trimmedUrl, timeoutMs);
      }
      throw proxyErr;
    }
  }

  return fetchDirectSubscription(trimmedUrl, timeoutMs);
}

function decodeMaybeBase64Yaml(text: string): string {
  const trimmed = text.trim();
  if (trimmed.includes('proxies:')) return text;
  // Some airports return base64-encoded Clash YAML
  if (/^[A-Za-z0-9+/=\r\n]+$/.test(trimmed)) {
    try {
      const decoded = Buffer.from(trimmed.replace(/\s+/g, ''), 'base64').toString('utf8');
      if (decoded.includes('proxies:')) return decoded;
    } catch {
      // fall through
    }
  }
  return text;
}
