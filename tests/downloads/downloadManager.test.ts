import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  UnifiedDownloadManager,
  type DownloadItemLike,
  type SessionDownloadLike,
} from '../../src/main/downloads/downloadManager';
import { ArchivePathResolver } from '../../src/main/downloads/pathResolver';
import { openAppDatabase } from '../../src/main/storage/database';
import { AppRepositories } from '../../src/main/storage/repositories';
import { SecretVault } from '../../src/main/storage/vault';
import type { AssetRecord, DownloadProgressEvent } from '../../src/shared/types';

class FakeSession extends EventEmitter implements SessionDownloadLike {}

class FakeDownloadItem extends EventEmitter implements DownloadItemLike {
  savedPath: string | null = null;
  cancelled = false;
  paused = false;
  resumed = false;
  receivedBytes = 0;

  constructor(
    private readonly filename: string,
    private readonly mimeType: string,
    private readonly totalBytes: number,
    private readonly url: string,
  ) {
    super();
  }

  getFilename(): string {
    return this.filename;
  }
  getMimeType(): string {
    return this.mimeType;
  }
  getTotalBytes(): number {
    return this.totalBytes;
  }
  getReceivedBytes(): number {
    return this.receivedBytes;
  }
  getURL(): string {
    return this.url;
  }
  setSavePath(p: string): void {
    this.savedPath = p;
  }
  pause(): void {
    this.paused = true;
  }
  resume(): void {
    this.resumed = true;
  }
  cancel(): void {
    this.cancelled = true;
    this.emit('done', {}, 'cancelled');
  }
}

function makeRepos(archiveRoot: string) {
  const db = openAppDatabase(':memory:');
  const vault = new SecretVault({
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  const repos = new AppRepositories(db, vault);
  repos.updateSettings({ archiveRoot, archiveLayout: 'date_account' });
  return { db, repos };
}

describe('UnifiedDownloadManager', () => {
  it('binds will-download only once per account session even across repeated attach calls, archives completed files, and cleans up failed ones', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dl-'));
    const { db, repos } = makeRepos(root);

    try {
      const progressEvents: DownloadProgressEvent[] = [];
      const completedAssets: AssetRecord[] = [];
      const resolver = new ArchivePathResolver();
      const mgr = new UnifiedDownloadManager({
        repos,
        pathResolver: resolver,
        onProgress: (e) => progressEvents.push(e),
        onCompleted: (a) => completedAssets.push(a),
      });

      const ses = new FakeSession();
      const accountInfo = () => ({ name: 'Muse-01', groupName: 'US组' });

      // Simulate repeated attach calls (pop-out, dock-back, re-wake)
      mgr.attachToSession('acc-1', accountInfo, ses);
      mgr.attachToSession('acc-1', accountInfo, ses);
      mgr.attachToSession('acc-1', accountInfo, ses);

      // 1) Completed download
      const item1 = new FakeDownloadItem('video.mp4', 'video/mp4', 100, 'https://cdn.muse.ai/1.mp4');
      ses.emit('will-download', {}, item1);
      expect(mgr.getActiveDownloadCount('acc-1')).toBe(1);
      expect(item1.savedPath).not.toBeNull();

      // Simulate Chromium writing bytes to tempPath
      fs.mkdirSync(path.dirname(item1.savedPath!), { recursive: true });
      fs.writeFileSync(item1.savedPath!, Buffer.alloc(100, 1));
      item1.receivedBytes = 100;
      item1.emit('updated', {}, 'progressing');
      item1.emit('done', {}, 'completed');

      expect(mgr.getActiveDownloadCount('acc-1')).toBe(0);
      expect(completedAssets).toHaveLength(1);
      expect(repos.listAssets()).toHaveLength(1);
      expect(fs.existsSync(completedAssets[0]!.filePath)).toBe(true);
      expect(fs.existsSync(item1.savedPath!)).toBe(false);
      expect(completedAssets[0]!.accountNameSnapshot).toBe('Muse-01');

      // 2) Failed/interrupted download cleans up temp .downloading file and writes NO asset
      const item2 = new FakeDownloadItem('broken.mp4', 'video/mp4', 200, 'https://cdn.muse.ai/2.mp4');
      ses.emit('will-download', {}, item2);
      fs.mkdirSync(path.dirname(item2.savedPath!), { recursive: true });
      fs.writeFileSync(item2.savedPath!, Buffer.alloc(20, 2));
      item2.emit('done', {}, 'interrupted');

      expect(mgr.getActiveDownloadCount('acc-1')).toBe(0);
      expect(fs.existsSync(item2.savedPath!)).toBe(false);
      expect(repos.listAssets()).toHaveLength(1);
      expect(progressEvents.some((e) => e.status === 'interrupted')).toBe(true);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('probes Range acceleration even when will-download initially reports totalBytes === 0 and hands off to 8-thread download', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dl-zero-'));
    const { db, repos } = makeRepos(root);
    const payload = Buffer.alloc(600 * 1024, 0x42);

    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1;
        const chunk = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(chunk.length),
        });
        res.end(chunk);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const progressEvents: DownloadProgressEvent[] = [];
      let resolveCompleted!: (asset: AssetRecord) => void;
      const completedPromise = new Promise<AssetRecord>((resolve) => {
        resolveCompleted = resolve;
      });

      const mgr = new UnifiedDownloadManager({
        repos,
        pathResolver: new ArchivePathResolver(),
        onProgress: (e) => progressEvents.push(e),
        onCompleted: (a) => resolveCompleted(a),
        resolveAcceleratedContext: async () => ({ localProxyPort: null, headers: {} }),
      });

      const ses = new FakeSession();
      mgr.attachToSession('acc-1', () => ({ name: 'Muse-01', groupName: '默认分组' }), ses);

      // totalBytes = 0 simulates chunked / unknown initial Content-Length on will-download
      const item = new FakeDownloadItem(
        'streamed.mp4',
        'video/mp4',
        0,
        `http://127.0.0.1:${port}/streamed.mp4`,
      );
      ses.emit('will-download', {}, item);

      const asset = await Promise.race([
        completedPromise,
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Timed out waiting for accelerated download')), 2500),
        ),
      ]);

      expect(item.paused).toBe(true);
      expect(item.cancelled).toBe(true);
      expect(asset.fileSizeBytes).toBe(payload.length);
      expect(fs.readFileSync(asset.filePath).equals(payload)).toBe(true);
      expect(progressEvents.some((e) => e.accelerated === true && e.status === 'completed')).toBe(true);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('saves in-memory blob: media directly to archive with magic-byte extension detection and zero network requests', async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dl-blob-'));
    const { db, repos } = makeRepos(root);

    try {
      const progressEvents: DownloadProgressEvent[] = [];
      const completedAssets: AssetRecord[] = [];
      const mgr = new UnifiedDownloadManager({
        repos,
        pathResolver: new ArchivePathResolver(),
        onProgress: (e) => progressEvents.push(e),
        onCompleted: (a) => completedAssets.push(a),
      });

      const webpHeader = Buffer.from('RIFF\x00\x00\x00\x00WEBPVP8 ', 'latin1');
      const webpBody = Buffer.alloc(32 * 1024, 0x7a);
      const fullPayload = Buffer.concat([webpHeader, webpBody]);

      const res = await mgr.saveFromMemoryBlob({
        accountId: 'acc-5',
        sourceUrl: 'blob:https://muse.ai/2d4c1eff-0e1f',
        suggestedFilename: '圣诞卡',
        mimeType: 'application/octet-stream',
        totalBytes: fullPayload.length,
        streamChunks: async (writeChunk) => {
          await writeChunk(fullPayload.subarray(0, 16384));
          await writeChunk(fullPayload.subarray(16384));
        },
      });

      expect(res.ok).toBe(true);
      expect(completedAssets).toHaveLength(1);
      expect(completedAssets[0]?.filename).toMatch(/\.webp$/i);
      expect(completedAssets[0]?.mimeType).toBe('image/webp');
      expect(completedAssets[0]?.mediaType).toBe('image');
      expect(fs.readFileSync(completedAssets[0]!.filePath).equals(fullPayload)).toBe(true);
      expect(progressEvents.some((e) => e.instant === true && e.status === 'completed')).toBe(true);
    } finally {
      db.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it('saves directly into per-account downloadDir (flat, no extra nesting) for native, accelerated, and blob downloads while leaving default accounts on global layout', async () => {
    const globalRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dl-global-'));
    const customDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-dl-custom-'));
    const { db, repos } = makeRepos(globalRoot);

    const payload = Buffer.alloc(600 * 1024, 0x33);
    const server = http.createServer((req, res) => {
      const range = req.headers.range;
      if (range) {
        const m = range.match(/bytes=(\d+)-(\d*)/);
        const start = m ? Number(m[1]) : 0;
        const end = m && m[2] ? Math.min(Number(m[2]), payload.length - 1) : payload.length - 1;
        const chunk = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(chunk.length),
        });
        res.end(chunk);
        return;
      }
      res.writeHead(200, {
        'Content-Type': 'video/mp4',
        'Accept-Ranges': 'bytes',
        'Content-Length': String(payload.length),
      });
      res.end(payload);
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const port = (server.address() as { port: number }).port;

    try {
      const customAcc = repos.upsertAccount({
        name: 'Muse-Custom',
        proxyMode: 'node',
        downloadDir: customDir,
      });
      const defaultAcc = repos.upsertAccount({
        name: 'Muse-Default',
        proxyMode: 'node',
      });

      const completedAssets: AssetRecord[] = [];
      const mgr = new UnifiedDownloadManager({
        repos,
        pathResolver: new ArchivePathResolver(),
        onProgress: () => {},
        onCompleted: (a) => completedAssets.push(a),
        resolveAcceleratedContext: async () => ({ localProxyPort: null, headers: {} }),
      });

      // 1) Native will-download -> direct file inside customDir
      const sesCustom = new FakeSession();
      mgr.attachToSession(customAcc.id, () => ({ name: customAcc.name, groupName: customAcc.groupName }), sesCustom);
      const nativeItem = new FakeDownloadItem('clip.mp4', 'video/mp4', 128, 'https://cdn.muse.ai/clip.mp4');
      sesCustom.emit('will-download', {}, nativeItem);
      fs.writeFileSync(nativeItem.savedPath!, Buffer.alloc(128, 7));
      nativeItem.emit('done', {}, 'completed');

      const nativeAsset = completedAssets.find((a) => a.filename === 'clip.mp4');
      expect(nativeAsset).toBeDefined();
      expect(path.dirname(nativeAsset!.filePath)).toBe(path.resolve(customDir));

      // 2) 8-thread accelerated URL download -> direct file inside customDir
      const accelRes = await mgr.startAcceleratedUrlDownload({
        accountId: customAcc.id,
        url: `http://127.0.0.1:${port}/fast.mp4`,
        suggestedFilename: 'fast.mp4',
      });
      expect(accelRes.ok).toBe(true);
      const accelAsset = completedAssets.find((a) => a.filename === 'fast.mp4');
      expect(accelAsset).toBeDefined();
      expect(path.dirname(accelAsset!.filePath)).toBe(path.resolve(customDir));

      // 3) Memory blob save with magic-byte extension refine -> direct file inside customDir
      const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64)]);
      const blobRes = await mgr.saveFromMemoryBlob({
        accountId: customAcc.id,
        sourceUrl: 'blob:https://muse.ai/img-1',
        suggestedFilename: 'poster',
        mimeType: 'application/octet-stream',
        totalBytes: pngBytes.length,
        streamChunks: async (writeChunk) => {
          await writeChunk(pngBytes);
        },
      });
      expect(blobRes.ok).toBe(true);
      expect(blobRes.asset?.filename).toBe('poster.png');
      expect(path.dirname(blobRes.asset!.filePath)).toBe(path.resolve(customDir));

      // 4) Default account without downloadDir still uses globalRoot + date_account layout
      const sesDefault = new FakeSession();
      mgr.attachToSession(defaultAcc.id, () => ({ name: defaultAcc.name, groupName: defaultAcc.groupName }), sesDefault);
      const defaultItem = new FakeDownloadItem('other.mp4', 'video/mp4', 64, 'https://cdn.muse.ai/other.mp4');
      sesDefault.emit('will-download', {}, defaultItem);
      fs.mkdirSync(path.dirname(defaultItem.savedPath!), { recursive: true });
      fs.writeFileSync(defaultItem.savedPath!, Buffer.alloc(64, 9));
      defaultItem.emit('done', {}, 'completed');

      const defaultAsset = completedAssets.find((a) => a.filename === 'other.mp4');
      expect(defaultAsset).toBeDefined();
      expect(defaultAsset!.filePath.startsWith(path.resolve(globalRoot) + path.sep)).toBe(true);
      expect(defaultAsset!.filePath).toContain('Muse-Default');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      db.close();
      fs.rmSync(globalRoot, { recursive: true, force: true });
      fs.rmSync(customDir, { recursive: true, force: true });
    }
  });
});
