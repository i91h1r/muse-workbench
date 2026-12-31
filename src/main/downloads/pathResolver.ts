import fs from 'node:fs';
import path from 'node:path';
import type { ArchiveLayoutRule, MediaType } from '../../shared/types';

const MIME_TO_EXT: Record<string, string> = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/webp': '.webp',
  'image/gif': '.gif',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/wav': '.wav',
  'audio/ogg': '.ogg',
};

const VIDEO_EXTS = new Set(['.mp4', '.webm', '.mov', '.mkv', '.m4v', '.avi']);
const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.avif', '.bmp']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.wav', '.ogg', '.flac', '.aac']);

export function sanitizePathSegment(input: string, fallback = 'account'): string {
  const cleaned = input
    .replace(/\.\./g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_')
    .trim();

  if (!cleaned) return fallback;
  return cleaned.slice(0, 80);
}

export function sanitizeFilenamePreservingExt(
  rawFilename: string,
  fallback = 'muse-asset',
  maxStemLen = 72,
): { safeName: string; stem: string; ext: string } {
  const base = path.basename(rawFilename || '').trim();
  const rawExt = path.extname(base);
  const extCandidate = rawExt && /^\.[a-zA-Z0-9]{1,10}$/.test(rawExt) ? rawExt.toLowerCase() : '';
  const rawStem = extCandidate ? base.slice(0, -rawExt.length) : base;
  const stem = sanitizePathSegment(rawStem, fallback).slice(0, maxStemLen).replace(/[._\s]+$/, '') || fallback;
  return {
    safeName: `${stem}${extCandidate}`,
    stem,
    ext: extCandidate,
  };
}

export function inferExtensionFromMime(mimeType: string): string {
  const normalized = (mimeType || '').split(';')[0].trim().toLowerCase();
  return MIME_TO_EXT[normalized] ?? '';
}

export function inferMediaType(mimeType: string, filename: string): MediaType {
  const normalized = (mimeType || '').split(';')[0].trim().toLowerCase();
  if (normalized.startsWith('video/')) return 'video';
  if (normalized.startsWith('image/')) return 'image';
  if (normalized.startsWith('audio/')) return 'audio';

  const ext = path.extname(filename).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  return 'other';
}

function formatLocalDateFolder(date: Date): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, '0');
  const d = String(date.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

export interface ResolvedArchivePath {
  finalPath: string;
  tempPath: string;
  finalFilename: string;
  relativeDir: string;
}

export class ArchivePathResolver {
  private reservedPaths = new Set<string>();

  resolveUniquePath(params: {
    archiveRoot: string;
    layout: ArchiveLayoutRule;
    accountName: string;
    rawFilename: string;
    mimeType: string;
    now?: Date;
  }): ResolvedArchivePath {
    const resolvedRoot = path.resolve(params.archiveRoot);
    const now = params.now ?? new Date();
    const dateFolder = formatLocalDateFolder(now);
    const accountFolder = sanitizePathSegment(params.accountName, 'account');

    let relativeDir = '';
    if (params.layout === 'date_account') {
      relativeDir = path.join(dateFolder, accountFolder);
    } else if (params.layout === 'account_date') {
      relativeDir = path.join(accountFolder, dateFolder);
    }

    const targetDir = relativeDir ? path.resolve(resolvedRoot, relativeDir) : resolvedRoot;
    if (targetDir !== resolvedRoot && !targetDir.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Archive directory escaped configured archiveRoot');
    }

    let { safeName, stem, ext } = sanitizeFilenamePreservingExt(params.rawFilename || '', 'muse-asset');

    if (!ext) {
      const inferredExt = inferExtensionFromMime(params.mimeType);
      if (inferredExt) {
        ext = inferredExt;
        if (stem.toLowerCase() === 'blob') {
          stem = `muse-${now.getTime()}`;
        }
        safeName = `${stem}${ext}`;
      }
    }

    let counter = 1;
    let candidateName = safeName;
    let candidatePath = path.resolve(targetDir, candidateName);

    while (fs.existsSync(candidatePath) || this.reservedPaths.has(candidatePath)) {
      counter += 1;
      candidateName = `${stem} (${counter})${ext}`;
      candidatePath = path.resolve(targetDir, candidateName);
    }

    if (!candidatePath.startsWith(resolvedRoot + path.sep)) {
      throw new Error('Archive file path escaped configured archiveRoot');
    }

    this.reservedPaths.add(candidatePath);
    const tempPath = `${candidatePath}.${Date.now()}.downloading`;

    return {
      finalPath: candidatePath,
      tempPath,
      finalFilename: candidateName,
      relativeDir,
    };
  }

  releaseReservation(finalPath: string): void {
    this.reservedPaths.delete(path.resolve(finalPath));
  }
}
