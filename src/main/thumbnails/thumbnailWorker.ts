import fs from 'node:fs';
import path from 'node:path';
import { BrowserWindow, ipcMain } from 'electron';
import { MEDIA_SCHEME } from '../downloads/mediaProtocol';

interface ThumbnailJob {
  assetId: string;
  outputJpegPath: string;
  timeoutMs: number;
  resolve: (ok: boolean) => void;
}

export class OffscreenThumbnailWorker {
  private win: BrowserWindow | null = null;
  private queue: ThumbnailJob[] = [];
  private processing = false;
  private disposed = false;

  constructor(
    private readonly deps: {
      preloadPath: string;
      getHtmlUrl: () => string;
    },
  ) {}

  generateVideoThumbnail(
    assetId: string,
    outputJpegPath: string,
    timeoutMs = 12000,
  ): Promise<boolean> {
    if (this.disposed) return Promise.resolve(false);
    return new Promise<boolean>((resolve) => {
      this.queue.push({ assetId, outputJpegPath, timeoutMs, resolve });
      void this.pump();
    });
  }

  dispose(): void {
    this.disposed = true;
    while (this.queue.length > 0) {
      this.queue.shift()?.resolve(false);
    }
    if (this.win && !this.win.isDestroyed()) {
      this.win.destroy();
    }
    this.win = null;
  }

  private async ensureWindow(): Promise<BrowserWindow> {
    if (this.win && !this.win.isDestroyed()) {
      return this.win;
    }
    const win = new BrowserWindow({
      width: 480,
      height: 320,
      show: false,
      webPreferences: {
        preload: this.deps.preloadPath,
        contextIsolation: true,
        sandbox: true,
        nodeIntegration: false,
        backgroundThrottling: false,
      },
    });
    const url = this.deps.getHtmlUrl();
    if (url.startsWith('http://') || url.startsWith('https://')) {
      await win.loadURL(url);
    } else {
      await win.loadFile(url);
    }
    win.on('closed', () => {
      if (this.win === win) this.win = null;
    });
    this.win = win;
    return win;
  }

  private async pump(): Promise<void> {
    if (this.processing || this.disposed) return;
    const job = this.queue.shift();
    if (!job) return;
    this.processing = true;

    try {
      const ok = await this.runSingleJob(job);
      job.resolve(ok);
    } catch {
      job.resolve(false);
    } finally {
      this.processing = false;
      if (this.queue.length > 0 && !this.disposed) {
        void this.pump();
      }
    }
  }

  private async runSingleJob(job: ThumbnailJob): Promise<boolean> {
    const win = await this.ensureWindow();
    const replyChannel = `thumb:reply:${job.assetId}:${Date.now()}`;
    const mediaUrl = `${MEDIA_SCHEME}://asset/${encodeURIComponent(job.assetId)}`;

    const dataUrl = await new Promise<string | null>((resolve) => {
      let done = false;
      const finish = (val: string | null): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        ipcMain.removeListener(replyChannel, onReply);
        resolve(val);
      };

      const onReply = (_evt: Electron.IpcMainEvent, payload: { ok: boolean; dataUrl?: string }): void => {
        finish(payload?.ok && payload.dataUrl ? payload.dataUrl : null);
      };

      const timer = setTimeout(() => finish(null), job.timeoutMs);
      ipcMain.once(replyChannel, onReply);

      if (!win.isDestroyed()) {
        win.webContents.send('thumb:capture', { mediaUrl, replyChannel });
      } else {
        finish(null);
      }
    });

    if (!dataUrl || !dataUrl.startsWith('data:image/jpeg;base64,')) {
      return false;
    }

    const base64 = dataUrl.slice('data:image/jpeg;base64,'.length);
    fs.mkdirSync(path.dirname(job.outputJpegPath), { recursive: true });
    fs.writeFileSync(job.outputJpegPath, Buffer.from(base64, 'base64'));
    return true;
  }
}
