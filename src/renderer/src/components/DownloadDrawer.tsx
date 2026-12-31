import React, { useEffect } from 'react';
import { Check, FolderOpen, Loader2, X, Zap } from 'lucide-react';
import type { DownloadProgressEvent } from '../../../shared/types';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function formatSpeed(bps: number): string {
  if (!bps || bps <= 0) return '';
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(0)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(2)} MB/s`;
}

interface DownloadDrawerProps {
  downloads: DownloadProgressEvent[];
  archiveRoot: string;
  onClose: () => void;
}

export const DownloadDrawer: React.FC<DownloadDrawerProps> = ({ downloads, archiveRoot, onClose }) => {
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/25 backdrop-blur-[2px] flex justify-end p-3 app-no-drag"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="drawer-fluid-enter w-full max-w-[392px] h-full sheet-bento flex flex-col overflow-hidden text-[#111216]"
      >
        <div className="px-5 py-4 bg-[#D2F6E1] flex items-center justify-between">
          <div className="min-w-0">
            <h2 className="font-display text-[16px] font-semibold text-[#111216]">下载归档队列</h2>
            <p className="text-[11px] text-[#285E44] truncate mt-0.5" title={archiveRoot}>
              {archiveRoot}
            </p>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#111216] flex items-center justify-center"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        <div className="flex-1 overflow-y-auto p-3 space-y-2">
          {downloads.length === 0 ? (
            <div className="text-center text-[12.5px] text-[#7c7e89] py-16 px-6 leading-relaxed">
              在任意账号中点击下载，素材会自动静默归档到这里。
            </div>
          ) : (
            downloads.map((dl, idx) => (
              <div
                key={dl.id}
                style={{ '--stagger-ms': `${Math.min(idx, 10) * 35}ms` } as React.CSSProperties}
                className="cascade-tile-enter p-4 rounded-[20px] bg-white space-y-2 shadow-2xs"
              >
                <div className="flex items-start justify-between gap-3">
                  <div className="min-w-0">
                    <div className="text-[13px] text-[#111216] font-semibold truncate">{dl.filename}</div>
                    <div className="text-[11px] text-[#7c7e89] mt-0.5 tabular-nums flex items-center gap-1.5 flex-wrap">
                      <span>
                        {dl.accountName} · {formatBytes(dl.receivedBytes)}
                        {dl.totalBytes > 0 ? ` / ${formatBytes(dl.totalBytes)}` : ''}
                      </span>
                      {dl.status === 'downloading' && dl.bytesPerSecond > 0 && (
                        <span className="text-[#1868D6] font-semibold">
                          · {formatSpeed(dl.bytesPerSecond)}
                        </span>
                      )}
                      {dl.instant && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-[#D2F6E1] text-[#0C6E43] text-[10px] font-semibold">
                          本地秒存
                        </span>
                      )}
                      {dl.accelerated && (
                        <span className="inline-flex items-center gap-0.5 px-1.5 py-0.5 rounded-full bg-[#E5E0FE] text-[#473399] text-[10px] font-semibold">
                          <Zap className="w-2.5 h-2.5" /> 8线程加速
                        </span>
                      )}
                    </div>
                  </div>
                  {dl.status === 'completed' ? (
                    <button
                      onClick={() => void window.museApi.revealAssetInFinder(dl.finalPath)}
                      className="w-8 h-8 rounded-full bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216] flex items-center justify-center shrink-0 transition"
                      title="在 Finder 中显示"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                  ) : dl.status === 'downloading' ? (
                    <Loader2 className="w-4 h-4 text-[#1868D6] animate-spin shrink-0 mt-1" />
                  ) : (
                    <span className="px-2 py-0.5 rounded-full bg-[#FBDCE4] text-[11px] text-[#B82047] font-semibold shrink-0">
                      失败
                    </span>
                  )}
                </div>

                {dl.status === 'downloading' && (
                  <div className="w-full h-2 bg-[#ECEBF7] rounded-full overflow-hidden">
                    <div
                      className="progress-liquid-wave h-full rounded-full transition-all duration-300"
                      style={{ width: `${dl.percent}%` }}
                    />
                  </div>
                )}

                {dl.status === 'completed' && (
                  <div className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full bg-[#D2F6E1] text-[11px] text-[#0C6E43] font-semibold">
                    <Check className="w-3 h-3" /> 已归档
                  </div>
                )}

                {dl.errorMessage && <div className="text-[11px] text-[#B82047]">{dl.errorMessage}</div>}
              </div>
            ))
          )}
        </div>
      </div>
    </div>
  );
};
