import { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ChevronLeft,
  ChevronRight,
  Copy,
  Eye,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Maximize2,
  Music,
  Paperclip,
  Pause,
  Play,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react';

export type PreviewMediaKind = 'image' | 'video' | 'audio';

export interface ProjectPreviewItem {
  path: string;
  name: string;
  kind: PreviewMediaKind;
  badge?: string;
  versionKey?: string | number;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|avif)$/i;
const VIDEO_EXT_RE = /\.(mp4|webm|mov|mkv)$/i;
const AUDIO_EXT_RE = /\.(wav|mp3|m4a|ogg|flac|aac)$/i;
const AUDIO_RATES = [1, 1.25, 1.5, 2] as const;

export function detectPreviewMediaKind(filePath: string): PreviewMediaKind | null {
  if (IMAGE_EXT_RE.test(filePath)) return 'image';
  if (VIDEO_EXT_RE.test(filePath)) return 'video';
  if (AUDIO_EXT_RE.test(filePath)) return 'audio';
  return null;
}

export function fileBaseName(filePath: string): string {
  const normalized = filePath.replace(/\\/g, '/');
  return normalized.split('/').pop() || filePath;
}

export function fileExtBadge(filePath: string): string {
  const base = fileBaseName(filePath);
  const idx = base.lastIndexOf('.');
  return idx > 0 ? base.slice(idx + 1).toUpperCase() : '';
}

export function formatMediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const hrs = Math.floor(total / 3600);
  const mins = Math.floor((total % 3600) / 60);
  const secs = total % 60;
  if (hrs > 0) {
    return `${hrs}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
  }
  return `${mins}:${String(secs).padStart(2, '0')}`;
}

export function joinProjectPath(baseDir: string | undefined, filePath: string): string {
  if (!baseDir || filePath.startsWith('/')) return filePath;
  const cleanBase = baseDir.replace(/\/+$/, '');
  const cleanRel = filePath.replace(/^\.\//, '');
  return `${cleanBase}/${cleanRel}`;
}

export function projectMediaUrl(filePath: string, versionKey?: string | number): string {
  const params = new URLSearchParams({ path: filePath });
  if (versionKey !== undefined && versionKey !== '') {
    params.set('v', String(versionKey));
  }
  return `muse-media://project?${params.toString()}`;
}

export function ProjectFileChip({
  path,
  missing,
  versionKey,
  onPreview,
}: {
  path: string;
  missing?: boolean;
  versionKey?: string | number;
  onPreview?: (path: string) => void;
}) {
  const [thumbFailed, setThumbFailed] = useState(false);
  const name = fileBaseName(path);
  const kind = missing ? null : detectPreviewMediaKind(path);

  useEffect(() => {
    setThumbFailed(false);
  }, [path, versionKey]);

  if (missing) {
    return (
      <button type="button" className="project-file" title={path} disabled>
        <AlertTriangle size={13} />
        <span className="truncate">{name}</span>
        <span>已移动或缺失</span>
      </button>
    );
  }

  if (kind && onPreview) {
    return (
      <span className="project-file-group">
        <button
          type="button"
          className="project-file-main"
          title={`点击直接预览 · ${path}`}
          onClick={() => onPreview(path)}
        >
          {kind === 'image' && !thumbFailed ? (
            <img
              src={projectMediaUrl(path, versionKey)}
              alt=""
              loading="lazy"
              onError={() => setThumbFailed(true)}
              className="w-[20px] h-[20px] rounded-[6px] object-cover shrink-0 bg-[#ECEAF9]"
            />
          ) : kind === 'video' ? (
            <Film size={13} className="text-[#6255BF]" />
          ) : kind === 'audio' ? (
            <Music size={13} className="text-[#0E7D67]" />
          ) : (
            <ImageIcon size={13} className="text-[#6255BF]" />
          )}
          <span className="truncate max-w-[210px]">{name}</span>
          <Eye size={12} className="opacity-65 shrink-0" />
        </button>
        <button
          type="button"
          className="project-file-dir"
          title={`在 Finder 中打开目录 · ${path}`}
          aria-label={`在 Finder 中定位 ${name}`}
          onClick={(e) => {
            e.stopPropagation();
            void window.museApi.revealAssetInFinder(path);
          }}
        >
          <FolderOpen size={12} />
        </button>
      </span>
    );
  }

  return (
    <button
      type="button"
      className="project-file"
      title={`在 Finder 中打开 · ${path}`}
      onClick={() => void window.museApi.revealAssetInFinder(path)}
    >
      <Paperclip size={13} />
      <span className="truncate max-w-[240px]">{name}</span>
      <FolderOpen size={12} className="opacity-70" />
    </button>
  );
}

function InlineAudioCard({
  path,
  url,
  name,
  onCopyPath,
}: {
  path: string;
  url: string;
  name: string;
  onCopyPath?: (path: string) => void;
}) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [loadErr, setLoadErr] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [muted, setMuted] = useState(false);
  const [currentTime, setCurrentTime] = useState(0);
  const [duration, setDuration] = useState(0);
  const [rateIdx, setRateIdx] = useState(0);
  const ext = fileExtBadge(path);

  useEffect(() => {
    setLoadErr(false);
    setPlaying(false);
    setMuted(false);
    setCurrentTime(0);
    setDuration(0);
    setRateIdx(0);
    const el = audioRef.current;
    if (el) {
      el.pause();
      el.muted = false;
      el.playbackRate = 1;
    }
  }, [url]);

  const togglePlay = () => {
    const el = audioRef.current;
    if (!el || loadErr) return;
    if (el.paused) {
      void el.play().catch(() => setLoadErr(true));
    } else {
      el.pause();
    }
  };

  const toggleMute = () => {
    const el = audioRef.current;
    if (!el) return;
    const next = !muted;
    el.muted = next;
    setMuted(next);
  };

  const cycleRate = () => {
    const nextIdx = (rateIdx + 1) % AUDIO_RATES.length;
    setRateIdx(nextIdx);
    if (audioRef.current) {
      audioRef.current.playbackRate = AUDIO_RATES[nextIdx];
    }
  };

  const seek = (nextTime: number) => {
    const el = audioRef.current;
    if (!el || !Number.isFinite(nextTime)) return;
    el.currentTime = nextTime;
    setCurrentTime(nextTime);
  };

  const pct = duration > 0 ? Math.min(100, Math.max(0, (currentTime / duration) * 100)) : 0;

  return (
    <div className="project-media-card project-media-card--audio">
      <audio
        ref={audioRef}
        key={url}
        src={url}
        preload="metadata"
        onLoadedMetadata={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onDurationChange={(e) => {
          const d = e.currentTarget.duration;
          if (Number.isFinite(d) && d > 0) setDuration(d);
        }}
        onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
        onPlay={() => setPlaying(true)}
        onPause={() => setPlaying(false)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          setLoadErr(true);
        }}
      />

      <div className="flex items-center gap-2 flex-wrap">
        <span className="w-7 h-7 rounded-[10px] bg-[#2BBFA3]/16 text-[#0E735F] inline-flex items-center justify-center shrink-0">
          <Music size={14} />
        </span>
        <div className="min-w-0 flex-1 flex items-center gap-1.5">
          <span className="text-[12.5px] font-bold text-[#1A1B2E] truncate" title={path}>
            {name}
          </span>
          {ext && <span className="project-media-badge is-audio shrink-0">{ext}</span>}
        </div>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="project-media-action"
            onClick={() => void window.museApi.revealAssetInFinder(path)}
          >
            <FolderOpen size={12} />
            打开目录
          </button>
          {onCopyPath && (
            <button
              type="button"
              className="project-media-action !px-2"
              title="复制完整路径"
              aria-label="复制完整路径"
              onClick={() => onCopyPath(path)}
            >
              <Copy size={12} />
            </button>
          )}
        </div>
      </div>

      {loadErr ? (
        <div className="mt-2.5 px-3 py-2 rounded-[11px] bg-[#FFF4DF] text-[#845208] text-[11.5px] flex items-center gap-2">
          <AlertTriangle size={13} className="shrink-0" />
          <span>音频暂无法内联解码，可点击右上角「打开目录」在本地播放</span>
        </div>
      ) : (
        <div className="mt-2.5 flex items-center gap-2.5 rounded-[13px] bg-white/92 border border-[#117561]/10 px-2.5 py-2">
          <button
            type="button"
            onClick={togglePlay}
            aria-label={playing ? '暂停播放' : '播放音频'}
            className="w-8 h-8 rounded-full bg-[#117561] hover:bg-[#0D5E4E] text-white inline-flex items-center justify-center shrink-0 shadow-xs transition cursor-pointer"
          >
            {playing ? <Pause size={13} /> : <Play size={13} className="ml-0.5 fill-current" />}
          </button>

          <span className="text-[11px] font-semibold text-[#494E69] tabular-nums shrink-0 min-w-[34px]">
            {formatMediaDuration(currentTime)}
          </span>

          <input
            type="range"
            aria-label="音频播放进度"
            className="project-audio-range flex-1 min-w-0"
            min={0}
            max={duration || 0}
            step={0.05}
            value={Math.min(currentTime, duration || 0)}
            disabled={duration <= 0}
            style={{
              background: `linear-gradient(90deg, #16977E ${pct}%, #E5E8F2 ${pct}%)`,
            }}
            onChange={(e) => seek(Number(e.target.value))}
          />

          <span className="text-[11px] font-semibold text-[#7A809C] tabular-nums shrink-0 min-w-[34px] text-right">
            {duration > 0 ? formatMediaDuration(duration) : '--:--'}
          </span>

          <button
            type="button"
            onClick={cycleRate}
            title="切换播放倍速"
            className="h-6 px-2 rounded-full bg-[#F3F2FC] hover:bg-[#E7E3FF] text-[#594AE0] text-[10.5px] font-extrabold tabular-nums shrink-0 transition cursor-pointer"
          >
            {AUDIO_RATES[rateIdx]}×
          </button>

          <button
            type="button"
            onClick={toggleMute}
            aria-label={muted ? '取消静音' : '静音'}
            className="w-6 h-6 rounded-full hover:bg-[#F3F2FC] text-[#595F7D] hover:text-[#1A1B2E] inline-flex items-center justify-center shrink-0 transition cursor-pointer"
          >
            {muted ? <VolumeX size={13} /> : <Volume2 size={13} />}
          </button>
        </div>
      )}
    </div>
  );
}

function InlineImageCard({
  path,
  url,
  name,
  onPreview,
  onCopyPath,
}: {
  path: string;
  url: string;
  name: string;
  onPreview: (path: string) => void;
  onCopyPath?: (path: string) => void;
}) {
  const [loadErr, setLoadErr] = useState(false);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const ext = fileExtBadge(path);

  useEffect(() => {
    setLoadErr(false);
    setDims(null);
  }, [url]);

  const ratioLabel = dims
    ? dims.h > dims.w * 1.05
      ? '竖图'
      : dims.w > dims.h * 1.05
        ? '横图'
        : '方图'
    : '';

  return (
    <div className="project-media-card project-media-card--split">
      {loadErr ? (
        <div className="w-[120px] h-[96px] rounded-[11px] bg-[#F7F6FD] text-[#845208] text-[11px] flex flex-col items-center justify-center gap-1 px-2 text-center shrink-0">
          <AlertTriangle size={15} />
          <span>预览失败</span>
        </div>
      ) : (
        <button
          type="button"
          className="group relative shrink-0 rounded-[11px] overflow-hidden bg-[#F2F1FA] ring-1 ring-[#1A1B2E]/[0.07] cursor-zoom-in self-start"
          title="点击全屏放大预览"
          onClick={() => onPreview(path)}
        >
          <img
            src={url}
            alt={name}
            onLoad={(e) => {
              const { naturalWidth: w, naturalHeight: h } = e.currentTarget;
              if (w > 0 && h > 0) setDims({ w, h });
            }}
            onError={() => setLoadErr(true)}
            className="block max-h-[188px] max-w-[240px] w-auto h-auto object-contain transition-transform duration-300 group-hover:scale-[1.02]"
          />
          <span className="absolute bottom-2 right-2 inline-flex items-center gap-1 rounded-full bg-black/58 backdrop-blur-sm px-2 py-0.5 text-[10.5px] font-semibold text-white opacity-0 group-hover:opacity-100 transition">
            <Maximize2 size={10} />
            放大
          </span>
        </button>
      )}

      <div className="min-w-[180px] flex-1 flex flex-col justify-between gap-3 py-0.5">
        <div className="space-y-1.5 min-w-0">
          <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-semibold text-[#656988]">
            <span className="project-media-badge">
              <ImageIcon size={11} />
              {ext || 'IMAGE'}
            </span>
            {dims && (
              <span className="tabular-nums">
                {dims.w} × {dims.h}
              </span>
            )}
            {ratioLabel && <span>· {ratioLabel}</span>}
          </div>
          <div className="text-[12.5px] font-bold text-[#1A1B2E] break-all leading-snug select-text" title={path}>
            {name}
          </div>
        </div>

        <div className="flex items-center gap-1.5 flex-wrap">
          <button type="button" className="project-media-action" onClick={() => onPreview(path)}>
            <Maximize2 size={12} />
            放大预览
          </button>
          <button
            type="button"
            className="project-media-action"
            onClick={() => void window.museApi.revealAssetInFinder(path)}
          >
            <FolderOpen size={12} />
            打开目录
          </button>
          {onCopyPath && (
            <button
              type="button"
              className="project-media-action !px-2"
              title="复制完整路径"
              aria-label="复制完整路径"
              onClick={() => onCopyPath(path)}
            >
              <Copy size={12} />
            </button>
          )}
        </div>
      </div>
    </div>
  );
}

function InlineVideoCard({
  path,
  url,
  name,
  onPreview,
  onCopyPath,
}: {
  path: string;
  url: string;
  name: string;
  onPreview: (path: string) => void;
  onCopyPath?: (path: string) => void;
}) {
  const [loadErr, setLoadErr] = useState(false);
  const [meta, setMeta] = useState<{ w: number; h: number; duration: number } | null>(null);
  const ext = fileExtBadge(path);

  useEffect(() => {
    setLoadErr(false);
    setMeta(null);
  }, [url]);

  const isPortrait = meta ? meta.h > meta.w * 1.05 : false;
  const metaSummary = [
    meta && meta.w > 0 && meta.h > 0 ? `${meta.w} × ${meta.h}` : '',
    meta && meta.duration > 0 ? formatMediaDuration(meta.duration) : '',
    meta ? (isPortrait ? '竖屏' : meta.w > meta.h * 1.05 ? '横屏' : '方形') : '',
  ]
    .filter(Boolean)
    .join(' · ');

  const actions = (
    <div className="flex items-center gap-1.5 flex-wrap">
      <button type="button" className="project-media-action" onClick={() => onPreview(path)}>
        <Maximize2 size={12} />
        放大预览
      </button>
      <button
        type="button"
        className="project-media-action"
        onClick={() => void window.museApi.revealAssetInFinder(path)}
      >
        <FolderOpen size={12} />
        打开目录
      </button>
      {onCopyPath && (
        <button
          type="button"
          className="project-media-action !px-2"
          title="复制完整路径"
          aria-label="复制完整路径"
          onClick={() => onCopyPath(path)}
        >
          <Copy size={12} />
        </button>
      )}
    </div>
  );

  if (loadErr) {
    return (
      <div className="project-media-card px-3.5 py-3 flex items-center justify-between gap-3 flex-wrap">
        <div className="flex items-center gap-2 text-[12px] text-[#845208] min-w-0">
          <AlertTriangle size={14} className="shrink-0" />
          <span className="truncate" title={path}>
            {name} · 预览加载失败
          </span>
        </div>
        {actions}
      </div>
    );
  }

  return (
    <div
      className={
        isPortrait
          ? 'project-media-card project-media-card--split'
          : 'project-media-card project-media-card--video-landscape'
      }
    >
      <div
        className={
          isPortrait
            ? 'w-[216px] shrink-0 rounded-[11px] overflow-hidden bg-[#141519] ring-1 ring-black/10 self-start'
            : 'bg-[#141519]'
        }
      >
        <video
          key={url}
          src={url}
          controls
          preload="metadata"
          onLoadedMetadata={(e) => {
            const el = e.currentTarget;
            setMeta({
              w: el.videoWidth,
              h: el.videoHeight,
              duration: Number.isFinite(el.duration) ? el.duration : 0,
            });
          }}
          onError={() => setLoadErr(true)}
          className={
            isPortrait
              ? 'w-full max-h-[250px] block object-contain'
              : 'w-full max-h-[248px] block object-contain'
          }
        />
      </div>

      {isPortrait ? (
        <div className="min-w-[180px] flex-1 flex flex-col justify-between gap-3 py-0.5">
          <div className="space-y-1.5 min-w-0">
            <div className="flex items-center gap-1.5 flex-wrap text-[11px] font-semibold text-[#656988]">
              <span className="project-media-badge">
                <Film size={11} />
                {ext || 'VIDEO'}
              </span>
              {metaSummary && <span className="tabular-nums">{metaSummary}</span>}
            </div>
            <div className="text-[12.5px] font-bold text-[#1A1B2E] break-all leading-snug select-text" title={path}>
              {name}
            </div>
          </div>
          {actions}
        </div>
      ) : (
        <div className="px-3 py-2 bg-white/95 border-t border-[#1A1B2E]/[0.06] flex items-center gap-2 flex-wrap">
          <div className="inline-flex items-center gap-1.5 min-w-0 flex-1">
            <span className="project-media-badge shrink-0">
              <Film size={11} />
              {ext || 'VIDEO'}
            </span>
            <span className="text-[12px] font-bold text-[#1A1B2E] truncate" title={path}>
              {name}
            </span>
            {metaSummary && (
              <span className="text-[11px] font-semibold text-[#7A809C] tabular-nums shrink-0">
                {metaSummary}
              </span>
            )}
          </div>
          {actions}
        </div>
      )}
    </div>
  );
}

export function ProjectMediaCard({
  path,
  missing,
  versionKey,
  onPreview,
  onCopyPath,
}: {
  path: string;
  missing?: boolean;
  versionKey?: string | number;
  onPreview: (path: string) => void;
  onCopyPath?: (path: string) => void;
}) {
  const name = fileBaseName(path);
  const kind = missing ? null : detectPreviewMediaKind(path);

  if (!kind || missing) {
    return <ProjectFileChip path={path} missing={missing} versionKey={versionKey} onPreview={onPreview} />;
  }

  const url = projectMediaUrl(path, versionKey);

  if (kind === 'audio') {
    return <InlineAudioCard path={path} url={url} name={name} onCopyPath={onCopyPath} />;
  }
  if (kind === 'image') {
    return (
      <InlineImageCard
        path={path}
        url={url}
        name={name}
        onPreview={onPreview}
        onCopyPath={onCopyPath}
      />
    );
  }
  return (
    <InlineVideoCard
      path={path}
      url={url}
      name={name}
      onPreview={onPreview}
      onCopyPath={onCopyPath}
    />
  );
}

export function ProjectMediaLightbox({
  items,
  activePath,
  onSelect,
  onClose,
  onCopyPath,
}: {
  items: ProjectPreviewItem[];
  activePath: string;
  onSelect: (path: string) => void;
  onClose: () => void;
  onCopyPath?: (path: string) => void;
}) {
  const [loadErr, setLoadErr] = useState(false);
  const currentIndex = Math.max(0, items.findIndex((it) => it.path === activePath));
  const item = items[currentIndex];

  useEffect(() => {
    setLoadErr(false);
  }, [item?.path, item?.versionKey]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
        return;
      }
      if (items.length <= 1) return;
      const tag = (e.target as HTMLElement | null)?.tagName?.toLowerCase();
      if (tag === 'video' || tag === 'audio' || tag === 'input' || tag === 'textarea') return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        const prev = (currentIndex - 1 + items.length) % items.length;
        onSelect(items[prev].path);
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        const next = (currentIndex + 1) % items.length;
        onSelect(items[next].path);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [currentIndex, items, onClose, onSelect]);

  if (!item) return null;

  const url = projectMediaUrl(item.path, item.versionKey);
  const goPrev = () => onSelect(items[(currentIndex - 1 + items.length) % items.length].path);
  const goNext = () => onSelect(items[(currentIndex + 1) % items.length].path);

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/52 backdrop-blur-md flex items-center justify-center p-6 app-no-drag"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label={`预览 ${item.name}`}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="lightbox-cinema-enter w-full max-w-5xl sheet-bento overflow-hidden flex flex-col max-h-[90vh]"
      >
        <div className="px-5 py-3.5 bg-[#F4F3FB] border-b border-white flex items-center justify-between gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2 min-w-0">
              {item.badge && (
                <span className="shrink-0 rounded-full bg-[#6E5FF2]/12 text-[#594AE0] px-2.5 py-0.5 text-[11px] font-bold">
                  {item.badge}
                </span>
              )}
              {items.length > 1 && (
                <span className="shrink-0 text-[11px] font-bold text-[#6C7290] tabular-nums">
                  {currentIndex + 1} / {items.length}
                </span>
              )}
              <span className="font-display text-[15px] font-bold text-[#1A1B2E] truncate" title={item.name}>
                {item.name}
              </span>
            </div>
            <div className="text-[11px] text-[#6C7290] truncate mt-0.5 select-text" title={item.path}>
              {item.path}
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {onCopyPath && (
              <button
                type="button"
                onClick={() => onCopyPath(item.path)}
                className="project-pill !h-8 !px-3 !text-[11.5px]"
              >
                <Copy size={13} />
                复制路径
              </button>
            )}
            <button
              type="button"
              onClick={() => void window.museApi.revealAssetInFinder(item.path)}
              className="project-pill btn-iris-pill !h-8 !px-3.5 !text-[11.5px]"
            >
              <FolderOpen size={13} />
              打开目录
            </button>
            <button
              type="button"
              aria-label="关闭预览"
              onClick={onClose}
              className="project-icon"
            >
              <X size={15} />
            </button>
          </div>
        </div>

        <div className="relative bg-[#141519] flex items-center justify-center p-5 min-h-[360px] flex-1 min-h-0 overflow-hidden">
          {items.length > 1 && (
            <>
              <button
                type="button"
                aria-label="上一个资源"
                onClick={goPrev}
                className="absolute left-3.5 top-1/2 -translate-y-1/2 z-10 w-10 h-10 rounded-full bg-white/14 hover:bg-white/26 text-white backdrop-blur-md flex items-center justify-center transition cursor-pointer"
              >
                <ChevronLeft size={20} />
              </button>
              <button
                type="button"
                aria-label="下一个资源"
                onClick={goNext}
                className="absolute right-3.5 top-1/2 -translate-y-1/2 z-10 w-10 h-10 rounded-full bg-white/14 hover:bg-white/26 text-white backdrop-blur-md flex items-center justify-center transition cursor-pointer"
              >
                <ChevronRight size={20} />
              </button>
            </>
          )}

          {loadErr ? (
            <div className="text-center text-white/85 space-y-3 max-w-sm">
              <AlertTriangle className="w-8 h-8 mx-auto text-[#F5B041]" />
              <div className="text-[13px] font-semibold">无法直接预览该文件</div>
              <p className="text-[11.5px] text-white/60">
                文件可能已移动、格式不被浏览器解码，或不在已接入项目目录内。
              </p>
              <button
                type="button"
                onClick={() => void window.museApi.revealAssetInFinder(item.path)}
                className="inline-flex items-center gap-1.5 rounded-full bg-white text-[#1A1B2E] px-4 py-1.5 text-[12px] font-bold hover:bg-white/90 transition cursor-pointer"
              >
                <FolderOpen size={13} />
                在 Finder 中查看
              </button>
            </div>
          ) : item.kind === 'video' ? (
            <video
              key={url}
              src={url}
              controls
              autoPlay
              onError={() => setLoadErr(true)}
              className="max-h-[68vh] max-w-full rounded-2xl shadow-2xl"
            />
          ) : item.kind === 'image' ? (
            <img
              key={url}
              src={url}
              alt={item.name}
              onError={() => setLoadErr(true)}
              className="max-h-[68vh] max-w-full object-contain rounded-2xl select-none shadow-2xl"
            />
          ) : (
            <div className="w-full max-w-lg rounded-[26px] bg-white/10 border border-white/15 backdrop-blur-xl p-7 text-white space-y-5 text-center shadow-2xl">
              <div className="w-16 h-16 mx-auto rounded-[20px] bg-gradient-to-br from-[#7465F7] to-[#2BBFA3] flex items-center justify-center shadow-lg">
                <Music className="w-8 h-8 text-white" />
              </div>
              <div className="space-y-1">
                <div className="font-display text-[16px] font-bold truncate" title={item.name}>
                  {item.name}
                </div>
                {item.badge && <div className="text-[11.5px] text-white/65">{item.badge}</div>}
              </div>
              <audio
                key={url}
                src={url}
                controls
                autoPlay
                onError={() => setLoadErr(true)}
                className="w-full"
              />
            </div>
          )}
        </div>

        {items.length > 1 && (
          <div className="px-4 py-2.5 bg-[#F8F7FC] border-t border-white flex items-center gap-2 overflow-x-auto">
            {items.map((it) => {
              const active = it.path === item.path;
              return (
                <button
                  key={it.path}
                  type="button"
                  onClick={() => onSelect(it.path)}
                  className={`shrink-0 inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-[11.5px] font-bold transition cursor-pointer ${
                    active
                      ? 'bg-[#6E5FF2] text-white shadow-xs'
                      : 'bg-white text-[#555B78] hover:text-[#594AE0] border border-[#6E5FF2]/12'
                  }`}
                  title={it.path}
                >
                  {it.kind === 'video' ? (
                    <Film size={12} />
                  ) : it.kind === 'audio' ? (
                    <Music size={12} />
                  ) : (
                    <ImageIcon size={12} />
                  )}
                  <span className="max-w-[160px] truncate">{it.name}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
