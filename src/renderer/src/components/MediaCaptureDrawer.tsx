import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  Check,
  Download,
  FileDown,
  Film,
  Filter,
  Image as ImageIcon,
  Loader2,
  Music,
  Radar,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
  Zap,
} from 'lucide-react';
import type { CapturedMediaItem, MediaType } from '../../../shared/types';
import { useAutoDismiss } from '../utils/useAutoDismiss';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '大小未知';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function extractHost(url: string): string {
  if (url.startsWith('blob:')) return '页面内存资源';
  if (url.startsWith('data:')) return '内嵌数据资源';
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

interface MediaCaptureDrawerProps {
  accountId: string;
  accountName: string;
  items: CapturedMediaItem[];
  downloadProxyNodeName: string | null;
  onClose: () => void;
  onCleared: () => void;
  onScanned?: (items: CapturedMediaItem[]) => void;
  onOpenDownloads?: () => void;
}

type FilterKind = 'all' | 'video' | 'image' | 'other';

function renderMediaThumb(item: CapturedMediaItem) {
  if (item.previewDataUrl) {
    return (
      <div className="relative w-12 h-12 rounded-[14px] overflow-hidden bg-[#F5F1ED] shrink-0 ring-1 ring-black/[0.06]">
        <img
          src={item.previewDataUrl}
          alt={item.filename}
          className="w-full h-full object-cover"
        />
        {item.mediaType === 'video' && (
          <span className="absolute bottom-1 right-1 px-1 py-0.2 rounded bg-black/70 text-white text-[9px] font-semibold">
            视频
          </span>
        )}
      </div>
    );
  }

  const map: Record<MediaType, { bg: string; fg: string; icon: React.ReactNode }> = {
    video: { bg: 'bg-[#E5E0FE]', fg: 'text-[#473399]', icon: <Film className="w-5 h-5 stroke-[2]" /> },
    image: {
      bg: 'bg-[#D8EEFF]',
      fg: 'text-[#1868D6]',
      icon: <ImageIcon className="w-5 h-5 stroke-[2]" />,
    },
    audio: { bg: 'bg-[#D2F6E1]', fg: 'text-[#0C6E43]', icon: <Music className="w-5 h-5 stroke-[2]" /> },
    other: {
      bg: 'bg-[#FEF1C3]',
      fg: 'text-[#966504]',
      icon: <FileDown className="w-5 h-5 stroke-[2]" />,
    },
  };
  const style = map[item.mediaType];
  return (
    <span
      className={`w-12 h-12 rounded-[14px] ${style.bg} ${style.fg} flex items-center justify-center shrink-0`}
    >
      {style.icon}
    </span>
  );
}

export const MediaCaptureDrawer: React.FC<MediaCaptureDrawerProps> = ({
  accountId,
  accountName,
  items,
  downloadProxyNodeName,
  onClose,
  onCleared,
  onScanned,
  onOpenDownloads,
}) => {
  const [filter, setFilter] = useState<FilterKind>('all');
  const [showSecondary, setShowSecondary] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [queuedIds, setQueuedIds] = useState<Set<string>>(new Set());
  const [banner, setBanner] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [scanning, setScanning] = useState(false);

  const bannerHoverHandlers = useAutoDismiss(
    Boolean(banner),
    () => setBanner(null),
    banner?.kind === 'err' ? 7000 : 4000,
    banner ? `${banner.kind}:${banner.text}` : null,
  );

  const runPageScan = useCallback(async () => {
    setScanning(true);
    try {
      const scanned = await window.museApi.scanAccountPageMedia(accountId);
      onScanned?.(scanned);
    } finally {
      setScanning(false);
    }
  }, [accountId, onScanned]);

  useEffect(() => {
    void runPageScan();
  }, [runPageScan]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose]);

  const primaryItems = useMemo(
    () => items.filter((i) => i.precisionTier !== 'secondary'),
    [items],
  );
  const secondaryCount = items.length - primaryItems.length;
  const visiblePool = showSecondary ? items : primaryItems;

  const counts = useMemo(() => {
    let video = 0;
    let image = 0;
    let other = 0;
    for (const item of visiblePool) {
      if (item.mediaType === 'video') video += 1;
      else if (item.mediaType === 'image') image += 1;
      else other += 1;
    }
    return { all: visiblePool.length, video, image, other };
  }, [visiblePool]);

  const filteredItems = useMemo(() => {
    if (filter === 'all') return visiblePool;
    if (filter === 'other') {
      return visiblePool.filter((i) => i.mediaType !== 'video' && i.mediaType !== 'image');
    }
    return visiblePool.filter((i) => i.mediaType === filter);
  }, [visiblePool, filter]);

  const selectedFiltered = useMemo(
    () => filteredItems.filter((item) => selectedIds.has(item.id)),
    [filteredItems, selectedIds],
  );

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    if (filteredItems.length > 0 && filteredItems.every((i) => selectedIds.has(i.id))) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filteredItems.map((i) => i.id)));
    }
  };

  const triggerDownload = async (targets: CapturedMediaItem[]) => {
    if (targets.length === 0 || busy) return;
    setBusy(true);
    setBanner(null);
    const res = await window.museApi.downloadCapturedMedia(
      accountId,
      targets.map((t) => ({
        url: t.url,
        referer: t.referer,
        filename: t.filename,
        mimeType: t.mimeType,
        sizeBytes: t.sizeBytes,
      })),
    );
    setBusy(false);

    if (!res.ok) {
      setBanner({ kind: 'err', text: res.error || '发起保存/下载失败' });
      return;
    }

    setQueuedIds((prev) => {
      const next = new Set(prev);
      for (const t of targets) next.add(t.id);
      return next;
    });
    const allBlob = targets.every((t) => t.sourceKind === 'blob' || t.url.startsWith('blob:'));
    setBanner({
      kind: 'ok',
      text: allBlob
        ? `已将 ${res.started} 个资源从本地内存秒存归档到素材画廊`
        : `已发起 ${res.started} 个保存/8 线程下载任务，完成后自动归档到素材画廊`,
    });
  };

  const handleClear = async () => {
    await window.museApi.clearCapturedMedia(accountId);
    setQueuedIds(new Set());
    setSelectedIds(new Set());
    setBanner(null);
    onCleared();
  };

  const batchTargets = selectedFiltered.length > 0 ? selectedFiltered : filteredItems;

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/25 backdrop-blur-[2px] flex justify-end p-3 app-no-drag"
      onClick={onClose}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="drawer-fluid-enter w-full max-w-[476px] h-full sheet-bento flex flex-col overflow-hidden text-[#111216]"
      >
        {/* Pastel Lavender Header */}
        <div className="px-5 py-4 bg-[#E5E0FE] flex items-start justify-between gap-3">
          <div className="min-w-0">
            <h2 className="font-display text-[16px] font-semibold text-[#111216] flex items-center gap-1.5">
              <Radar className="w-4 h-4 text-[#473399]" />
              抓资源 · 本地秒存 & 8 线程下载
            </h2>
            <div className="flex items-center gap-1.5 mt-1.5 flex-wrap">
              <span className="px-2.5 py-0.5 rounded-full bg-white/85 text-[#111216] text-[11px] font-semibold">
                {accountName}
              </span>
              <span
                className={`px-2.5 py-0.5 rounded-full text-[11px] font-medium truncate max-w-[240px] ${
                  downloadProxyNodeName
                    ? 'bg-[#D2F6E1] text-[#0C6E43]'
                    : 'bg-white/70 text-[#473399]'
                }`}
                title={
                  downloadProxyNodeName
                    ? `网络下载走专用节点：${downloadProxyNodeName}`
                    : '网络下载走当前账号独立代理'
                }
              >
                {downloadProxyNodeName
                  ? `专用下载节点：${downloadProxyNodeName}`
                  : '网络下载走当前账号代理'}
              </span>
            </div>
          </div>
          <button
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#111216] flex items-center justify-center shrink-0 transition"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        {/* Filter Pills + Precision Toggle + Batch Actions */}
        <div className="px-4 pt-3 pb-2.5 bg-[#FAF8F5] border-b border-black/[0.05] space-y-2.5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 flex-wrap">
              {(
                [
                  ['all', `全部 ${counts.all}`],
                  ['video', `视频 ${counts.video}`],
                  ['image', `图片 ${counts.image}`],
                  ['other', `其他 ${counts.other}`],
                ] as Array<[FilterKind, string]>
              ).map(([key, label]) => (
                <button
                  key={key}
                  onClick={() => setFilter(key)}
                  className={`h-7 px-3 rounded-full text-[11.5px] font-semibold transition ${
                    filter === key
                      ? 'bg-[#111216] text-white'
                      : 'bg-white hover:bg-[#EFEAE4] text-[#4c4f5a]'
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>

            <button
              disabled={scanning}
              onClick={() => void runPageScan()}
              className="h-7 px-2.5 rounded-full bg-white hover:bg-[#EFEAE4] text-[#111216] text-[11.5px] font-medium flex items-center gap-1 shrink-0 transition disabled:opacity-50"
              title="立即重新扫描当前打开网页中的所有图片、视频与缓存资源"
            >
              <RefreshCw className={`w-3 h-3 ${scanning ? 'animate-spin' : ''}`} />
              {scanning ? '扫描中' : '重新扫描'}
            </button>
          </div>

          {secondaryCount > 0 && (
            <div className="flex items-center justify-between gap-2 text-[11.5px]">
              <span className="text-[#6e717c]">
                {showSecondary
                  ? `已展开全部媒体（含 ${secondaryCount} 张小图/视频预览帧）`
                  : `已精准隐藏 ${secondaryCount} 张小图/视频预览帧`}
              </span>
              <button
                onClick={() => setShowSecondary((v) => !v)}
                className={`h-6 px-2.5 rounded-full flex items-center gap-1 font-semibold transition shrink-0 ${
                  showSecondary
                    ? 'bg-[#FEF1C3] text-[#7A4D04]'
                    : 'bg-white hover:bg-[#EFEAE4] text-[#4c4f5a]'
                }`}
              >
                <Filter className="w-3 h-3" />
                {showSecondary ? '仅看精选成品' : `含小图 (${secondaryCount})`}
              </button>
            </div>
          )}

          <div className="flex items-center gap-2">
            {filteredItems.length > 0 && (
              <button
                onClick={toggleSelectAllFiltered}
                className="btn-oat-pill h-9 px-3 rounded-full text-[11.5px] font-medium shrink-0"
              >
                {filteredItems.every((i) => selectedIds.has(i.id)) ? '取消' : '全选'}
              </button>
            )}
            <button
              disabled={batchTargets.length === 0 || busy}
              onClick={() => void triggerDownload(batchTargets)}
              className="btn-ink-pill flex-1 h-9 px-4 rounded-full text-[12px] font-semibold flex items-center justify-center gap-1.5 disabled:opacity-35"
            >
              <Zap className="w-3.5 h-3.5" />
              {selectedFiltered.length > 0
                ? `保存选中 (${selectedFiltered.length})`
                : `一键全部保存归档 (${filteredItems.length})`}
            </button>
            <button
              disabled={items.length === 0}
              onClick={() => void handleClear()}
              className="btn-oat-pill h-9 px-3 rounded-full text-[12px] font-medium flex items-center gap-1 disabled:opacity-35 shrink-0"
              title="清空当前账号已捕获列表"
            >
              <Trash2 className="w-3.5 h-3.5" /> 清空
            </button>
          </div>

          {banner && (
            <div
              {...bannerHoverHandlers}
              className={`px-3.5 py-2 rounded-[14px] text-[11.5px] font-medium flex items-center justify-between gap-2 ${
                banner.kind === 'ok'
                  ? 'bg-[#D2F6E1] text-[#0A5C38]'
                  : 'bg-[#FBDCE4] text-[#9E1C44]'
              }`}
            >
              <span className="leading-snug">{banner.text}</span>
              <div className="flex items-center gap-1.5 shrink-0">
                {banner.kind === 'ok' && onOpenDownloads && (
                  <button
                    onClick={() => {
                      onClose();
                      onOpenDownloads();
                    }}
                    className="px-2.5 py-1 rounded-full bg-white text-[#111216] text-[11px] font-semibold"
                  >
                    看进度
                  </button>
                )}
                <button
                  onClick={() => setBanner(null)}
                  className="opacity-65 hover:opacity-100 p-0.5"
                  title="关闭提示"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Captured Resource Cards */}
        <div className="flex-1 overflow-y-auto p-3 space-y-2 bg-[#FAF8F5]">
          {scanning && filteredItems.length === 0 ? (
            <div className="rounded-[22px] bg-white p-8 text-center space-y-2 mt-4 mx-1 shadow-2xs">
              <Loader2 className="w-5 h-5 animate-spin text-[#473399] mx-auto" />
              <div className="text-[12.5px] font-medium text-[#4c4f5a]">
                正在扫描当前页面中的成品图片与视频...
              </div>
            </div>
          ) : filteredItems.length === 0 ? (
            <div className="rounded-[22px] bg-white p-6 text-center space-y-3 mt-4 mx-1 shadow-2xs">
              <div className="w-11 h-11 rounded-full bg-[#E5E0FE] text-[#473399] mx-auto flex items-center justify-center">
                <Radar className="w-5 h-5" />
              </div>
              <div className="text-[13.5px] font-semibold text-[#111216]">
                {primaryItems.length === 0 && secondaryCount > 0 && !showSecondary
                  ? `当前页暂无高清成品（已过滤 ${secondaryCount} 张小图/预览帧）`
                  : items.length === 0
                    ? '当前页暂未发现已加载的成品媒体'
                    : '该分类下暂无资源'}
              </div>
              <p className="text-[12px] text-[#6e717c] leading-relaxed">
                默认只保留高清成片与完整大图，已自动排除 Muse 吉祥物动画和重复缩略图。如果视频还没播放，先在对话里点一下播放再点「重新扫描」即可秒存。
              </p>
              {secondaryCount > 0 && !showSecondary && (
                <button
                  onClick={() => setShowSecondary(true)}
                  className="btn-oat-pill px-4 py-1.5 rounded-full text-[12px] font-semibold"
                >
                  查看被过滤的 {secondaryCount} 张小图/预览帧
                </button>
              )}
            </div>
          ) : (
            filteredItems.map((item) => {
              const queued = queuedIds.has(item.id);
              const checked = selectedIds.has(item.id);
              const isBlob = item.sourceKind === 'blob' || item.url.startsWith('blob:');
              const isSecondary = item.precisionTier === 'secondary';
              return (
                <div
                  key={item.id}
                  className={`p-3 rounded-[20px] bg-white flex items-center gap-2.5 shadow-2xs transition ${
                    checked ? 'ring-2 ring-[#111216]' : ''
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => toggleSelect(item.id)}
                    className={`w-5 h-5 rounded-full flex items-center justify-center shrink-0 transition ${
                      checked
                        ? 'bg-[#111216] text-white'
                        : 'bg-[#F5F1ED] hover:bg-[#E7E0D7] text-transparent'
                    }`}
                    title={checked ? '取消勾选' : '勾选此项'}
                  >
                    <Check className="w-3 h-3 stroke-[3]" />
                  </button>

                  {renderMediaThumb(item)}

                  <div className="min-w-0 flex-1">
                    <div
                      className="text-[12.5px] font-semibold text-[#111216] truncate"
                      title={item.filename}
                    >
                      {item.filename}
                    </div>
                    <div className="text-[11px] text-[#7c7e89] mt-0.5 flex items-center gap-1.5 flex-wrap tabular-nums">
                      <span
                        className={`inline-flex items-center gap-0.5 px-1.5 py-0.2 rounded-full text-[10px] font-semibold ${
                          isBlob
                            ? 'bg-[#D2F6E1] text-[#0C6E43]'
                            : 'bg-[#E5E0FE] text-[#473399]'
                        }`}
                      >
                        {isBlob ? (
                          <>
                            <Sparkles className="w-2.5 h-2.5" /> 本地秒存
                          </>
                        ) : (
                          <>
                            <Zap className="w-2.5 h-2.5" /> 8线程
                          </>
                        )}
                      </span>
                      {isSecondary && (
                        <span className="px-1.5 py-0.2 rounded-full bg-[#FEF1C3] text-[#7A4D04] text-[10px] font-semibold">
                          小图/预览
                        </span>
                      )}
                      {item.sizeBytes > 0 && (
                        <span className="font-medium text-[#4c4f5a]">
                          {formatBytes(item.sizeBytes)}
                        </span>
                      )}
                      {item.width && item.height && (
                        <span>
                          {item.width}×{item.height}
                        </span>
                      )}
                      {item.durationSec && <span>{item.durationSec}s</span>}
                      {!isBlob && (
                        <span className="truncate max-w-[110px]" title={item.url}>
                          {extractHost(item.url)}
                        </span>
                      )}
                    </div>
                  </div>

                  <button
                    disabled={busy}
                    onClick={() => void triggerDownload([item])}
                    className={`h-8 px-3 rounded-full text-[11.5px] font-semibold flex items-center gap-1 shrink-0 transition ${
                      queued
                        ? 'bg-[#D2F6E1] text-[#0C6E43] hover:bg-[#c1f0d5]'
                        : 'bg-[#111216] hover:bg-[#2a2c34] text-white'
                    }`}
                  >
                    {queued ? (
                      <>
                        <Check className="w-3.5 h-3.5" /> 已保存
                      </>
                    ) : (
                      <>
                        <Download className="w-3.5 h-3.5" />
                        {isBlob ? '秒存归档' : '8线程下载'}
                      </>
                    )}
                  </button>
                </div>
              );
            })
          )}
        </div>
      </div>
    </div>
  );
};
