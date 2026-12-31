import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { CapturedMediaItem, MediaType } from '../../shared/types';
import {
  classifyPrecisionTier,
  computeMediaContentKey,
  isStaticSiteChromeUrl,
} from './pageMediaScanner';
import { inferMediaType } from './pathResolver';

export interface ResponseStartedDetailsLike {
  url: string;
  statusCode?: number;
  responseHeaders?: Record<string, string[] | string>;
  referrer?: string;
  resourceType?: string;
}

export interface SessionMediaSniffLike {
  webRequest: {
    onResponseStarted(listener: (details: ResponseStartedDetailsLike) => void): void;
  };
}

export interface ClassifiedCapturedMedia {
  url: string;
  filename: string;
  mimeType: string;
  mediaType: MediaType;
  sizeBytes: number;
  referer: string;
}

const MIN_IMAGE_BYTES = 20 * 1024; // 过滤 20KB 以下的小图标/头像/emoji
const MIN_OCTET_STREAM_BYTES = 256 * 1024; // 无后缀二进制流至少 256KB 才抓
const MAX_CAPTURED_PER_ACCOUNT = 100;

const MEDIA_EXTENSIONS = new Set([
  '.mp4',
  '.webm',
  '.mov',
  '.m4v',
  '.mkv',
  '.avi',
  '.png',
  '.jpg',
  '.jpeg',
  '.webp',
  '.gif',
  '.avif',
  '.bmp',
  '.mp3',
  '.wav',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
  '.zip',
  '.pdf',
]);

const IGNORED_IMAGE_MIMES = new Set([
  'image/svg+xml',
  'image/x-icon',
  'image/vnd.microsoft.icon',
]);

const IGNORED_VIDEO_MIMES = new Set(['video/mp2t']);

function getHeaderValue(
  headers: Record<string, string[] | string> | undefined,
  targetName: string,
): string {
  if (!headers) return '';
  const lower = targetName.toLowerCase();
  for (const [key, val] of Object.entries(headers)) {
    if (key.toLowerCase() === lower) {
      if (Array.isArray(val)) return val[0] ?? '';
      return val ?? '';
    }
  }
  return '';
}

function parseContentDispositionFilename(header: string): {
  isAttachment: boolean;
  filename: string | null;
} {
  if (!header) return { isAttachment: false, filename: null };
  const isAttachment = /\battachment\b/i.test(header);

  const utf8Match = header.match(/filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/i);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ''));
      if (decoded) return { isAttachment, filename: path.basename(decoded) };
    } catch {
      // fall through
    }
  }

  const plainMatch = header.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\s]+)/i);
  const raw = (plainMatch?.[1] || plainMatch?.[2] || '').trim();
  if (raw) {
    try {
      return { isAttachment, filename: path.basename(decodeURIComponent(raw)) };
    } catch {
      return { isAttachment, filename: path.basename(raw) };
    }
  }

  return { isAttachment, filename: null };
}

function parseSizeBytes(headers: Record<string, string[] | string> | undefined): number {
  const contentRange = getHeaderValue(headers, 'content-range');
  if (contentRange) {
    const m = contentRange.match(/bytes\s+\d+-\d+\/(\d+)/i);
    if (m?.[1]) {
      const total = Number(m[1]);
      if (Number.isFinite(total) && total > 0) return total;
    }
  }
  const contentLength = getHeaderValue(headers, 'content-length');
  if (contentLength) {
    const parsed = Number(contentLength.trim());
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

function inferFilenameFromUrl(rawUrl: string, mimeType: string): string {
  try {
    const parsed = new URL(rawUrl);
    const base = path.basename(parsed.pathname);
    if (base && base !== '/' && base !== '.') {
      try {
        return decodeURIComponent(base);
      } catch {
        return base;
      }
    }
  } catch {
    // ignore
  }
  if (mimeType.startsWith('video/')) return 'muse-video.mp4';
  if (mimeType.startsWith('image/')) return 'muse-image.webp';
  if (mimeType.startsWith('audio/')) return 'muse-audio.mp3';
  return 'muse-resource';
}

function isLikelyFaviconOrIconUrl(rawUrl: string): boolean {
  try {
    const p = new URL(rawUrl).pathname.toLowerCase();
    return (
      p.endsWith('/favicon.ico') ||
      p.endsWith('/favicon.png') ||
      p.includes('apple-touch-icon') ||
      p.includes('favicon-')
    );
  } catch {
    return false;
  }
}

export function classifyCapturedResponse(
  details: ResponseStartedDetailsLike,
): ClassifiedCapturedMedia | null {
  const rawUrl = details.url || '';
  if (!rawUrl.startsWith('https://') && !rawUrl.startsWith('http://')) {
    return null;
  }

  if (
    details.statusCode !== undefined &&
    details.statusCode !== 200 &&
    details.statusCode !== 206 &&
    details.statusCode !== 304
  ) {
    return null;
  }

  const rawContentType = getHeaderValue(details.responseHeaders, 'content-type');
  const mimeType = rawContentType.split(';')[0]?.trim().toLowerCase() || '';
  const contentDisposition = getHeaderValue(details.responseHeaders, 'content-disposition');
  const { isAttachment, filename: cdFilename } = parseContentDispositionFilename(contentDisposition);
  const sizeBytes = parseSizeBytes(details.responseHeaders);

  if (IGNORED_IMAGE_MIMES.has(mimeType) || IGNORED_VIDEO_MIMES.has(mimeType)) {
    return null;
  }
  if (!isAttachment && (isLikelyFaviconOrIconUrl(rawUrl) || isStaticSiteChromeUrl(rawUrl))) {
    return null;
  }

  const filename = cdFilename || inferFilenameFromUrl(rawUrl, mimeType);
  const ext = path.extname(filename).toLowerCase();

  let shouldCapture = false;
  if (isAttachment) {
    shouldCapture = true;
  } else if (mimeType.startsWith('video/')) {
    shouldCapture = true;
  } else if (mimeType.startsWith('audio/')) {
    shouldCapture = true;
  } else if (mimeType.startsWith('image/')) {
    shouldCapture = sizeBytes === 0 || sizeBytes >= MIN_IMAGE_BYTES;
  } else if (
    mimeType === 'application/octet-stream' ||
    mimeType === 'binary/octet-stream' ||
    mimeType === ''
  ) {
    shouldCapture = MEDIA_EXTENSIONS.has(ext) || sizeBytes >= MIN_OCTET_STREAM_BYTES;
  }

  if (!shouldCapture) return null;

  const mediaType = inferMediaType(mimeType || 'application/octet-stream', filename);
  return {
    url: rawUrl,
    filename,
    mimeType: mimeType || 'application/octet-stream',
    mediaType,
    sizeBytes,
    referer: details.referrer || '',
  };
}

export class AccountMediaSniffer {
  private boundAccounts = new Set<string>();
  private capturedByAccount = new Map<string, CapturedMediaItem[]>();

  constructor(
    private readonly onChanged?: (accountId: string, items: CapturedMediaItem[]) => void,
  ) {}

  attachToSession(accountId: string, session: SessionMediaSniffLike): void {
    if (this.boundAccounts.has(accountId)) return;
    this.boundAccounts.add(accountId);

    session.webRequest.onResponseStarted((details) => {
      const classified = classifyCapturedResponse(details);
      if (!classified) return;
      this.recordCaptured(accountId, classified);
    });
  }

  listCaptured(accountId: string): CapturedMediaItem[] {
    return [...(this.capturedByAccount.get(accountId) ?? [])];
  }

  clear(accountId: string): void {
    const existing = this.capturedByAccount.get(accountId);
    if (!existing || existing.length === 0) return;
    this.capturedByAccount.set(accountId, []);
    this.onChanged?.(accountId, []);
  }

  releaseSession(accountId: string): void {
    this.boundAccounts.delete(accountId);
    this.capturedByAccount.delete(accountId);
  }

  mergeScannedItems(accountId: string, scanned: CapturedMediaItem[]): CapturedMediaItem[] {
    const existingList = [...(this.capturedByAccount.get(accountId) ?? [])];
    const byUrl = new Map<string, CapturedMediaItem>();
    const byContentKey = new Map<string, CapturedMediaItem>();
    for (const item of existingList) {
      byUrl.set(item.url, item);
      byContentKey.set(computeMediaContentKey(item), item);
    }

    const mergedTop: CapturedMediaItem[] = [];
    const seenKeys = new Set<string>();

    for (const next of scanned) {
      const contentKey = computeMediaContentKey(next);
      if (seenKeys.has(contentKey) || seenKeys.has(next.url)) continue;

      const prev = byUrl.get(next.url) ?? byContentKey.get(contentKey);
      if (prev) {
        byUrl.delete(prev.url);
        byContentKey.delete(computeMediaContentKey(prev));
        const merged: CapturedMediaItem = {
          ...prev,
          // 优先采用最新扫描到的有效 blob: URL（旧 UUID 可能已被页面 revoke）
          url: next.url,
          filename:
            prev.filename.startsWith('muse-') && !next.filename.startsWith('muse-')
              ? next.filename
              : prev.filename,
          sizeBytes: Math.max(prev.sizeBytes, next.sizeBytes),
          mimeType:
            prev.mimeType === 'application/octet-stream' && next.mimeType
              ? next.mimeType
              : prev.mimeType,
          mediaType: prev.mediaType === 'other' ? next.mediaType : prev.mediaType,
          sourceKind: next.sourceKind ?? prev.sourceKind,
          precisionTier: next.precisionTier ?? prev.precisionTier ?? 'primary',
          previewDataUrl: next.previewDataUrl ?? prev.previewDataUrl ?? null,
          width: next.width ?? prev.width,
          height: next.height ?? prev.height,
          durationSec: next.durationSec ?? prev.durationSec,
          referer: prev.referer || next.referer,
        };
        mergedTop.push(merged);
      } else {
        mergedTop.push(next);
      }
      seenKeys.add(contentKey);
      seenKeys.add(next.url);
    }

    const remaining: CapturedMediaItem[] = [];
    for (const leftover of byUrl.values()) {
      const key = computeMediaContentKey(leftover);
      if (seenKeys.has(key) || seenKeys.has(leftover.url)) continue;
      seenKeys.add(key);
      seenKeys.add(leftover.url);
      remaining.push(leftover);
    }

    const combined = [...mergedTop, ...remaining];
    if (combined.length > MAX_CAPTURED_PER_ACCOUNT) {
      combined.length = MAX_CAPTURED_PER_ACCOUNT;
    }
    this.capturedByAccount.set(accountId, combined);
    this.onChanged?.(accountId, [...combined]);
    return [...combined];
  }

  private recordCaptured(accountId: string, item: ClassifiedCapturedMedia): void {
    const list = this.capturedByAccount.get(accountId) ?? [];
    const existingIdx = list.findIndex((entry) => entry.url === item.url);

    if (existingIdx !== -1) {
      const existing = list[existingIdx]!;
      const nextSize = Math.max(existing.sizeBytes, item.sizeBytes);
      const nextFilename =
        existing.filename.startsWith('muse-') && !item.filename.startsWith('muse-')
          ? item.filename
          : existing.filename;
      const nextReferer = existing.referer || item.referer;
      const changed =
        nextSize !== existing.sizeBytes ||
        nextFilename !== existing.filename ||
        nextReferer !== existing.referer;

      if (!changed) return;

      list[existingIdx] = {
        ...existing,
        sizeBytes: nextSize,
        filename: nextFilename,
        referer: nextReferer,
        capturedAt: new Date().toISOString(),
      };
      this.capturedByAccount.set(accountId, list);
      this.onChanged?.(accountId, [...list]);
      return;
    }

    const nextEntry: CapturedMediaItem = {
      id: randomUUID(),
      accountId,
      url: item.url,
      filename: item.filename,
      mimeType: item.mimeType,
      mediaType: item.mediaType,
      sizeBytes: item.sizeBytes,
      referer: item.referer,
      capturedAt: new Date().toISOString(),
      sourceKind: 'network',
      precisionTier: classifyPrecisionTier({
        mediaType: item.mediaType,
        sizeBytes: item.sizeBytes,
        sourceKind: 'network',
      }),
    };

    const nextList = [nextEntry, ...list];
    if (nextList.length > MAX_CAPTURED_PER_ACCOUNT) {
      nextList.length = MAX_CAPTURED_PER_ACCOUNT;
    }
    this.capturedByAccount.set(accountId, nextList);
    this.onChanged?.(accountId, [...nextList]);
  }
}
