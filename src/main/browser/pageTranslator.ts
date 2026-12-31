import http from 'node:http';
import tls from 'node:tls';
import type { TranslateTargetLang } from '../../shared/types';
import { parseRawHttpResponse } from '../proxy/mihomoManager';

export type TranslateSourceLang = 'auto' | 'ja' | 'ko' | 'zh-CN';

export type TranslateTransport = (
  text: string,
  targetLang: TranslateTargetLang,
  localProxyPort?: number | null,
  sourceLang?: TranslateSourceLang,
) => Promise<string>;

export interface ExtractedPageTexts {
  pageLang: string;
  hasJapaneseDom: boolean;
  items: Array<{ id: number; text: string }>;
}

const MAX_CACHE_ENTRIES = 10000;
const MAX_BATCH_ITEMS = 24;
const MAX_BATCH_CHARS = 2200;

const PURE_NON_TEXT_RE = /^[\d\s.,:;+\-*/%×x()[\]{}<>|\\/_~`!@#$^&=?'"]+$/u;
const NUMBER_UNIT_RE =
  /^[+-]?\d+(?:\.\d+)?\s*(?:ms|s|sec|min|m|h|hr|px|em|rem|vw|vh|b|kb|mb|gb|tb|db|hz|khz|fps|kbps|mbps|%|℃|°c|°f)$/i;
const URL_RE = /^https?:\/\/\S+$/i;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const FILENAME_RE =
  /^[A-Za-z0-9._-]+\.(?:txt|jpg|jpeg|png|webp|gif|svg|avif|mp4|webm|mov|mkv|mp3|wav|m4a|pdf|json|yaml|yml|js|jsx|ts|tsx|css|scss|html|py|go|rs|sh|md|zip|tar|gz|csv|log|env)$/i;
const CODE_IDENT_RE = /^[A-Za-z_][A-Za-z0-9_.-]*$/;
const HAS_LETTER_RE = /\p{L}/u;

const HAS_KANA_RE = /[\u3040-\u309F\u30A0-\u30FF\u31F0-\u31FF\uFF66-\uFF9F]/;
const HAS_HANGUL_RE = /[\uAC00-\uD7AF\u1100-\u11FF]/;
const HAS_HAN_RE = /[\u4E00-\u9FFF\u3400-\u4DBF]/;

// 仅存在于简体中文、不会出现在日语常用汉字中的特征字，用于精准识别并跳过已为简体中文的聊天正文
const SIMPLIFIED_ZH_ONLY_RE =
  /[这那们为么说对进发时动视页请吗呢吧啊哦啦啥谁怎经让从给开关设网账节删创简单确认处应现机构问题语译结果错误选变优显隐获载输导备标帮联统环检测扫过滤层级类总据录档码锁墙尘气缓镜头红长乐约频图号复杂击闭败择换质藏签释径钥烟继]/;

// 常见中文短回复或句子虚词（不含日语高频 UI 词如 招待/待機中/本日/今日）
const ZH_SHORT_COMMON_RE =
  /^(?:好|好的|可以|行|不行|没问题|是的|不是|没有|不要|确认|继续|取消|停止|开始|谢谢|你好|您好|什么|怎么|为什么|重新|再试|收到|了解)$/;
const ZH_PARTICLE_RE = /[我你他她它的了了吗呢吧啊哦嘛啦这那很太]/;

// 仅存在于日语新字体/繁体汉字、不属于简体中文的常见字，用于在无假名时识别日语 UI 标签（如 進行中/作業中/毎日/通話/音声検出）
const JP_TRAD_KANJI_RE =
  /[進業毎話検機動画見開閉変終済実読書気電時間問題説記録証認長門発経験戦総統続連選択設網頁請語訳結錯誤優顕隠獲載輸導具備標環測過層級類拠単確処応現構視頻図号対伝売買戻抜聴観覧達違遅雑頭顔願駅黒黙紹]/;

export function shouldTranslateText(raw: string): boolean {
  if (!raw) return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 5000) return false;
  if (!HAS_LETTER_RE.test(trimmed)) return false;
  if (PURE_NON_TEXT_RE.test(trimmed)) return false;
  if (NUMBER_UNIT_RE.test(trimmed)) return false;
  if (URL_RE.test(trimmed) || EMAIL_RE.test(trimmed)) return false;
  if (FILENAME_RE.test(trimmed)) return false;
  if (/^[A-Za-z]$/.test(trimmed)) return false;
  // 跳过带下划线或点号的代码标识符（如 media.generate_single_video、invalid_arguments、V_S09c）
  if (CODE_IDENT_RE.test(trimmed) && (trimmed.includes('_') || trimmed.includes('.'))) {
    return false;
  }
  return true;
}

/**
 * 为每条待翻译文本判定独立的源语言桶，避免中/日/英混在同一批导致 Google sl=auto 误判而漏翻。
 */
export function classifyTranslationSource(
  core: string,
  targetLang: TranslateTargetLang,
  isJapanesePage: boolean,
): TranslateSourceLang | 'skip' {
  const trimmed = core.trim();
  if (!trimmed || !shouldTranslateText(trimmed)) return 'skip';

  const hasKana = HAS_KANA_RE.test(trimmed);
  const hasHangul = HAS_HANGUL_RE.test(trimmed);
  const hasHan = HAS_HAN_RE.test(trimmed);

  if (targetLang === 'zh-CN') {
    if (hasKana) return 'ja';
    if (hasHangul) return 'ko';
    if (!hasHan) return 'auto'; // 英文、欧语等非 CJK 单独分桶，绝不与中文/日文混批

    // 含简体中文特有字或明显中文口语/短回复 -> 直接跳过，既快又不破坏用户的中文对话
    if (SIMPLIFIED_ZH_ONLY_RE.test(trimmed) || ZH_SHORT_COMMON_RE.test(trimmed)) {
      return 'skip';
    }
    if (JP_TRAD_KANJI_RE.test(trimmed)) {
      return isJapanesePage ? 'ja' : 'auto';
    }
    if (ZH_PARTICLE_RE.test(trimmed)) {
      return 'skip';
    }
    // 日语界面上的纯汉字短标签（如 招待、待機中、今日、本日17:21）显式走 sl=ja
    if (isJapanesePage && trimmed.length <= 14) {
      return 'ja';
    }
    return 'skip';
  }

  if (targetLang === 'zh-TW') {
    if (hasKana) return 'ja';
    if (hasHangul) return 'ko';
    if (!hasHan) return 'auto';
    if (SIMPLIFIED_ZH_ONLY_RE.test(trimmed)) return 'zh-CN';
    if (isJapanesePage && (JP_TRAD_KANJI_RE.test(trimmed) || trimmed.length <= 14)) {
      return 'ja';
    }
    return 'skip';
  }

  if (targetLang === 'en') {
    if (hasKana) return 'ja';
    if (hasHangul) return 'ko';
    if (hasHan) {
      if (SIMPLIFIED_ZH_ONLY_RE.test(trimmed)) return 'zh-CN';
      return isJapanesePage ? 'ja' : 'zh-CN';
    }
    // 纯 ASCII 英文在目标为英文时跳过
    if (/^[\x00-\x7F]+$/.test(trimmed)) return 'skip';
    return 'auto';
  }

  // targetLang === 'ja'
  if (hasKana && !SIMPLIFIED_ZH_ONLY_RE.test(trimmed)) return 'skip';
  if (hasHangul) return 'ko';
  if (hasHan) return 'zh-CN';
  return 'auto';
}

export function parseGoogleGtxResponse(rawJson: string): string {
  const parsed = JSON.parse(rawJson) as unknown;
  if (!Array.isArray(parsed) || !Array.isArray(parsed[0])) {
    throw new Error('翻译响应格式异常');
  }
  const chunks: string[] = [];
  for (const seg of parsed[0]) {
    if (Array.isArray(seg) && typeof seg[0] === 'string') {
      chunks.push(seg[0]);
    }
  }
  return chunks.join('');
}

function httpPostFormThroughLocalProxy(
  localProxyPort: number,
  targetUrl: string,
  formBody: string,
  timeoutMs = 9000,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(targetUrl);
    const targetPort = parsed.port ? Number(parsed.port) : 443;
    const targetPath = `${parsed.pathname}${parsed.search}`;
    const bodyBuf = Buffer.from(formBody, 'utf8');

    let settled = false;
    let activeReq: http.ClientRequest | null = null;
    let activeSocket: { destroy(): void } | null = null;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        activeSocket?.destroy();
      } catch {
        // ignore
      }
      try {
        activeReq?.destroy();
      } catch {
        // ignore
      }
      fn();
    };

    const timer = setTimeout(() => {
      finish(() => reject(new Error('翻译通道连接超时')));
    }, timeoutMs);

    const connectReq = http.request({
      host: '127.0.0.1',
      port: localProxyPort,
      method: 'CONNECT',
      path: `${parsed.hostname}:${targetPort}`,
    });
    activeReq = connectReq;

    connectReq.on('connect', (res, socket) => {
      activeSocket = socket;
      if (res.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(new Error(`代理隧道建立失败 (HTTP ${res.statusCode})`)));
        return;
      }

      const tlsSocket = tls.connect(
        {
          socket,
          servername: parsed.hostname,
          ALPNProtocols: ['http/1.1'],
        },
        () => {
          const head = [
            `POST ${targetPath} HTTP/1.1`,
            `Host: ${parsed.host}`,
            'User-Agent: Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/134.0.0.0 Safari/537.36',
            'Content-Type: application/x-www-form-urlencoded;charset=UTF-8',
            `Content-Length: ${bodyBuf.length}`,
            'Accept: application/json, text/plain, */*',
            'Connection: close',
            '',
            '',
          ].join('\r\n');
          tlsSocket.write(head);
          tlsSocket.write(bodyBuf);
        },
      );
      activeSocket = tlsSocket;

      const chunks: Buffer[] = [];
      const onDone = (): void => {
        try {
          const parsedResp = parseRawHttpResponse(Buffer.concat(chunks));
          finish(() => resolve({ statusCode: parsedResp.statusCode, body: parsedResp.body }));
        } catch (err) {
          finish(() => reject(err instanceof Error ? err : new Error(String(err))));
        }
      };

      tlsSocket.on('data', (chunk: Buffer) => chunks.push(chunk));
      tlsSocket.on('end', onDone);
      tlsSocket.on('close', onDone);
      tlsSocket.on('error', (err) => finish(() => reject(err)));
    });

    connectReq.on('error', (err) => finish(() => reject(err)));
    connectReq.end();
  });
}

export function createGoogleGtxTransport(
  resolveDefaultProxyPort?: () => number | null,
): TranslateTransport {
  return async (
    text: string,
    targetLang: TranslateTargetLang,
    overrideProxyPort?: number | null,
    sourceLang: TranslateSourceLang = 'auto',
  ): Promise<string> => {
    const endpoint = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=${encodeURIComponent(sourceLang)}&tl=${encodeURIComponent(targetLang)}&dt=t`;
    const formBody = new URLSearchParams({ q: text }).toString();
    const proxyPort =
      overrideProxyPort !== undefined
        ? overrideProxyPort
        : (resolveDefaultProxyPort?.() ?? null);

    if (proxyPort !== null) {
      try {
        const res = await httpPostFormThroughLocalProxy(proxyPort, endpoint, formBody, 9000);
        if (res.statusCode >= 200 && res.statusCode < 300) {
          return parseGoogleGtxResponse(res.body);
        }
        throw new Error(`翻译接口返回 HTTP ${res.statusCode}`);
      } catch (proxyErr) {
        try {
          const direct = await fetch(endpoint, {
            method: 'POST',
            headers: {
              'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
              'User-Agent': 'Mozilla/5.0',
            },
            body: formBody,
            signal: AbortSignal.timeout(5000),
          });
          if (direct.ok) {
            return parseGoogleGtxResponse(await direct.text());
          }
        } catch {
          // 保留主代理错误信息
        }
        throw proxyErr;
      }
    }

    const res = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded;charset=UTF-8',
        'User-Agent': 'Mozilla/5.0',
      },
      body: formBody,
      signal: AbortSignal.timeout(8000),
    });
    if (!res.ok) {
      throw new Error(`翻译服务暂不可用 (HTTP ${res.status})`);
    }
    return parseGoogleGtxResponse(await res.text());
  };
}

function splitSurroundingWhitespace(raw: string): {
  leading: string;
  core: string;
  trailing: string;
} {
  const leadingMatch = raw.match(/^\s*/);
  const trailingMatch = raw.match(/\s*$/);
  const leading = leadingMatch?.[0] ?? '';
  const trailing = trailingMatch?.[0] ?? '';
  const core = raw.slice(leading.length, raw.length - trailing.length);
  return { leading, core, trailing };
}

export class PageTranslationService {
  private cache = new Map<string, string>();

  constructor(private readonly transport: TranslateTransport) {}

  private cacheGet(
    sourceLang: TranslateSourceLang,
    targetLang: TranslateTargetLang,
    core: string,
  ): string | undefined {
    const key = `${sourceLang}\u0000${targetLang}\u0000${core}`;
    const hit = this.cache.get(key);
    if (hit !== undefined) {
      this.cache.delete(key);
      this.cache.set(key, hit);
    }
    return hit;
  }

  private cacheSet(
    sourceLang: TranslateSourceLang,
    targetLang: TranslateTargetLang,
    core: string,
    translated: string,
  ): void {
    // 若含日语假名的句子译回中文时异常原样返回，不写入缓存以免永久污染
    if (targetLang === 'zh-CN' && HAS_KANA_RE.test(core) && translated === core) {
      return;
    }
    const key = `${sourceLang}\u0000${targetLang}\u0000${core}`;
    if (this.cache.has(key)) {
      this.cache.delete(key);
    }
    this.cache.set(key, translated);
    if (this.cache.size > MAX_CACHE_ENTRIES) {
      const oldest = this.cache.keys().next().value;
      if (oldest !== undefined) this.cache.delete(oldest);
    }
  }

  async translateBatch(
    texts: string[],
    targetLang: TranslateTargetLang,
    options?: { localProxyPort?: number | null; isJapanesePage?: boolean },
  ): Promise<string[]> {
    if (texts.length === 0) return [];

    const localProxyPort = options?.localProxyPort;
    const isJapanesePage =
      Boolean(options?.isJapanesePage) || texts.some((t) => HAS_KANA_RE.test(t));

    const parsed = texts.map((raw) => {
      const split = splitSurroundingWhitespace(raw);
      const sourceLang = classifyTranslationSource(split.core, targetLang, isJapanesePage);
      return { ...split, sourceLang };
    });

    // 按 sourceLang 严格分桶（ja / ko / zh-CN / auto），彻底杜绝混批导致 sl=auto 误判漏翻
    const singleBuckets = new Map<TranslateSourceLang, string[]>();
    const singleSeen = new Map<TranslateSourceLang, Set<string>>();
    const multiItems: Array<{ sourceLang: TranslateSourceLang; core: string }> = [];
    const multiSeen = new Set<string>();

    for (const p of parsed) {
      if (p.sourceLang === 'skip' || !p.core) continue;
      if (this.cacheGet(p.sourceLang, targetLang, p.core) !== undefined) continue;

      if (p.core.includes('\n')) {
        const key = `${p.sourceLang}\u0000${p.core}`;
        if (!multiSeen.has(key)) {
          multiSeen.add(key);
          multiItems.push({ sourceLang: p.sourceLang, core: p.core });
        }
      } else {
        let seenSet = singleSeen.get(p.sourceLang);
        if (!seenSet) {
          seenSet = new Set<string>();
          singleSeen.set(p.sourceLang, seenSet);
        }
        if (!seenSet.has(p.core)) {
          seenSet.add(p.core);
          let arr = singleBuckets.get(p.sourceLang);
          if (!arr) {
            arr = [];
            singleBuckets.set(p.sourceLang, arr);
          }
          arr.push(p.core);
        }
      }
    }

    // 1. 每个源语言桶内部按 24 条 / 2200 字符切块
    const chunks: Array<{ sourceLang: TranslateSourceLang; items: string[] }> = [];
    for (const [sourceLang, bucketItems] of singleBuckets.entries()) {
      let currentChunk: string[] = [];
      let currentChars = 0;
      for (const item of bucketItems) {
        if (
          currentChunk.length >= MAX_BATCH_ITEMS ||
          (currentChunk.length > 0 && currentChars + item.length + 1 > MAX_BATCH_CHARS)
        ) {
          chunks.push({ sourceLang, items: currentChunk });
          currentChunk = [];
          currentChars = 0;
        }
        currentChunk.push(item);
        currentChars += item.length + 1;
      }
      if (currentChunk.length > 0) {
        chunks.push({ sourceLang, items: currentChunk });
      }
    }

    const translateSingleChunk = async (
      sourceLang: TranslateSourceLang,
      chunk: string[],
    ): Promise<void> => {
      if (chunk.length === 1) {
        const res = await this.transport(chunk[0]!, targetLang, localProxyPort, sourceLang);
        this.cacheSet(sourceLang, targetLang, chunk[0]!, res.trim() || chunk[0]!);
        return;
      }

      const joined = chunk.join('\n');
      const translatedJoined = await this.transport(joined, targetLang, localProxyPort, sourceLang);
      const lines = translatedJoined.split('\n');

      if (lines.length === chunk.length) {
        for (let i = 0; i < chunk.length; i++) {
          this.cacheSet(sourceLang, targetLang, chunk[i]!, lines[i]?.trim() || chunk[i]!);
        }
        return;
      }

      for (const item of chunk) {
        const single = await this.transport(item, targetLang, localProxyPort, sourceLang);
        this.cacheSet(sourceLang, targetLang, item, single.trim() || item);
      }
    };

    let chunkCursor = 0;
    const chunkWorkers = Math.min(3, chunks.length);
    await Promise.all(
      Array.from({ length: chunkWorkers }, async () => {
        while (chunkCursor < chunks.length) {
          const next = chunks[chunkCursor++]!;
          await translateSingleChunk(next.sourceLang, next.items);
        }
      }),
    );

    // 2. 含换行符的多行文本单独翻译
    let multiCursor = 0;
    const multiWorkers = Math.min(3, multiItems.length);
    await Promise.all(
      Array.from({ length: multiWorkers }, async () => {
        while (multiCursor < multiItems.length) {
          const item = multiItems[multiCursor++]!;
          const translated = await this.transport(
            item.core,
            targetLang,
            localProxyPort,
            item.sourceLang,
          );
          this.cacheSet(item.sourceLang, targetLang, item.core, translated || item.core);
        }
      }),
    );

    return parsed.map((p, idx) => {
      if (p.sourceLang === 'skip' || !p.core) {
        return texts[idx]!;
      }
      const translatedCore = this.cacheGet(p.sourceLang, targetLang, p.core) ?? p.core;
      return `${p.leading}${translatedCore}${p.trailing}`;
    });
  }
}

/**
 * 注入/复用页面无侵入原地翻译控制器：
 * - 挂在不可枚举 Symbol 上，零指纹污染
 * - 弹窗优先扫描（[role="dialog"], dialog[open], [aria-modal="true"], [data-hatch-flight-modal="true"] 排在最前）
 * - MutationObserver 立即置 dirty=true（绝不做会饿死的 clearTimeout 防抖），并同时监听属性显隐变化（open/hidden/data-state/style/class）
 * - 自动记录页面是否包含日文假名，便于后续弹窗里的纯汉字标签精准走 sl=ja
 */
export function buildExtractPendingTextsScript(targetLang: TranslateTargetLang): string {
  return `(() => {
    const SYM = Symbol.for('__muse_tr_ctrl__');
    let ctrl = globalThis[SYM];
    if (!ctrl) {
      ctrl = {
        nextId: 1,
        dirty: false,
        detectedJapanese: false,
        observers: new Set(),
        observedRoots: new WeakSet(),
        textMap: new WeakMap(),
        attrMap: new WeakMap(),
        trackedRecords: new Set(),
        pending: new Map(),
      };
      Object.defineProperty(globalThis, SYM, {
        value: ctrl,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }

    const ensureObserved = (root) => {
      if (!root || ctrl.observedRoots.has(root)) return;
      try {
        const obs = new MutationObserver(() => {
          ctrl.dirty = true;
        });
        obs.observe(root, {
          subtree: true,
          childList: true,
          characterData: true,
          attributes: true,
          attributeFilter: ['style', 'class', 'hidden', 'open', 'data-state', 'aria-hidden'],
        });
        ctrl.observedRoots.add(root);
        ctrl.observers.add(obs);
      } catch {}
    };

    const SKIP_TAGS = new Set([
      'SCRIPT', 'STYLE', 'NOSCRIPT', 'SVG', 'MATH', 'TEXTAREA',
      'PRE', 'CODE', 'KBD', 'SAMP', 'IFRAME', 'CANVAS', 'AUDIO', 'VIDEO',
    ]);
    const KANA_RE = /[\\u3040-\\u309F\\u30A0-\\u30FF\\u31F0-\\u31FF\\uFF66-\\uFF9F]/;

    const isSkippedElement = (el) => {
      if (!el || el.nodeType !== 1) return false;
      let cur = el;
      while (cur && cur.nodeType === 1) {
        if (SKIP_TAGS.has(cur.tagName)) return true;
        const ce = cur.getAttribute && cur.getAttribute('contenteditable');
        if (ce === '' || ce === 'true' || ce === 'plaintext-only') return true;
        cur = cur.parentElement;
      }
      return false;
    };

    const isVisibleElement = (el) => {
      if (!el || el.nodeType !== 1) return true;
      try {
        if (typeof el.checkVisibility === 'function' && !el.checkVisibility()) return false;
        const style = window.getComputedStyle(el);
        if (style && (style.display === 'none' || style.visibility === 'hidden')) return false;
      } catch {}
      return true;
    };

    const quickShouldTranslate = (raw) => {
      const s = raw.trim();
      if (!s || s.length > 5000) return false;
      if (/^[\\d\\s.,:;+\\-*/%×x()[\\]{}<>|\\\\/_~\`!@#$^&=?'"]+$/.test(s)) return false;
      if (/^https?:\\/\\/\\S+$/i.test(s)) return false;
      if (/^[A-Za-z]$/.test(s)) return false;
      return true;
    };

    const collectRoots = (rootDoc) => {
      const roots = [];
      const seenRoots = new Set();
      const pushRoot = (r) => {
        if (!r || seenRoots.has(r)) return;
        seenRoots.add(r);
        roots.push(r);
        ensureObserved(r);
      };

      // 1. 优先把当前打开的弹窗/对话框排在最前面，保证弹窗文字永远第一时间翻译
      try {
        const modals = rootDoc.querySelectorAll(
          '[role="dialog"], dialog[open], [aria-modal="true"], [data-hatch-flight-modal="true"]',
        );
        for (let i = 0; i < modals.length; i++) {
          pushRoot(modals[i]);
        }
      } catch {}

      // 2. 再扫描整个文档与 Shadow DOM / 同源 iframe
      pushRoot(rootDoc.documentElement || rootDoc);
      const walk = (node) => {
        if (!node || !node.querySelectorAll) return;
        const all = node.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.shadowRoot) {
            pushRoot(el.shadowRoot);
            walk(el.shadowRoot);
          }
        }
        const iframes = node.querySelectorAll('iframe');
        for (let i = 0; i < iframes.length; i++) {
          try {
            const doc = iframes[i].contentDocument;
            if (doc && doc.documentElement) {
              pushRoot(doc.documentElement);
              walk(doc);
            }
          } catch {}
        }
      };
      walk(rootDoc);
      return roots;
    };

    ctrl.dirty = false;
    ctrl.pending.clear();
    const targetLang = ${JSON.stringify(targetLang)};
    const batch = [];
    const visitedNodes = new Set();
    const MAX_PER_PASS = 300;
    let hasMore = false;

    const roots = collectRoots(document);

    for (const root of roots) {
      if (batch.length >= MAX_PER_PASS) {
        hasMore = true;
        break;
      }

      const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
      let node;
      while ((node = walker.nextNode())) {
        if (visitedNodes.has(node)) continue;
        visitedNodes.add(node);

        const val = node.nodeValue || '';
        if (!quickShouldTranslate(val)) continue;
        if (KANA_RE.test(val)) ctrl.detectedJapanese = true;

        const parent = node.parentElement;
        if (!parent || isSkippedElement(parent) || !isVisibleElement(parent)) continue;

        const existing = ctrl.textMap.get(node);
        let sourceText = val;
        if (existing) {
          if (val === existing.translated && existing.lang === targetLang) {
            continue;
          }
          if (val === existing.translated && existing.lang !== targetLang) {
            sourceText = existing.orig;
          } else {
            sourceText = val;
          }
        }

        if (batch.length >= MAX_PER_PASS) {
          hasMore = true;
          break;
        }
        const id = ctrl.nextId++;
        ctrl.pending.set(id, {
          kind: 'text',
          node,
          orig: sourceText,
          expectedCurrent: val,
        });
        batch.push({ id, text: sourceText });
      }

      if (root.querySelectorAll && batch.length < MAX_PER_PASS) {
        const inputs = root.querySelectorAll('input[placeholder], textarea[placeholder]');
        for (const el of inputs) {
          if (visitedNodes.has(el)) continue;
          visitedNodes.add(el);

          const ph = el.getAttribute('placeholder') || '';
          if (!quickShouldTranslate(ph) || !isVisibleElement(el)) continue;
          if (KANA_RE.test(ph)) ctrl.detectedJapanese = true;

          const existing = ctrl.attrMap.get(el);
          let sourceText = ph;
          if (existing) {
            if (ph === existing.translated && existing.lang === targetLang) continue;
            if (ph === existing.translated && existing.lang !== targetLang) {
              sourceText = existing.orig;
            }
          }
          if (batch.length >= MAX_PER_PASS) {
            hasMore = true;
            break;
          }
          const id = ctrl.nextId++;
          ctrl.pending.set(id, {
            kind: 'placeholder',
            node: el,
            orig: sourceText,
            expectedCurrent: ph,
          });
          batch.push({ id, text: sourceText });
        }
      }
    }

    if (hasMore) ctrl.dirty = true;
    const pageLang = (document.documentElement && document.documentElement.lang) || '';
    return {
      pageLang,
      hasJapaneseDom: ctrl.detectedJapanese || pageLang.toLowerCase().startsWith('ja'),
      items: batch,
    };
  })()`;
}

export function buildApplyTranslationsScript(
  pairs: Array<[number, string]>,
  targetLang: TranslateTargetLang,
): string {
  return `(() => {
    const SYM = Symbol.for('__muse_tr_ctrl__');
    const ctrl = globalThis[SYM];
    if (!ctrl) return 0;
    const pairs = ${JSON.stringify(pairs)};
    const targetLang = ${JSON.stringify(targetLang)};
    let applied = 0;
    for (const [id, translated] of pairs) {
      const item = ctrl.pending.get(id);
      ctrl.pending.delete(id);
      if (!item || !item.node || !item.node.isConnected) continue;
      if (item.kind === 'text') {
        if (item.node.nodeValue !== item.expectedCurrent) continue;
        if (translated !== item.node.nodeValue) {
          item.node.nodeValue = translated;
        }
        const rec = {
          kind: 'text',
          node: item.node,
          orig: item.orig,
          translated,
          lang: targetLang,
        };
        ctrl.textMap.set(item.node, rec);
        ctrl.trackedRecords.add(rec);
        applied += 1;
      } else if (item.kind === 'placeholder') {
        if (item.node.getAttribute('placeholder') !== item.expectedCurrent) continue;
        if (translated !== item.expectedCurrent) {
          item.node.setAttribute('placeholder', translated);
        }
        const rec = {
          kind: 'placeholder',
          node: item.node,
          orig: item.orig,
          translated,
          lang: targetLang,
        };
        ctrl.attrMap.set(item.node, rec);
        ctrl.trackedRecords.add(rec);
        applied += 1;
      }
    }
    return applied;
  })()`;
}

export function buildCheckTranslateDirtyScript(): string {
  return `(() => {
    const ctrl = globalThis[Symbol.for('__muse_tr_ctrl__')];
    return Boolean(ctrl && ctrl.dirty);
  })()`;
}

export function buildRestoreOriginalTextScript(): string {
  return `(() => {
    const SYM = Symbol.for('__muse_tr_ctrl__');
    const ctrl = globalThis[SYM];
    if (!ctrl) return 0;
    for (const obs of ctrl.observers) {
      try { obs.disconnect(); } catch {}
    }
    ctrl.observers.clear();
    ctrl.pending.clear();
    let restored = 0;
    for (const rec of ctrl.trackedRecords) {
      if (!rec.node || !rec.node.isConnected) continue;
      if (rec.kind === 'text') {
        if (rec.node.nodeValue === rec.translated) {
          rec.node.nodeValue = rec.orig;
          restored += 1;
        }
      } else if (rec.kind === 'placeholder') {
        if (rec.node.getAttribute('placeholder') === rec.translated) {
          rec.node.setAttribute('placeholder', rec.orig);
          restored += 1;
        }
      }
    }
    ctrl.trackedRecords.clear();
    delete globalThis[SYM];
    return restored;
  })()`;
}
