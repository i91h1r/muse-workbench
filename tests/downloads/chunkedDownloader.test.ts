import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  downloadWithRangeChunks,
  probeRangeSupport,
} from '../../src/main/downloads/chunkedDownloader';

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-chunked-dl-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('chunkedDownloader', () => {
  it('probes HTTP Range support and downloads a multi-megabyte payload in parallel chunks with exact byte fidelity', async () => {
    const payload = randomBytes(1024 * 1024 + 137); // ~1MB + odd tail bytes
    const expectedSha = createHash('sha256').update(payload).digest('hex');
    let rangeRequestCount = 0;
    let seenCookie = '';

    const server = http.createServer((req, res) => {
      seenCookie = String(req.headers.cookie || '');
      const rangeHeader = req.headers.range;
      if (rangeHeader) {
        const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader);
        if (!match) {
          res.writeHead(416);
          res.end();
          return;
        }
        rangeRequestCount += 1;
        const start = Number(match[1]);
        const end = match[2] ? Math.min(payload.length - 1, Number(match[2])) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(slice.length),
        });
        res.end(slice);
        return;
      }

      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.length),
      });
      res.end(req.method === 'HEAD' ? undefined : payload);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;
    const url = `http://127.0.0.1:${port}/video.mp4`;

    try {
      const probe = await probeRangeSupport(url, {
        headers: { Cookie: 'sid=abc123', 'User-Agent': 'Chrome/134' },
      });
      expect(probe.supported).toBe(true);
      expect(probe.totalBytes).toBe(payload.length);
      expect(probe.mimeType).toContain('video/mp4');

      const outDir = makeTempDir();
      const destPath = path.join(outDir, 'video.mp4.part');
      const progressCalls: number[] = [];

      await downloadWithRangeChunks({
        url,
        destPath,
        totalBytes: probe.totalBytes,
        concurrency: 8,
        headers: { Cookie: 'sid=abc123', 'User-Agent': 'Chrome/134' },
        onProgress: (received) => progressCalls.push(received),
      });

      const actualBuf = fs.readFileSync(destPath);
      const actualSha = createHash('sha256').update(actualBuf).digest('hex');
      expect(actualBuf.length).toBe(payload.length);
      expect(actualSha).toBe(expectedSha);
      expect(rangeRequestCount).toBeGreaterThanOrEqual(8);
      expect(seenCookie).toBe('sid=abc123');
      expect(progressCalls.length).toBeGreaterThan(0);
      expect(progressCalls[progressCalls.length - 1]).toBe(payload.length);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('reports unsupported cleanly when server does not support HTTP Range', async () => {
    const server = http.createServer((_req, res) => {
      res.writeHead(200, { 'Content-Type': 'image/webp' });
      res.end(Buffer.alloc(4096, 1));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const probe = await probeRangeSupport(`http://127.0.0.1:${port}/img.webp`, {});
      expect(probe.supported).toBe(false);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
