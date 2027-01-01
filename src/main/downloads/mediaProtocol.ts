import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import type { AppRepositories } from '../storage/repositories';

export const MEDIA_SCHEME = 'muse-media';

export const PREVIEWABLE_PROJECT_MEDIA_EXTS = new Set([
  '.jpg',
  '.jpeg',
  '.png',
  '.webp',
  '.gif',
  '.avif',
  '.mp4',
  '.webm',
  '.mov',
  '.mkv',
  '.wav',
  '.mp3',
  '.m4a',
  '.ogg',
  '.flac',
  '.aac',
]);

export function registerMediaProtocolScheme(): void {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: MEDIA_SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true,
      },
    },
  ]);
}

export function guessContentType(filePath: string, fallback = ''): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.avif')) return 'image/avif';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mkv')) return 'video/x-matroska';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  if (lower.endsWith('.m4a')) return 'audio/mp4';
  if (lower.endsWith('.ogg')) return 'audio/ogg';
  if (lower.endsWith('.flac')) return 'audio/flac';
  if (lower.endsWith('.aac')) return 'audio/aac';
  return fallback || 'application/octet-stream';
}

export type ProjectMediaResolution =
  | { ok: true; filePath: string }
  | { ok: false; status: number; error: string };

export function resolveProjectMediaPath(
  rawPath: string | null | undefined,
  allowedRoots: readonly string[],
): ProjectMediaResolution {
  if (!rawPath || typeof rawPath !== 'string' || rawPath.includes('\0') || !path.isAbsolute(rawPath)) {
    return { ok: false, status: 400, error: 'Invalid project media path' };
  }

  const rawExt = path.extname(rawPath).toLowerCase();
  if (!PREVIEWABLE_PROJECT_MEDIA_EXTS.has(rawExt)) {
    return { ok: false, status: 403, error: 'Unsupported media type' };
  }

  if (!fs.existsSync(rawPath)) {
    return { ok: false, status: 404, error: 'File not found on disk' };
  }

  let realTarget: string;
  try {
    realTarget = fs.realpathSync(rawPath);
    if (!fs.statSync(realTarget).isFile()) {
      return { ok: false, status: 404, error: 'File not found on disk' };
    }
  } catch {
    return { ok: false, status: 404, error: 'File not found on disk' };
  }

  const realExt = path.extname(realTarget).toLowerCase();
  if (!PREVIEWABLE_PROJECT_MEDIA_EXTS.has(realExt)) {
    return { ok: false, status: 403, error: 'Unsupported media type' };
  }

  const insideConnectedProject = allowedRoots.some((root) => {
    if (!root || !path.isAbsolute(root)) return false;
    try {
      const realRoot = fs.realpathSync(root);
      const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
      return realTarget.startsWith(prefix);
    } catch {
      return false;
    }
  });

  if (!insideConnectedProject) {
    return { ok: false, status: 403, error: 'Path outside connected projects' };
  }

  return { ok: true, filePath: realTarget };
}

export function registerMediaProtocol(
  repos: AppRepositories,
  getAllowedProjectRoots?: () => readonly string[],
): void {
  protocol.handle(MEDIA_SCHEME, (request) => {
    try {
      const parsed = new URL(request.url);
      const kind = parsed.hostname; // 'asset' | 'thumb' | 'project'
      let targetPath: string | null | undefined;
      let fallbackMime = '';

      if (kind === 'project') {
        const rawPath = parsed.searchParams.get('path');
        const resolved = resolveProjectMediaPath(
          rawPath,
          getAllowedProjectRoots ? getAllowedProjectRoots() : [],
        );
        if (!resolved.ok) {
          return new Response(resolved.error, { status: resolved.status });
        }
        targetPath = resolved.filePath;
      } else if (kind === 'asset' || kind === 'thumb') {
        const assetId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
        if (!assetId) {
          return new Response('Missing asset id', { status: 400 });
        }

        const asset = repos.getAsset(assetId);
        if (!asset) {
          return new Response('Asset not found', { status: 404 });
        }

        targetPath = kind === 'thumb' ? asset.thumbnailPath : asset.filePath;
        fallbackMime = asset.mimeType;
        if (!targetPath || !fs.existsSync(targetPath)) {
          return new Response('File not found on disk', { status: 404 });
        }
      } else {
        return new Response('Unsupported media host', { status: 400 });
      }

      const stat = fs.statSync(targetPath);
      const total = stat.size;
      const contentType = guessContentType(targetPath, fallbackMime);
      const rangeHeader = request.headers.get('range');

      if (request.method === 'HEAD') {
        return new Response(null, {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Length': String(total),
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          },
        });
      }

      if (rangeHeader) {
        const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
        if (match && (match[1] !== '' || match[2] !== '')) {
          let start: number;
          let end: number;
          if (match[1] === '') {
            // RFC 9110 suffix range: bytes=-500 -> last 500 bytes
            const suffixLen = Number(match[2]);
            if (!Number.isFinite(suffixLen) || suffixLen <= 0 || total === 0) {
              return new Response(null, {
                status: 416,
                headers: { 'Content-Range': `bytes */${total}` },
              });
            }
            start = Math.max(0, total - suffixLen);
            end = total - 1;
          } else {
            start = Number(match[1]);
            end = match[2] ? Math.min(total - 1, Number(match[2])) : total - 1;
          }
          if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
            return new Response(null, {
              status: 416,
              headers: { 'Content-Range': `bytes */${total}` },
            });
          }
          const chunkSize = end - start + 1;
          const nodeStream = fs.createReadStream(targetPath, { start, end });
          const webStream = Readable.toWeb(nodeStream) as ReadableStream;
          return new Response(webStream, {
            status: 206,
            headers: {
              'Content-Type': contentType,
              'Content-Length': String(chunkSize),
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Cache-Control': 'no-store',
            },
          });
        }
      }

      if (total === 0) {
        return new Response(new Uint8Array(0), {
          status: 200,
          headers: {
            'Content-Type': contentType,
            'Content-Length': '0',
            'Accept-Ranges': 'bytes',
            'Cache-Control': 'no-store',
          },
        });
      }

      const nodeStream = fs.createReadStream(targetPath);
      const webStream = Readable.toWeb(nodeStream) as ReadableStream;
      return new Response(webStream, {
        status: 200,
        headers: {
          'Content-Type': contentType,
          'Content-Length': String(total),
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        },
      });
    } catch {
      return new Response('Internal media read error', { status: 500 });
    }
  });
}
