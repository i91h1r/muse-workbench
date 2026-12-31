import fs from 'node:fs';
import { Readable } from 'node:stream';
import { protocol } from 'electron';
import type { AppRepositories } from '../storage/repositories';

export const MEDIA_SCHEME = 'muse-media';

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

function guessContentType(filePath: string, fallback: string): string {
  const lower = filePath.toLowerCase();
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.gif')) return 'image/gif';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.webm')) return 'video/webm';
  if (lower.endsWith('.mov')) return 'video/quicktime';
  if (lower.endsWith('.mp3')) return 'audio/mpeg';
  if (lower.endsWith('.wav')) return 'audio/wav';
  return fallback || 'application/octet-stream';
}

export function registerMediaProtocol(repos: AppRepositories): void {
  protocol.handle(MEDIA_SCHEME, (request) => {
    try {
      const parsed = new URL(request.url);
      const kind = parsed.hostname; // 'asset' | 'thumb'
      const assetId = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''));
      if (!assetId) {
        return new Response('Missing asset id', { status: 400 });
      }

      const asset = repos.getAsset(assetId);
      if (!asset) {
        return new Response('Asset not found', { status: 404 });
      }

      const targetPath = kind === 'thumb' ? asset.thumbnailPath : asset.filePath;
      if (!targetPath || !fs.existsSync(targetPath)) {
        return new Response('File not found on disk', { status: 404 });
      }

      const stat = fs.statSync(targetPath);
      const total = stat.size;
      const contentType = guessContentType(targetPath, asset.mimeType);
      const rangeHeader = request.headers.get('range');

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
