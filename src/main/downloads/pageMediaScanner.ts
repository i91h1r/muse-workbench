import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CapturedMediaItem, MediaType } from '../../shared/types';
import { inferMediaType } from './pathResolver';

export interface RawScannedMediaEntry {
  url: string;
  sourceKind: 'blob' | 'dom';
  tag: 'img' | 'video' | 'audio' | 'link' | 'perf';
  mimeType?: string;
  sizeBytes?: number;
  label?: string;
  width?: number;
  height?: number;
  durationSec?: number;
  isDecorative?: boolean;
  referer?: string;
  previewDataUrl?: string | null;
}

const MIN_BLOB_IMAGE_BYTES = 15 * 1024; // 过滤 15KB 以下的小表情/图标 Blob
const MIN_IMAGE_DIMENSION = 140;
const PRIMARY_VIDEO_MIN_BYTES = 500 * 1024; // >= 500KB 或 >= 720p 视为成品视频
const PRIMARY_VIDEO_MIN_DIM = 720;
const PRIMARY_IMAGE_MIN_BYTES = 150 * 1024; // >= 150KB 或 >= 960px 视为成品大图
const PRIMARY_IMAGE_MIN_DIM = 960;

const STATIC_SITE_CHROME_PATTERNS = [
  /\/_next\/static\//i,
  /\/images\/landing\//i,
  /\/images\/avatars\//i,
  /\/images\/activity-icons\//i,
  /\/images\/hatch\//i,
  /\/videos\/avatars\/hatch_/i,
  /\/favicon\.(ico|png|svg)$/i,
  /apple-touch-icon/i,
  /googletagmanager\.com/i,
  /doubleclick\.net/i,
  /adservice\.google\.com/i,
  /analytics\.tiktok\.com/i,
  /connect\.facebook\.net/i,
];

const MIME_TO_EXT: Record<string, string> = {
  'image/webp': '.webp',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/avif': '.avif',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'audio/mpeg': '.mp3',
  'audio/wav': '.wav',
  'audio/mp4': '.m4a',
  'audio/ogg': '.ogg',
  'application/pdf': '.pdf',
};

export function isStaticSiteChromeUrl(rawUrl: string): boolean {
  if (!rawUrl) return true;
  return STATIC_SITE_CHROME_PATTERNS.some((re) => re.test(rawUrl));
}

/**
 * 计算媒体内容去重签名：避免页面重渲染重新创建 blob: UUID 时出现一模一样的重复条目。
 */
export function computeMediaContentKey(item: {
  url: string;
  mediaType: MediaType;
  sizeBytes: number;
  width?: number;
  height?: number;
  previewDataUrl?: string | null;
}): string {
  const thumbTail =
    item.previewDataUrl && item.previewDataUrl.length > 32
      ? item.previewDataUrl.slice(-48)
      : '';
  if (item.sizeBytes > 0 && item.width && item.height) {
    return `${item.mediaType}|${item.sizeBytes}|${item.width}x${item.height}|${thumbTail}`;
  }
  if (item.sizeBytes > 0 && thumbTail) {
    return `${item.mediaType}|${item.sizeBytes}|${thumbTail}`;
  }
  return item.url;
}

/**
 * 区分「精选成品 (primary)」与「小图 / 视频预览帧 (secondary)」：
 * 默认只展示成品大图与高清视频，把 498x885 的小预览图折叠到可选开关里。
 */
export function classifyPrecisionTier(item: {
  mediaType: MediaType;
  sizeBytes: number;
  width?: number;
  height?: number;
  sourceKind?: 'network' | 'blob' | 'dom';
  isAttachment?: boolean;
}): 'primary' | 'secondary' {
  if (item.isAttachment || item.mediaType === 'audio' || item.mediaType === 'other') {
    return 'primary';
  }
  const maxDim = Math.max(item.width ?? 0, item.height ?? 0);
  if (item.mediaType === 'video') {
    if (
      item.sizeBytes >= PRIMARY_VIDEO_MIN_BYTES ||
      maxDim >= PRIMARY_VIDEO_MIN_DIM ||
      (item.sourceKind === 'network' && item.sizeBytes === 0)
    ) {
      return 'primary';
    }
    return 'secondary';
  }
  // image
  if (
    item.sizeBytes >= PRIMARY_IMAGE_MIN_BYTES ||
    maxDim >= PRIMARY_IMAGE_MIN_DIM ||
    (item.sourceKind === 'network' && item.sizeBytes === 0)
  ) {
    return 'primary';
  }
  return 'secondary';
}

export function detectMediaFromMagicBytes(
  buf: Buffer,
): { mimeType: string; ext: string } | null {
  if (!buf || buf.length < 3) return null;

  // RIFF....WEBP / RIFF....WAVE
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46
  ) {
    if (buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) {
      return { mimeType: 'image/webp', ext: '.webp' };
    }
    if (buf[8] === 0x57 && buf[9] === 0x41 && buf[10] === 0x56 && buf[11] === 0x45) {
      return { mimeType: 'audio/wav', ext: '.wav' };
    }
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mimeType: 'image/png', ext: '.png' };
  }

  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mimeType: 'image/jpeg', ext: '.jpg' };
  }

  // GIF87a / GIF89a
  if (
    buf.length >= 6 &&
    buf[0] === 0x47 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x38 &&
    (buf[4] === 0x37 || buf[4] === 0x39) &&
    buf[5] === 0x61
  ) {
    return { mimeType: 'image/gif', ext: '.gif' };
  }

  // M4A / M4B (ISO BMFF audio): ....ftypM4A  / ....ftypM4B
  if (
    buf.length >= 12 &&
    buf[4] === 0x66 &&
    buf[5] === 0x74 &&
    buf[6] === 0x79 &&
    buf[7] === 0x70 &&
    buf[8] === 0x4d &&
    buf[9] === 0x34 &&
    (buf[10] === 0x41 || buf[10] === 0x42) &&
    buf[11] === 0x20
  ) {
    return { mimeType: 'audio/mp4', ext: '.m4a' };
  }

  // MP4 / QuickTime: ....ftyp
  if (buf.length >= 8 && buf[4] === 0x66 && buf[5] === 0x74 && buf[6] === 0x79 && buf[7] === 0x70) {
    return { mimeType: 'video/mp4', ext: '.mp4' };
  }

  // WebM / Matroska: 1A 45 DF A3
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { mimeType: 'video/webm', ext: '.webm' };
  }

  // OGG: OggS
  if (buf.length >= 4 && buf[0] === 0x4f && buf[1] === 0x67 && buf[2] === 0x67 && buf[3] === 0x53) {
    return { mimeType: 'audio/ogg', ext: '.ogg' };
  }

  // FLAC: fLaC
  if (buf.length >= 4 && buf[0] === 0x66 && buf[1] === 0x4c && buf[2] === 0x61 && buf[3] === 0x43) {
    return { mimeType: 'audio/flac', ext: '.flac' };
  }

  // MP3: ID3 tag or MPEG audio frame sync (must run after JPEG FF D8 FF check)
  if (
    (buf[0] === 0x49 && buf[1] === 0x44 && buf[2] === 0x33) ||
    (buf[0] === 0xff && (buf[1] & 0xe0) === 0xe0 && (buf[1] & 0x06) !== 0)
  ) {
    return { mimeType: 'audio/mpeg', ext: '.mp3' };
  }

  // PDF: %PDF-
  if (buf.length >= 4 && buf[0] === 0x25 && buf[1] === 0x50 && buf[2] === 0x44 && buf[3] === 0x46) {
    return { mimeType: 'application/pdf', ext: '.pdf' };
  }

  return null;
}

function sanitizeLabelBase(raw: string): string {
  return raw
    .replace(/[/\\:*?"<>|\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 64);
}

function deriveFilenameForScanned(
  entry: RawScannedMediaEntry,
  mimeType: string,
  mediaType: MediaType,
  index: number,
): string {
  const defaultExt =
    MIME_TO_EXT[mimeType] ||
    (mediaType === 'video'
      ? '.mp4'
      : mediaType === 'image'
        ? '.webp'
        : mediaType === 'audio'
          ? '.mp3'
          : '');

  const cleanLabel = entry.label ? sanitizeLabelBase(entry.label) : '';
  if (cleanLabel) {
    const existingExt = path.extname(cleanLabel).toLowerCase();
    if (existingExt && existingExt.length <= 6) {
      return cleanLabel;
    }
    return `${cleanLabel}${defaultExt}`;
  }

  if (entry.url.startsWith('http://') || entry.url.startsWith('https://')) {
    try {
      const base = path.basename(new URL(entry.url).pathname);
      if (base && base !== '/' && base !== '.') {
        const decoded = decodeURIComponent(base);
        const ext = path.extname(decoded);
        if (ext && ext.length <= 6) return decoded;
        const shortBase = decoded.slice(0, 36);
        return `${shortBase}${defaultExt}`;
      }
    } catch {
      // fall through
    }
  }

  const prefix =
    mediaType === 'video'
      ? 'muse-video'
      : mediaType === 'image'
        ? 'muse-image'
        : mediaType === 'audio'
          ? 'muse-audio'
          : 'muse-file';
  return `${prefix}-${index + 1}${defaultExt}`;
}

export function normalizeScannedPageMedia(
  accountId: string,
  entries: RawScannedMediaEntry[],
): CapturedMediaItem[] {
  const seenUrls = new Set<string>();
  const seenContentKeys = new Set<string>();
  const out: CapturedMediaItem[] = [];

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    if (!entry || typeof entry.url !== 'string') continue;
    if (entry.isDecorative) continue;

    const url = entry.url.trim();
    if (
      !url.startsWith('blob:') &&
      !url.startsWith('https://') &&
      !url.startsWith('http://') &&
      !url.startsWith('data:image/') &&
      !url.startsWith('data:video/')
    ) {
      continue;
    }
    if (seenUrls.has(url)) continue;
    if (!url.startsWith('blob:') && !url.startsWith('data:') && isStaticSiteChromeUrl(url)) {
      continue;
    }

    const rawMime = (entry.mimeType || '').split(';')[0]?.trim().toLowerCase() || '';
    if (
      rawMime === 'image/svg+xml' ||
      rawMime === 'image/x-icon' ||
      rawMime === 'image/vnd.microsoft.icon' ||
      rawMime === 'video/mp2t'
    ) {
      continue;
    }

    const sizeBytes =
      typeof entry.sizeBytes === 'number' && Number.isFinite(entry.sizeBytes) && entry.sizeBytes > 0
        ? Math.round(entry.sizeBytes)
        : 0;
    const width =
      typeof entry.width === 'number' && Number.isFinite(entry.width) && entry.width > 0
        ? Math.round(entry.width)
        : undefined;
    const height =
      typeof entry.height === 'number' && Number.isFinite(entry.height) && entry.height > 0
        ? Math.round(entry.height)
        : undefined;
    const durationSec =
      typeof entry.durationSec === 'number' &&
      Number.isFinite(entry.durationSec) &&
      entry.durationSec > 0
        ? Math.round(entry.durationSec * 10) / 10
        : undefined;

    // 过滤过小的装饰图标/表情：若已知宽高且任一边 >= 140px 则保留（避免误杀高压缩率的扁平插画/海报）
    if (entry.tag === 'img') {
      const hasDims = width !== undefined && height !== undefined;
      if (hasDims) {
        if (width < MIN_IMAGE_DIMENSION && height < MIN_IMAGE_DIMENSION) {
          continue;
        }
      } else if (sizeBytes > 0 && sizeBytes < MIN_BLOB_IMAGE_BYTES) {
        continue;
      }
    }

    let mediaType: MediaType;
    if (entry.tag === 'video' || rawMime.startsWith('video/')) {
      mediaType = 'video';
    } else if (entry.tag === 'audio' || rawMime.startsWith('audio/')) {
      mediaType = 'audio';
    } else if (entry.tag === 'img' || rawMime.startsWith('image/')) {
      mediaType = 'image';
    } else {
      mediaType = inferMediaType(rawMime || 'application/octet-stream', entry.label || url);
    }

    const effectiveMime =
      rawMime ||
      (mediaType === 'video'
        ? 'video/mp4'
        : mediaType === 'image'
          ? 'image/webp'
          : mediaType === 'audio'
            ? 'audio/mpeg'
            : 'application/octet-stream');

    const filename = deriveFilenameForScanned(entry, effectiveMime, mediaType, out.length);
    const previewDataUrl =
      typeof entry.previewDataUrl === 'string' && entry.previewDataUrl.startsWith('data:image/')
        ? entry.previewDataUrl
        : null;
    const sourceKind = url.startsWith('blob:') || url.startsWith('data:') ? 'blob' : entry.sourceKind;
    const contentKey = computeMediaContentKey({
      url,
      mediaType,
      sizeBytes,
      width,
      height,
      previewDataUrl,
    });
    if (seenContentKeys.has(contentKey)) continue;

    seenUrls.add(url);
    seenContentKeys.add(contentKey);

    out.push({
      id: randomUUID(),
      accountId,
      url,
      filename,
      mimeType: effectiveMime,
      mediaType,
      sizeBytes,
      referer: entry.referer || '',
      capturedAt: new Date().toISOString(),
      sourceKind,
      precisionTier: classifyPrecisionTier({
        mediaType,
        sizeBytes,
        width,
        height,
        sourceKind,
        isAttachment: entry.tag === 'link',
      }),
      previewDataUrl,
      width,
      height,
      durationSec,
    });
  }

  return out;
}

/**
 * 在页面当前上下文执行，只读扫描所有已加载/已渲染的图片、视频、音频、下载链接及缓存 CDN 资源，
 * 零篡改页面原型链（不影响指纹隔离），可捕获 Muse Noise 加密通道解密后的 blob: 媒体与磁盘缓存媒体。
 */
export function buildPageMediaScanScript(): string {
  return `(async () => {
    const results = [];
    const seen = new Set();
    const pageUrl = location.href;

    const collectRoots = (rootDoc) => {
      const roots = [rootDoc];
      const walk = (node) => {
        if (!node || !node.querySelectorAll) return;
        const all = node.querySelectorAll('*');
        for (let i = 0; i < all.length; i++) {
          const el = all[i];
          if (el.shadowRoot) {
            roots.push(el.shadowRoot);
            walk(el.shadowRoot);
          }
        }
        const iframes = node.querySelectorAll('iframe');
        for (let i = 0; i < iframes.length; i++) {
          try {
            const doc = iframes[i].contentDocument;
            if (doc) {
              roots.push(doc);
              walk(doc);
            }
          } catch {}
        }
      };
      walk(rootDoc);
      return roots;
    };

    const makeThumb = (sourceEl, w, h) => {
      try {
        if (!w || !h) return null;
        const maxSide = 160;
        const scale = Math.min(1, maxSide / Math.max(w, h));
        const cw = Math.max(1, Math.round(w * scale));
        const ch = Math.max(1, Math.round(h * scale));
        const canvas = document.createElement('canvas');
        canvas.width = cw;
        canvas.height = ch;
        const ctx = canvas.getContext('2d');
        if (!ctx) return null;
        ctx.drawImage(sourceEl, 0, 0, cw, ch);
        return canvas.toDataURL('image/jpeg', 0.72);
      } catch {
        return null;
      }
    };

    const inspectBlob = async (url) => {
      try {
        const res = await fetch(url);
        const blob = await res.blob();
        return { sizeBytes: blob.size || 0, mimeType: blob.type || '' };
      } catch {
        return { sizeBytes: 0, mimeType: '' };
      }
    };

    const pickLabel = (el) => {
      const filename = el.getAttribute('download') || el.getAttribute('data-filename');
      if (filename?.trim()) return filename.trim();
      const raw =
        el.getAttribute('alt') ||
        el.getAttribute('aria-label') ||
        el.getAttribute('title') ||
        (el.matches('a[download]') ? el.textContent : '') || '';
      const cleaned = raw.trim();
      if (!cleaned || /^(image|video|audio|media|preview|avatar|icon|play|pause|download|下[载載]|视频|影片|視訊|音[频頻]|[图圖]片|媒[体體]|预览|預覽|头像|頭像|[图圖]示|图标|播放|[暂暫]停|ダウンロード|動画|画像|音声|メディア|プレビュー|アバター|アイコン|再生|一時停止)$/i.test(cleaned)) {
        return '';
      }
      return cleaned;
    };

    const isDecorativeElement = (el, kind, w, h, sizeBytes) => {
      try {
        if (el.getAttribute('aria-hidden') === 'true' || el.getAttribute('role') === 'presentation') {
          return true;
        }
        if (
          el.closest &&
          el.closest(
            '[aria-hidden="true"], nav, header, [class*="avatar" i], [data-testid*="avatar" i]',
          )
        ) {
          return true;
        }
        // Muse 右侧栏 480x480 循环播放的无控制条吉祥物动画视频
        if (
          kind === 'video' &&
          el.muted &&
          !el.controls &&
          (el.disablePictureInPicture || el.loop) &&
          Math.max(w || 0, h || 0) <= 520 &&
          (sizeBytes === 0 || sizeBytes < 500 * 1024)
        ) {
          return true;
        }
        // 圆形小头像图
        if (kind === 'img' && w > 0 && h > 0 && w === h && w <= 256) {
          const cs = window.getComputedStyle ? window.getComputedStyle(el) : null;
          if (cs && cs.borderRadius && (cs.borderRadius.includes('999') || cs.borderRadius === '50%')) {
            return true;
          }
        }
      } catch {}
      return false;
    };

    const roots = collectRoots(document);

    // 1. 扫描 <video> 元素（含 Muse 对话中已加载播放的 blob: 视频，自动排除吉祥物装饰视频）
    for (const root of roots) {
      const videos = root.querySelectorAll('video');
      for (const video of videos) {
        const sources = [];
        if (video.currentSrc) sources.push(video.currentSrc);
        if (video.src && !sources.includes(video.src)) sources.push(video.src);
        video.querySelectorAll('source').forEach((s) => {
          if (s.src && !sources.includes(s.src)) sources.push(s.src);
        });
        for (const src of sources) {
          if (!src || seen.has(src)) continue;
          seen.add(src);
          const isBlob = src.startsWith('blob:') || src.startsWith('data:');
          const blobInfo = isBlob ? await inspectBlob(src) : { sizeBytes: 0, mimeType: '' };
          const w = video.videoWidth || 0;
          const h = video.videoHeight || 0;
          const decorative = isDecorativeElement(video, 'video', w, h, blobInfo.sizeBytes);
          const preview = !decorative && video.readyState >= 2 && w > 0 && h > 0 ? makeThumb(video, w, h) : null;
          results.push({
            url: src,
            sourceKind: isBlob ? 'blob' : 'dom',
            tag: 'video',
            mimeType: blobInfo.mimeType || 'video/mp4',
            sizeBytes: blobInfo.sizeBytes,
            label: pickLabel(video),
            width: w,
            height: h,
            durationSec: Number.isFinite(video.duration) ? video.duration : 0,
            isDecorative: decorative,
            referer: pageUrl,
            previewDataUrl: preview,
          });
        }
      }
    }

    // 2. 扫描 <img> 元素（含 Muse Noise 解密生成的 blob: 大图与磁盘缓存的 scontent 大图）
    for (const root of roots) {
      const imgs = root.querySelectorAll('img');
      for (const img of imgs) {
        const src = img.currentSrc || img.src || '';
        if (!src || seen.has(src)) continue;
        const isBlob = src.startsWith('blob:') || src.startsWith('data:image/');
        const w = img.naturalWidth || 0;
        const h = img.naturalHeight || 0;
        if (!isBlob && w < 140 && h < 140) continue;
        seen.add(src);
        const blobInfo = isBlob ? await inspectBlob(src) : { sizeBytes: 0, mimeType: '' };
        const decorative = isDecorativeElement(img, 'img', w, h, blobInfo.sizeBytes);
        const preview = !decorative && img.complete && w > 0 && h > 0 ? makeThumb(img, w, h) : null;
        results.push({
          url: src,
          sourceKind: isBlob ? 'blob' : 'dom',
          tag: 'img',
          mimeType: blobInfo.mimeType || '',
          sizeBytes: blobInfo.sizeBytes,
          label: pickLabel(img),
          width: w,
          height: h,
          isDecorative: decorative,
          referer: pageUrl,
          previewDataUrl: preview,
        });
      }
    }

    // 3. 扫描 <audio> 元素
    for (const root of roots) {
      const audios = root.querySelectorAll('audio');
      for (const audio of audios) {
        const src = audio.currentSrc || audio.src || audio.querySelector('source')?.src || '';
        if (!src || seen.has(src)) continue;
        seen.add(src);
        const isBlob = src.startsWith('blob:') || src.startsWith('data:');
        const blobInfo = isBlob ? await inspectBlob(src) : { sizeBytes: 0, mimeType: '' };
        results.push({
          url: src,
          sourceKind: isBlob ? 'blob' : 'dom',
          tag: 'audio',
          mimeType: blobInfo.mimeType || 'audio/mpeg',
          sizeBytes: blobInfo.sizeBytes,
          label: pickLabel(audio),
          durationSec: Number.isFinite(audio.duration) ? audio.duration : 0,
          referer: pageUrl,
        });
      }
    }

    // 4. 扫描带 download 属性的链接
    for (const root of roots) {
      const links = root.querySelectorAll('a[download][href]');
      for (const a of links) {
        const href = a.href || '';
        if (!href || seen.has(href)) continue;
        seen.add(href);
        const isBlob = href.startsWith('blob:') || href.startsWith('data:');
        const blobInfo = isBlob ? await inspectBlob(href) : { sizeBytes: 0, mimeType: '' };
        results.push({
          url: href,
          sourceKind: isBlob ? 'blob' : 'dom',
          tag: 'link',
          mimeType: blobInfo.mimeType || '',
          sizeBytes: blobInfo.sizeBytes,
          label: pickLabel(a),
          referer: pageUrl,
        });
      }
    }

    // 5. 补充扫描 PerformanceResourceTiming（补抓从磁盘缓存命中的 scontent / CDN 媒体）
    try {
      const perfEntries = performance.getEntriesByType('resource') || [];
      for (const entry of perfEntries) {
        const url = entry.name || '';
        if (!url || seen.has(url)) continue;
        if (!url.startsWith('https://') && !url.startsWith('http://')) continue;
        const lower = url.toLowerCase();
        const isFbCdn = lower.includes('scontent') && lower.includes('fbcdn.net');
        const isVideoCdn = lower.includes('video') && lower.includes('fbcdn.net');
        const hasMediaExt = /\\.(mp4|webm|mov|m4v|webp|png|jpe?g|gif|avif|mp3|wav|m4a)(\\?|$)/i.test(lower);
        const bodySize = Math.max(entry.decodedBodySize || 0, entry.encodedBodySize || 0);
        if (!isFbCdn && !isVideoCdn && !hasMediaExt) continue;
        if (hasMediaExt && bodySize > 0 && bodySize < 20480 && !/\\.(mp4|webm|mov|m4v)(\\?|$)/i.test(lower)) {
          continue;
        }
        seen.add(url);
        results.push({
          url,
          sourceKind: 'dom',
          tag: isVideoCdn || /\\.(mp4|webm|mov|m4v)(\\?|$)/i.test(lower) ? 'video' : 'img',
          mimeType: '',
          sizeBytes: bodySize,
          referer: pageUrl,
        });
      }
    } catch {}

    return results;
  })()`;
}

export function buildBlobMetaScript(blobUrl: string): string {
  return `(async () => {
    try {
      const res = await fetch(${JSON.stringify(blobUrl)});
      if (!res.ok) return { ok: false, size: 0, mimeType: '', error: 'HTTP ' + res.status };
      const blob = await res.blob();
      return { ok: true, size: blob.size || 0, mimeType: blob.type || '' };
    } catch (err) {
      return { ok: false, size: 0, mimeType: '', error: String(err && err.message ? err.message : err) };
    }
  })()`;
}

export function buildBlobChunkScript(blobUrl: string, start: number, end: number): string {
  return `(async () => {
    const res = await fetch(${JSON.stringify(blobUrl)});
    const blob = await res.blob();
    const buf = await blob.slice(${Math.max(0, Math.floor(start))}, ${Math.max(0, Math.floor(end))}).arrayBuffer();
    return new Uint8Array(buf);
  })()`;
}
