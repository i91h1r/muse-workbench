import { useEffect, useState } from 'react';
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
  const [loadErr, setLoadErr] = useState(false);
  const name = fileBaseName(path);
  const kind = missing ? null : detectPreviewMediaKind(path);

  useEffect(() => {
    setLoadErr(false);
  }, [path, versionKey]);

  if (!kind || missing) {
    return <ProjectFileChip path={path} missing={missing} versionKey={versionKey} onPreview={onPreview} />;
  }

  const url = projectMediaUrl(path, versionKey);

  return (
    <div className="project-media-card">
      {loadErr ? (
        <div className="px-4 py-4 bg-[#F7F6FD] text-[#656988] text-[12px] flex items-center gap-2">
          <AlertTriangle size={14} className="text-[#BC730E] shrink-0" />
          <span>预览加载失败，可点击右侧「打开目录」在本地查看</span>
        </div>
      ) : kind === 'image' ? (
        <button
          type="button"
          className="group relative block w-full bg-[#141519]/92 cursor-zoom-in overflow-hidden"
          title="点击全屏放大预览"
          onClick={() => onPreview(path)}
        >
          <img
            src={url}
            alt={name}
            onError={() => setLoadErr(true)}
            className="max-h-56 w-full object-contain transition-transform duration-300 group-hover:scale-[1.015]"
          />
          <span className="absolute bottom-2.5 right-2.5 inline-flex items-center gap-1 rounded-full bg-black/60 backdrop-blur-sm px-2.5 py-1 text-[11px] font-semibold text-white opacity-0 group-hover:opacity-100 transition">
            <Maximize2 size={11} />
            放大预览
          </span>
        </button>
      ) : kind === 'video' ? (
        <div className="bg-[#141519]">
          <video
            key={url}
            src={url}
            controls
            preload="metadata"
            onError={() => setLoadErr(true)}
            className="max-h-60 w-full block"
          />
        </div>
      ) : (
        <div className="px-3.5 py-3 bg-gradient-to-r from-[#F5F4FE] via-white to-[#EBFAF6] space-y-2">
          <div className="flex items-center gap-2 text-[11.5px] font-bold text-[#0E735F]">
            <span className="w-6 h-6 rounded-full bg-[#2BBFA3]/18 text-[#0E735F] inline-flex items-center justify-center shrink-0">
              <Music size={13} />
            </span>
            <span className="truncate">{name}</span>
          </div>
          <audio
            key={url}
            src={url}
            controls
            preload="metadata"
            onError={() => setLoadErr(true)}
            className="w-full h-9"
          />
        </div>
      )}

      <div className="px-3 py-2 bg-white/95 border-t border-[#1A1B2E]/[0.06] flex items-center gap-2 flex-wrap">
        <span className="inline-flex items-center gap-1.5 min-w-0 flex-1 text-[11.5px] font-bold text-[#1A1B2E]">
          {kind === 'video' ? (
            <Film size={13} className="text-[#6255BF] shrink-0" />
          ) : kind === 'audio' ? (
            <Music size={13} className="text-[#0E7D67] shrink-0" />
          ) : (
            <ImageIcon size={13} className="text-[#6255BF] shrink-0" />
          )}
          <span className="truncate" title={path}>
            {name}
          </span>
        </span>
        <div className="flex items-center gap-1.5 shrink-0">
          <button
            type="button"
            className="project-media-action"
            onClick={() => onPreview(path)}
          >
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
