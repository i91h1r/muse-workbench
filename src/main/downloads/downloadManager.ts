import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppRepositories } from '../storage/repositories';
import type { ArchiveLayoutRule, AssetRecord, DownloadProgressEvent, DownloadStatus } from '../../shared/types';
import {
  downloadSingleStream,
  downloadWithRangeChunks,
  probeRangeSupport,
} from './chunkedDownloader';
import { detectMediaFromMagicBytes } from './pageMediaScanner';
import { ArchivePathResolver, inferMediaType } from './pathResolver';

export interface DownloadItemLike {
  getFilename(): string;
  getMimeType(): string;
  getTotalBytes(): number;
  getReceivedBytes(): number;
  getURL(): string;
  setSavePath(savePath: string): void;
  cancel(): void;
  pause?(): void;
  resume?(): void;
  on(event: 'updated', listener: (event: unknown, state: string) => void): unknown;
  on(event: 'done', listener: (event: unknown, state: string) => void): unknown;
}

export interface SessionDownloadLike {
  on(event: 'will-download', listener: (event: unknown, item: DownloadItemLike) => void): unknown;
}

export interface AcceleratedDownloadContext {
  localProxyPort: number | null;
  headers: Record<string, string>;
}

interface ActiveDownloadHandle {
  id: string;
  accountId: string;
  cancel: () => void;
  tempPath: string;
  finalPath: string;
}

const ACCELERATE_MIN_BYTES = 512 * 1024; // 512KB 以上才启用 8 线程分片加速

function peekMagicBytes(filePath: string): { mimeType: string; ext: string } | null {
  try {
    const fd = fs.openSync(filePath, 'r');
    try {
      const buf = Buffer.alloc(16);
      const read = fs.readSync(fd, buf, 0, 16, 0);
      return read >= 3 ? detectMediaFromMagicBytes(buf.subarray(0, read)) : null;
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return null;
  }
}

function inferFilenameFromUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    const base = path.basename(parsed.pathname);
    if (base && base !== '/') return decodeURIComponent(base);
  } catch {
    // ignore
  }
  return 'muse-asset';
}

export class UnifiedDownloadManager {
  private boundAccounts = new Set<string>();
  private accountInfoProviders = new Map<string, () => { name: string; groupName: string }>();
  private activeDownloads = new Map<string, ActiveDownloadHandle>();
  private recentDownloads: DownloadProgressEvent[] = [];

  constructor(
    private readonly deps: {
      repos: AppRepositories;
      pathResolver: ArchivePathResolver;
      onProgress: (evt: DownloadProgressEvent) => void;
      onCompleted: (asset: AssetRecord) => void;
      resolveAcceleratedContext?: (
        accountId: string,
        url: string,
        referer?: string,
      ) => Promise<AcceleratedDownloadContext | null>;
    },
  ) {}

  attachToSession(
    accountId: string,
    accountInfoProvider: () => { name: string; groupName: string },
    session: SessionDownloadLike,
  ): void {
    this.accountInfoProviders.set(accountId, accountInfoProvider);
    if (this.boundAccounts.has(accountId)) {
      return;
    }
    this.boundAccounts.add(accountId);

    session.on('will-download', (_event, item) => {
      this.handleWillDownload(accountId, item);
    });
  }

  listDownloads(): DownloadProgressEvent[] {
    return [...this.recentDownloads];
  }

  getActiveDownloadCount(accountId?: string): number {
    if (!accountId) return this.activeDownloads.size;
    let count = 0;
    for (const h of this.activeDownloads.values()) {
      if (h.accountId === accountId) count += 1;
    }
    return count;
  }

  cancelAccountDownloads(accountId: string): void {
    for (const h of Array.from(this.activeDownloads.values())) {
      if (h.accountId === accountId) {
        try {
          h.cancel();
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * 供右键菜单「8 线程高速下载此图片/视频」或自动加速接管使用，严格走当前账号独立代理与 Cookie。
   */
  async startAcceleratedUrlDownload(options: {
    accountId: string;
    url: string;
    referer?: string;
    suggestedFilename?: string;
    knownMimeType?: string;
    knownTotalBytes?: number;
  }): Promise<{ ok: boolean; error?: string }> {
    const { accountId, url, referer } = options;
    if (!url.startsWith('http://') && !url.startsWith('https://')) {
      return { ok: false, error: '仅支持 http/https 资源地址' };
    }

    const accelCtx = this.deps.resolveAcceleratedContext
      ? await this.deps.resolveAcceleratedContext(accountId, url, referer)
      : { localProxyPort: null, headers: {} };
    if (!accelCtx) {
      return { ok: false, error: '当前账号代理通道未就绪，已阻断直连下载' };
    }

    const probe = await probeRangeSupport(url, {
      localProxyPort: accelCtx.localProxyPort,
      headers: accelCtx.headers,
      timeoutMs: 8000,
    });

    const targetUrl = probe.finalUrl || url;
    const mimeType = probe.mimeType || options.knownMimeType || 'application/octet-stream';
    const rawFilename =
      options.suggestedFilename || probe.suggestedFilename || inferFilenameFromUrl(targetUrl);
    const totalBytes = probe.totalBytes || options.knownTotalBytes || 0;
    const useChunked = probe.supported && totalBytes >= ACCELERATE_MIN_BYTES;

    const target = this.resolveArchiveTarget(accountId);
    const { info } = target;

    const resolved = this.deps.pathResolver.resolveUniquePath({
      archiveRoot: target.archiveRoot,
      layout: target.layout,
      accountName: info.name,
      rawFilename,
      mimeType,
    });

    try {
      fs.mkdirSync(path.dirname(resolved.finalPath), { recursive: true });
    } catch (err) {
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
      this.upsertProgress({
        id: randomUUID(),
        accountId,
        accountName: info.name,
        filename: resolved.finalFilename,
        finalPath: resolved.finalPath,
        receivedBytes: 0,
        totalBytes,
        percent: 0,
        bytesPerSecond: 0,
        status: 'failed',
        accelerated: useChunked,
        errorMessage: err instanceof Error ? `无法创建归档目录：${err.message}` : '无法创建归档目录',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });
      return {
        ok: false,
        error: err instanceof Error ? `无法创建归档目录：${err.message}` : '无法创建归档目录',
      };
    }

    const downloadId = randomUUID();
    const startedAt = new Date().toISOString();
    const controller = new AbortController();

    this.activeDownloads.set(downloadId, {
      id: downloadId,
      accountId,
      cancel: () => controller.abort(),
      tempPath: resolved.tempPath,
      finalPath: resolved.finalPath,
    });

    const initialEvt: DownloadProgressEvent = {
      id: downloadId,
      accountId,
      accountName: info.name,
      filename: resolved.finalFilename,
      finalPath: resolved.finalPath,
      receivedBytes: 0,
      totalBytes,
      percent: 0,
      bytesPerSecond: 0,
      status: 'downloading',
      accelerated: useChunked,
      startedAt,
    };
    this.upsertProgress(initialEvt);

    let lastBytes = 0;
    let lastTime = Date.now();
    let finalMime = mimeType;

    const reportProgress = (received: number, currentTotal: number): void => {
      const now = Date.now();
      const elapsedSec = Math.max(0.1, (now - lastTime) / 1000);
      const speed = Math.max(0, Math.round((received - lastBytes) / elapsedSec));
      lastBytes = received;
      lastTime = now;
      const denom = currentTotal > 0 ? currentTotal : totalBytes;
      const percent = denom > 0 ? Math.min(100, Math.round((received / denom) * 100)) : 0;
      this.upsertProgress({
        ...initialEvt,
        receivedBytes: received,
        totalBytes: denom,
        percent,
        bytesPerSecond: speed,
        status: 'downloading',
      });
    };

    try {
      if (useChunked) {
        await downloadWithRangeChunks({
          url: targetUrl,
          destPath: resolved.tempPath,
          totalBytes,
          concurrency: 8,
          localProxyPort: accelCtx.localProxyPort,
          headers: accelCtx.headers,
          signal: controller.signal,
          onProgress: (received) => reportProgress(received, totalBytes),
        });
      } else {
        const res = await downloadSingleStream({
          url: targetUrl,
          destPath: resolved.tempPath,
          localProxyPort: accelCtx.localProxyPort,
          headers: accelCtx.headers,
          signal: controller.signal,
          onMeta: (meta) => {
            if (meta.mimeType) finalMime = meta.mimeType;
          },
          onProgress: (received, streamTotal) => reportProgress(received, streamTotal),
        });
        if (res.mimeType) finalMime = res.mimeType;
      }

      this.activeDownloads.delete(downloadId);
      let finalPath = resolved.finalPath;
      let finalFilename = resolved.finalFilename;
      if (fs.existsSync(resolved.tempPath)) {
        const magic = peekMagicBytes(resolved.tempPath);
        if (magic && (finalMime === 'application/octet-stream' || !path.extname(finalFilename))) {
          finalMime = magic.mimeType;
          if (!path.extname(finalFilename)) {
            const refined = this.deps.pathResolver.resolveUniquePath({
              archiveRoot: target.archiveRoot,
              layout: target.layout,
              accountName: info.name,
              rawFilename: `${finalFilename}${magic.ext}`,
              mimeType: finalMime,
            });
            this.deps.pathResolver.releaseReservation(resolved.finalPath);
            finalPath = refined.finalPath;
            finalFilename = refined.finalFilename;
          }
        }
        fs.renameSync(resolved.tempPath, finalPath);
      }
      if (!fs.existsSync(finalPath)) {
        throw new Error('下载完成但目标文件未落盘');
      }
      const statSize = fs.statSync(finalPath).size;
      const mediaType = inferMediaType(finalMime, finalFilename);
      const asset = this.deps.repos.insertAsset({
        accountId,
        accountNameSnapshot: info.name,
        groupNameSnapshot: info.groupName,
        filename: finalFilename,
        filePath: finalPath,
        mimeType: finalMime,
        mediaType,
        fileSizeBytes: statSize,
        sourceUrl: targetUrl,
      });

      this.upsertProgress({
        ...initialEvt,
        filename: finalFilename,
        finalPath,
        receivedBytes: statSize,
        totalBytes: statSize,
        percent: 100,
        bytesPerSecond: 0,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      this.deps.pathResolver.releaseReservation(finalPath);
      this.deps.onCompleted(asset);
      return { ok: true };
    } catch (err) {
      this.activeDownloads.delete(downloadId);
      this.cleanupTempFile(resolved.tempPath);
      const aborted = controller.signal.aborted;
      const errMsg = aborted
        ? '已取消'
        : err instanceof Error
          ? err.message
          : '多线程下载失败';
      this.upsertProgress({
        ...initialEvt,
        status: aborted ? 'cancelled' : 'failed',
        errorMessage: errMsg,
        completedAt: new Date().toISOString(),
      });
      return { ok: false, error: errMsg };
    } finally {
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
    }
  }

  /**
   * 直接从页面内存中的 blob:/data: 资源秒存归档到本地（绕过 Muse Noise 通道二次下载）。
   */
  async saveFromMemoryBlob(options: {
    accountId: string;
    sourceUrl: string;
    suggestedFilename?: string;
    mimeType?: string;
    totalBytes?: number;
    streamChunks: (writeChunk: (chunk: Buffer) => Promise<void> | void) => Promise<void>;
  }): Promise<{ ok: boolean; asset?: AssetRecord; error?: string }> {
    const { accountId, sourceUrl } = options;
    const target = this.resolveArchiveTarget(accountId);
    const { info } = target;

    let finalMime = (options.mimeType || 'application/octet-stream').split(';')[0]?.trim().toLowerCase() || 'application/octet-stream';
    const rawFilename = options.suggestedFilename?.trim() || 'muse-resource';
    const resolved = this.deps.pathResolver.resolveUniquePath({
      archiveRoot: target.archiveRoot,
      layout: target.layout,
      accountName: info.name,
      rawFilename,
      mimeType: finalMime,
    });

    try {
      fs.mkdirSync(path.dirname(resolved.finalPath), { recursive: true });
    } catch (err) {
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
      return {
        ok: false,
        error: err instanceof Error ? `无法创建归档目录：${err.message}` : '无法创建归档目录',
      };
    }

    const downloadId = randomUUID();
    const startedAt = new Date().toISOString();
    const totalBytes = options.totalBytes ?? 0;
    let cancelled = false;
    let ws: fs.WriteStream | null = null;

    this.activeDownloads.set(downloadId, {
      id: downloadId,
      accountId,
      cancel: () => {
        cancelled = true;
        try {
          ws?.destroy();
        } catch {
          // ignore
        }
      },
      tempPath: resolved.tempPath,
      finalPath: resolved.finalPath,
    });

    const initialEvt: DownloadProgressEvent = {
      id: downloadId,
      accountId,
      accountName: info.name,
      filename: resolved.finalFilename,
      finalPath: resolved.finalPath,
      receivedBytes: 0,
      totalBytes,
      percent: 0,
      bytesPerSecond: 0,
      status: 'downloading',
      instant: true,
      startedAt,
    };
    this.upsertProgress(initialEvt);

    let finalPath = resolved.finalPath;
    let finalFilename = resolved.finalFilename;

    try {
      ws = fs.createWriteStream(resolved.tempPath);
      let written = 0;

      await options.streamChunks(async (chunk: Buffer) => {
        if (cancelled) throw new Error('已取消');
        if (!chunk || chunk.length === 0) return;
        await new Promise<void>((resolve, reject) => {
          const ok = ws!.write(chunk, (err) => {
            if (err) reject(err);
          });
          if (ok) resolve();
          else ws!.once('drain', () => resolve());
        });
        written += chunk.length;
        const denom = Math.max(totalBytes, written);
        this.upsertProgress({
          ...initialEvt,
          receivedBytes: written,
          totalBytes: denom,
          percent: denom > 0 ? Math.min(99, Math.round((written / denom) * 100)) : 50,
          status: 'downloading',
        });
      });

      await new Promise<void>((resolve, reject) => {
        ws!.once('error', reject);
        ws!.end(() => resolve());
      });

      this.activeDownloads.delete(downloadId);

      const magic = peekMagicBytes(resolved.tempPath);
      if (magic && (finalMime === 'application/octet-stream' || !path.extname(finalFilename))) {
        finalMime = magic.mimeType;
        if (!path.extname(finalFilename)) {
          const refined = this.deps.pathResolver.resolveUniquePath({
            archiveRoot: target.archiveRoot,
            layout: target.layout,
            accountName: info.name,
            rawFilename: `${finalFilename}${magic.ext}`,
            mimeType: finalMime,
          });
          this.deps.pathResolver.releaseReservation(resolved.finalPath);
          finalPath = refined.finalPath;
          finalFilename = refined.finalFilename;
        }
      }

      fs.renameSync(resolved.tempPath, finalPath);
      const statSize = fs.statSync(finalPath).size;
      const mediaType = inferMediaType(finalMime, finalFilename);
      const asset = this.deps.repos.insertAsset({
        accountId,
        accountNameSnapshot: info.name,
        groupNameSnapshot: info.groupName,
        filename: finalFilename,
        filePath: finalPath,
        mimeType: finalMime,
        mediaType,
        fileSizeBytes: statSize,
        sourceUrl,
      });

      this.upsertProgress({
        ...initialEvt,
        filename: finalFilename,
        finalPath,
        receivedBytes: statSize,
        totalBytes: statSize,
        percent: 100,
        bytesPerSecond: 0,
        status: 'completed',
        completedAt: new Date().toISOString(),
      });
      this.deps.onCompleted(asset);
      return { ok: true, asset };
    } catch (err) {
      this.activeDownloads.delete(downloadId);
      this.cleanupTempFile(resolved.tempPath);
      const errMsg = cancelled
        ? '已取消'
        : err instanceof Error
          ? err.message
          : '保存内存媒体失败';
      this.upsertProgress({
        ...initialEvt,
        status: cancelled ? 'cancelled' : 'failed',
        errorMessage: errMsg,
        completedAt: new Date().toISOString(),
      });
      return { ok: false, error: errMsg };
    } finally {
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
      this.deps.pathResolver.releaseReservation(finalPath);
    }
  }

  private handleWillDownload(accountId: string, item: DownloadItemLike): void {
    const rawUrl = item.getURL() || '';
    const initialTotal = item.getTotalBytes();
    const canTryAccelerate =
      Boolean(this.deps.resolveAcceleratedContext) &&
      (rawUrl.startsWith('https://') || rawUrl.startsWith('http://')) &&
      (initialTotal === 0 || initialTotal >= ACCELERATE_MIN_BYTES) &&
      typeof item.pause === 'function' &&
      typeof item.resume === 'function';

    if (canTryAccelerate) {
      this.tryHandOffToAcceleratedDownload(accountId, item);
      return;
    }

    this.startNativeDownload(accountId, item);
  }

  private tryHandOffToAcceleratedDownload(accountId: string, item: DownloadItemLike): void {
    const url = item.getURL();
    const filename = item.getFilename();
    const mimeType = item.getMimeType();
    const totalBytes = item.getTotalBytes();

    try {
      item.pause?.();
    } catch {
      this.startNativeDownload(accountId, item);
      return;
    }

    void (async () => {
      try {
        const accelCtx = await this.deps.resolveAcceleratedContext?.(accountId, url);
        if (!accelCtx) {
          item.resume?.();
          this.startNativeDownload(accountId, item);
          return;
        }
        const probe = await probeRangeSupport(url, {
          localProxyPort: accelCtx.localProxyPort,
          headers: accelCtx.headers,
          timeoutMs: 5000,
        });
        if (!probe.supported || probe.totalBytes < ACCELERATE_MIN_BYTES) {
          item.resume?.();
          this.startNativeDownload(accountId, item);
          return;
        }
        try {
          item.cancel();
        } catch {
          // ignore
        }
        await this.startAcceleratedUrlDownload({
          accountId,
          url: probe.finalUrl || url,
          suggestedFilename: filename || probe.suggestedFilename,
          knownMimeType: mimeType || probe.mimeType,
          knownTotalBytes: probe.totalBytes || totalBytes,
        });
      } catch {
        try {
          item.resume?.();
        } catch {
          // ignore
        }
        this.startNativeDownload(accountId, item);
      }
    })();
  }

  private resolveArchiveTarget(accountId: string): {
    archiveRoot: string;
    layout: ArchiveLayoutRule;
    info: { name: string; groupName: string };
  } {
    const settings = this.deps.repos.getSettings();
    const account = this.deps.repos.getAccount(accountId);
    const providerInfo = this.accountInfoProviders.get(accountId)?.();
    const info = {
      name: providerInfo?.name ?? account?.name ?? accountId,
      groupName: providerInfo?.groupName ?? account?.groupName ?? '默认分组',
    };
    const customDir = account?.downloadDir?.trim() || '';
    if (customDir) {
      return {
        archiveRoot: customDir,
        layout: 'flat',
        info,
      };
    }
    return {
      archiveRoot: settings.archiveRoot,
      layout: settings.archiveLayout,
      info,
    };
  }

  private startNativeDownload(accountId: string, item: DownloadItemLike): void {
    const target = this.resolveArchiveTarget(accountId);
    const { info } = target;

    const resolved = this.deps.pathResolver.resolveUniquePath({
      archiveRoot: target.archiveRoot,
      layout: target.layout,
      accountName: info.name,
      rawFilename: item.getFilename(),
      mimeType: item.getMimeType(),
    });

    try {
      fs.mkdirSync(path.dirname(resolved.finalPath), { recursive: true });
    } catch (err) {
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
      try {
        item.cancel();
      } catch {
        // ignore
      }
      this.upsertProgress({
        id: randomUUID(),
        accountId,
        accountName: info.name,
        filename: resolved.finalFilename,
        finalPath: resolved.finalPath,
        receivedBytes: 0,
        totalBytes: item.getTotalBytes(),
        percent: 0,
        bytesPerSecond: 0,
        status: 'failed',
        errorMessage: err instanceof Error ? `无法创建归档目录：${err.message}` : '无法创建归档目录',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      });
      return;
    }
    item.setSavePath(resolved.tempPath);

    const downloadId = randomUUID();
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    const handle: ActiveDownloadHandle = {
      id: downloadId,
      accountId,
      cancel: () => item.cancel(),
      tempPath: resolved.tempPath,
      finalPath: resolved.finalPath,
    };
    this.activeDownloads.set(downloadId, handle);

    const initialEvt: DownloadProgressEvent = {
      id: downloadId,
      accountId,
      accountName: info.name,
      filename: resolved.finalFilename,
      finalPath: resolved.finalPath,
      receivedBytes: 0,
      totalBytes: item.getTotalBytes(),
      percent: 0,
      bytesPerSecond: 0,
      status: 'downloading',
      accelerated: false,
      startedAt,
    };
    this.upsertProgress(initialEvt);

    let lastBytes = 0;
    let lastTime = startMs;

    item.on('updated', (_evt, state) => {
      const now = Date.now();
      const received = item.getReceivedBytes();
      const total = item.getTotalBytes();
      const elapsedSec = Math.max(0.1, (now - lastTime) / 1000);
      const speed = Math.max(0, Math.round((received - lastBytes) / elapsedSec));
      lastBytes = received;
      lastTime = now;

      const percent = total > 0 ? Math.min(100, Math.round((received / total) * 100)) : 0;
      const status: DownloadStatus = state === 'interrupted' ? 'interrupted' : 'downloading';
      this.upsertProgress({
        ...initialEvt,
        receivedBytes: received,
        totalBytes: total,
        percent,
        bytesPerSecond: speed,
        status,
      });
    });

    item.on('done', (_evt, state) => {
      this.activeDownloads.delete(downloadId);
      const completedAt = new Date().toISOString();

      if (state === 'completed') {
        try {
          if (fs.existsSync(resolved.tempPath)) {
            fs.renameSync(resolved.tempPath, resolved.finalPath);
          }
          if (!fs.existsSync(resolved.finalPath)) {
            throw new Error('下载完成但目标文件未落盘');
          }
          const statSize = fs.statSync(resolved.finalPath).size;

          const mimeType = item.getMimeType() || 'application/octet-stream';
          const mediaType = inferMediaType(mimeType, resolved.finalFilename);

          const asset = this.deps.repos.insertAsset({
            accountId,
            accountNameSnapshot: info.name,
            groupNameSnapshot: info.groupName,
            filename: resolved.finalFilename,
            filePath: resolved.finalPath,
            mimeType,
            mediaType,
            fileSizeBytes: statSize,
            sourceUrl: item.getURL() || '',
          });

          this.upsertProgress({
            ...initialEvt,
            receivedBytes: statSize,
            totalBytes: statSize,
            percent: 100,
            bytesPerSecond: 0,
            status: 'completed',
            completedAt,
          });
          this.deps.onCompleted(asset);
        } catch (err) {
          this.cleanupTempFile(resolved.tempPath);
          this.upsertProgress({
            ...initialEvt,
            status: 'failed',
            errorMessage: err instanceof Error ? `保存文件失败：${err.message}` : '保存文件失败',
            completedAt,
          });
        } finally {
          this.deps.pathResolver.releaseReservation(resolved.finalPath);
        }
        return;
      }

      this.cleanupTempFile(resolved.tempPath);
      this.deps.pathResolver.releaseReservation(resolved.finalPath);
      const finalStatus: DownloadStatus = state === 'cancelled' ? 'cancelled' : 'interrupted';
      this.upsertProgress({
        ...initialEvt,
        receivedBytes: item.getReceivedBytes(),
        totalBytes: item.getTotalBytes(),
        status: finalStatus,
        errorMessage: finalStatus === 'cancelled' ? '已取消' : '下载中断',
        completedAt,
      });
    });
  }

  private cleanupTempFile(tempPath: string): void {
    try {
      if (fs.existsSync(tempPath)) {
        fs.rmSync(tempPath, { force: true });
      }
    } catch {
      // ignore
    }
  }

  private upsertProgress(evt: DownloadProgressEvent): void {
    const idx = this.recentDownloads.findIndex((d) => d.id === evt.id);
    if (idx === -1) {
      this.recentDownloads.unshift(evt);
      if (this.recentDownloads.length > 100) {
        this.recentDownloads.length = 100;
      }
    } else {
      this.recentDownloads[idx] = evt;
    }
    this.deps.onProgress(evt);
  }
}
