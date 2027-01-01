import React, { useMemo, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Copy,
  Download,
  Film,
  FolderOpen,
  Image as ImageIcon,
  Layers,
  LayoutGrid,
  List,
  Music,
  Play,
  RefreshCw,
  Search,
  Trash2,
  X,
} from 'lucide-react';
import type { AccountRecord, AssetRecord, ExportNamingMode, MediaType } from '../../../shared/types';
import emptyGalleryArtImg from '../assets/empty-gallery-art.jpg';
import { resolvePastelTheme } from '../utils/pastelPalette';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { ElasticTabStrip } from './ElasticTabStrip';
import { KineticCard } from './KineticCard';
import { MagneticButton } from './MagneticButton';
import { OdometerNumber } from './OdometerNumber';

function formatBytes(bytes: number): string {
  if (!bytes || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

interface AssetLibraryProps {
  assets: AssetRecord[];
  accounts: AccountRecord[];
  onRefresh: () => Promise<void>;
}

export const AssetLibrary: React.FC<AssetLibraryProps> = ({ assets, accounts, onRefresh }) => {
  const [viewMode, setViewMode] = useState<'grid' | 'list'>('grid');
  const [query, setQuery] = useState('');
  const [accountFilter, setAccountFilter] = useState('ALL');
  const [mediaFilter, setMediaFilter] = useState<MediaType | 'all'>('all');
  const [dateFilter, setDateFilter] = useState<'all' | 'today' | '7d'>('all');

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [previewAsset, setPreviewAsset] = useState<AssetRecord | null>(null);
  const [editingName, setEditingName] = useState('');
  const [editingNote, setEditingNote] = useState('');
  const [editingTags, setEditingTags] = useState('');

  const [showExportModal, setShowExportModal] = useState(false);
  const [showBatchDeleteModal, setShowBatchDeleteModal] = useState(false);
  const [exportNamingMode, setExportNamingMode] = useState<ExportNamingMode>('account_prefix');
  const [exportRemoveSource, setExportRemoveSource] = useState(true);
  const [deleteTarget, setDeleteTarget] = useState<AssetRecord | null>(null);
  const [deleteMoveToTrash, setDeleteMoveToTrash] = useState(true);
  const [notice, setNotice] = useState<{ kind: 'ok' | 'err'; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const noticeHoverHandlers = useAutoDismiss(
    Boolean(notice),
    () => setNotice(null),
    notice?.kind === 'err' ? 7000 : 4000,
    notice ? `${notice.kind}:${notice.text}` : null,
  );

  const accountMap = useMemo(() => {
    const map = new Map<string, { name: string; colorTag?: string; idx: number }>();
    accounts.forEach((a, idx) => map.set(a.id, { name: a.name, colorTag: a.colorTag, idx }));
    assets.forEach((a, i) => {
      if (!map.has(a.accountId)) {
        map.set(a.accountId, { name: `${a.accountNameSnapshot} (历史)`, idx: accounts.length + i });
      }
    });
    return map;
  }, [accounts, assets]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    const now = Date.now();
    const todayStr = new Date().toISOString().slice(0, 10);

    return assets.filter((a) => {
      if (accountFilter !== 'ALL' && a.accountId !== accountFilter) return false;
      if (mediaFilter !== 'all' && a.mediaType !== mediaFilter) return false;
      if (dateFilter === 'today' && !a.createdAt.startsWith(todayStr)) return false;
      if (dateFilter === '7d' && now - new Date(a.createdAt).getTime() > 7 * 86400 * 1000) return false;
      if (!q) return true;
      return (
        a.filename.toLowerCase().includes(q) ||
        a.accountNameSnapshot.toLowerCase().includes(q) ||
        a.note.toLowerCase().includes(q) ||
        a.tags.some((t) => t.toLowerCase().includes(q))
      );
    });
  }, [assets, accountFilter, mediaFilter, dateFilter, query]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleSelectAllFiltered = () => {
    if (filtered.length > 0 && filtered.every((a) => selectedIds.has(a.id))) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(filtered.map((a) => a.id)));
    }
  };

  const openPreview = (asset: AssetRecord) => {
    setPreviewAsset(asset);
    setEditingName(asset.filename);
    setEditingNote(asset.note);
    setEditingTags(asset.tags.join(', '));
  };

  const handleScanMissing = async () => {
    setBusy(true);
    const res = await window.museApi.scanMissingAssets();
    await onRefresh();
    setBusy(false);
    setNotice({
      kind: res.missingIds.length > 0 ? 'err' : 'ok',
      text:
        res.missingIds.length > 0
          ? `检测到 ${res.missingIds.length} 个本地文件缺失`
          : '全部本地文件完整',
    });
  };

  const handleSaveMeta = async () => {
    if (!previewAsset) return;
    setBusy(true);
    setNotice(null);
    let current = previewAsset;
    if (editingName.trim() && editingName.trim() !== previewAsset.filename) {
      const ren = await window.museApi.renameAsset(previewAsset.id, editingName.trim());
      if (!ren.ok) {
        setBusy(false);
        setNotice({ kind: 'err', text: ren.error || '重命名失败' });
        return;
      }
      if (ren.asset) current = ren.asset;
    }
    const tags = editingTags
      .split(/[,，]/)
      .map((s) => s.trim())
      .filter(Boolean);
    const meta = await window.museApi.updateAssetMeta(current.id, { note: editingNote, tags });
    if (meta.asset) setPreviewAsset(meta.asset);
    await onRefresh();
    setBusy(false);
    setNotice({ kind: 'ok', text: '已保存修改' });
  };

  const handleConfirmDelete = async () => {
    if (!deleteTarget) return;
    setBusy(true);
    const res = await window.museApi.deleteAsset(deleteTarget.id, deleteMoveToTrash);
    setBusy(false);
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '删除失败' });
      return;
    }
    if (previewAsset?.id === deleteTarget.id) setPreviewAsset(null);
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(deleteTarget.id);
      return next;
    });
    setDeleteTarget(null);
    await onRefresh();
    setNotice({
      kind: 'ok',
      text: deleteMoveToTrash ? '已移至废纸篓' : '已移出素材库',
    });
  };

  const handleConfirmBatchDelete = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusy(true);
    setNotice(null);
    const res = await window.museApi.batchDeleteAssets(ids, deleteMoveToTrash);
    setBusy(false);
    setShowBatchDeleteModal(false);
    if (!res.ok) {
      setNotice({ kind: 'err', text: res.error || '批量删除失败' });
      return;
    }
    if (previewAsset && selectedIds.has(previewAsset.id)) {
      setPreviewAsset(null);
    }
    setSelectedIds(new Set());
    await onRefresh();
    const failNote = res.failed ? `（${res.failed} 项失败）` : '';
    setNotice({
      kind: res.failed ? 'err' : 'ok',
      text: deleteMoveToTrash
        ? `已将 ${res.deleted} 个素材移至废纸篓${failNote}`
        : `已从素材库移出 ${res.deleted} 个素材${failNote}`,
    });
  };

  const handleBatchExport = async () => {
    const ids = Array.from(selectedIds);
    if (ids.length === 0) return;
    setBusy(true);
    const res = await window.museApi.batchExportAssets(ids, exportNamingMode, exportRemoveSource);
    setBusy(false);
    setShowExportModal(false);
    if (res.cancelled) return;
    if (res.ok) {
      if (exportRemoveSource) {
        if (previewAsset && selectedIds.has(previewAsset.id)) {
          setPreviewAsset(null);
        }
        setSelectedIds(new Set());
        await onRefresh();
      }
      const skip = res.skippedMissing?.length ? `（跳过 ${res.skippedMissing.length} 个缺失文件）` : '';
      const actionText = exportRemoveSource ? '已导出并移出' : '已复制导出';
      setNotice({
        kind: 'ok',
        text: `${actionText} ${res.exported} 个素材至 ${res.destinationDir}${skip}`,
      });
    } else {
      setNotice({ kind: 'err', text: res.error || '批量导出失败' });
    }
  };

  const mediaTabs: Array<{ id: MediaType | 'all'; label: string; icon: React.ReactNode }> = [
    { id: 'all', label: '全部', icon: <Layers className="w-3.5 h-3.5" /> },
    { id: 'video', label: '视频', icon: <Film className="w-3.5 h-3.5" /> },
    { id: 'image', label: '图片', icon: <ImageIcon className="w-3.5 h-3.5" /> },
    { id: 'audio', label: '音频', icon: <Music className="w-3.5 h-3.5" /> },
  ];

  return (
    <div className="h-full w-full flex flex-col bg-transparent text-[12.5px] text-[#1A1B2E]">
      {/* Unified Single-Row Frosted Havenly Aura Filter & Action Ribbon */}
      <div className="px-6 pt-4 pb-2 shrink-0">
        <div className="rounded-[22px] bg-white/80 backdrop-blur-xl border border-white/95 shadow-[0_12px_30px_-18px_rgba(78,68,165,0.2)] px-3 py-2 flex flex-wrap items-center justify-between gap-2 app-no-drag">
          <div className="flex flex-wrap items-center gap-2 min-w-0 flex-1">
            <ElasticTabStrip<MediaType | 'all'>
              activeId={mediaFilter}
              onChange={setMediaFilter}
              className="bg-[#F0EFFB] border border-[#6E5FF2]/10"
              items={mediaTabs.map((t) => ({
                id: t.id,
                label: (
                  <span className="inline-flex items-center gap-1.5">
                    {t.icon}
                    {t.label}
                  </span>
                ),
              }))}
            />

            <div className="relative flex-1 min-w-[160px] max-w-[240px]">
              <Search className="w-3.5 h-3.5 text-[#8A8FA9] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索文件名、备注或标签..."
                className="w-full h-8 bg-[#F4F3FC] hover:bg-white focus:bg-white border border-transparent focus:border-[#6E5FF2]/35 focus:ring-2 focus:ring-[#6E5FF2]/25 rounded-full pl-8 pr-3 text-[12px] text-[#1A1B2E] placeholder:text-[#969BB5] focus:outline-none transition"
              />
            </div>

            <select
              value={accountFilter}
              onChange={(e) => setAccountFilter(e.target.value)}
              className="h-8 bg-[#F4F3FC] hover:bg-[#ECE9FF] border border-transparent rounded-full px-3 text-[11.5px] text-[#1A1B2E] font-bold transition cursor-pointer"
            >
              <option value="ALL">全部账号</option>
              {Array.from(accountMap.entries()).map(([id, info]) => (
                <option key={id} value={id}>
                  {info.name}
                </option>
              ))}
            </select>

            <select
              value={dateFilter}
              onChange={(e) => setDateFilter(e.target.value as 'all' | 'today' | '7d')}
              className="h-8 bg-[#F4F3FC] hover:bg-[#ECE9FF] border border-transparent rounded-full px-3 text-[11.5px] text-[#1A1B2E] font-bold transition cursor-pointer"
            >
              <option value="all">全部时间</option>
              <option value="today">今天</option>
              <option value="7d">近 7 天</option>
            </select>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={toggleSelectAllFiltered}
              className="h-8 px-3 rounded-full bg-[#F4F3FC] hover:bg-[#ECE9FF] text-[#37336D] text-[11.5px] font-bold transition"
            >
              {filtered.length > 0 && filtered.every((a) => selectedIds.has(a.id))
                ? '取消全选'
                : '全选'}
            </button>

            {selectedIds.size > 0 && (
              <>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowExportModal(true)}
                  className="btn-ink-pill h-8 px-3.5 rounded-full text-[11.5px] font-bold flex items-center gap-1.5"
                >
                  <Download className="w-3.5 h-3.5" /> 导出 {selectedIds.size} 项
                </button>
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => setShowBatchDeleteModal(true)}
                  className="h-8 px-3 rounded-full bg-[#FFE6EE] hover:bg-[#EC5278] text-[#B8204B] hover:text-white text-[11.5px] font-bold flex items-center gap-1.5 transition disabled:opacity-40"
                >
                  <Trash2 className="w-3.5 h-3.5" /> 删除 {selectedIds.size}
                </button>
              </>
            )}

            <button
              type="button"
              disabled={busy}
              onClick={() => void handleScanMissing()}
              className="w-8 h-8 rounded-full bg-[#F4F3FC] hover:bg-[#ECE9FF] text-[#594AE0] flex items-center justify-center transition"
              title="校验本地文件完整性"
            >
              <RefreshCw className="w-3.5 h-3.5" />
            </button>

            <div className="flex items-center bg-[#F0EFFB] rounded-full p-[3px]">
              <button
                type="button"
                onClick={() => setViewMode('grid')}
                className={`w-7 h-7 rounded-full flex items-center justify-center transition ${
                  viewMode === 'grid'
                    ? 'bg-[#6E5FF2] text-white shadow-xs'
                    : 'text-[#6C7290] hover:text-[#1A1B2E]'
                }`}
              >
                <LayoutGrid className="w-3.5 h-3.5" />
              </button>
              <button
                type="button"
                onClick={() => setViewMode('list')}
                className={`w-7 h-7 rounded-full flex items-center justify-center transition ${
                  viewMode === 'list'
                    ? 'bg-[#6E5FF2] text-white shadow-xs'
                    : 'text-[#6C7290] hover:text-[#1A1B2E]'
                }`}
              >
                <List className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      </div>

      {notice && (
        <div
          {...noticeHoverHandlers}
          className={`mx-6 mt-1 px-4 py-2 rounded-2xl text-[12px] font-semibold flex items-center justify-between gap-3 ${
            notice.kind === 'ok' ? 'bg-[#DEF6F0] text-[#0E7D67]' : 'bg-[#FFE6EE] text-[#B8204B]'
          }`}
        >
          <span className="truncate">{notice.text}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="opacity-70 hover:opacity-100 shrink-0"
          >
            关闭
          </button>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-6 py-4 app-no-drag">
        {filtered.length === 0 ? (
          <div className="h-full flex items-center justify-center">
            <div className="turntable-hero-shell relative max-w-[780px] w-full p-7 grid grid-cols-1 md:grid-cols-[290px_1fr] gap-7 items-center">
              <div className="relative aspect-[4/3] rounded-[26px] p-[3px] bg-gradient-to-br from-[#6E5FF2] via-white to-[#2BBFA3] shadow-[0_20px_42px_-16px_rgba(78,68,165,0.34)]">
                <div className="relative w-full h-full rounded-[23px] overflow-hidden">
                  <img
                    src={emptyGalleryArtImg}
                    alt="Empty gallery"
                    className="w-full h-full object-cover"
                  />
                  <span className="absolute top-2.5 left-2.5 px-2.5 py-1 rounded-full bg-white/92 text-[#594AE0] text-[10.5px] font-extrabold shadow-xs">
                    自动静默归档
                  </span>
                </div>
              </div>

              <div className="space-y-4 text-left">
                <div className="space-y-1.5">
                  <h3 className="font-display text-[24px] font-extrabold tracking-[-0.03em] text-[#1A1B2E]">
                    {assets.length === 0 ? '素材画廊等待第一件成片' : '当前筛选下没有匹配素材'}
                  </h3>
                  <p className="text-[12.5px] text-[#5D627E] leading-relaxed">
                    在任意隔离账号窗口点击下载，或使用顶栏「抓资源」本地秒存，视频、高清图与音频都会按账号自动汇集到这里统一管理与导出。
                  </p>
                </div>

                <div className="grid grid-cols-3 gap-2.5">
                  <div className="rounded-[16px] bg-white/82 border border-white px-3 py-2.5">
                    <div className="text-[11.5px] font-extrabold text-[#1A1B2E]">跨号归档</div>
                    <div className="text-[10.5px] text-[#767B98] mt-0.5">按账号/日期分类</div>
                  </div>
                  <div className="rounded-[16px] bg-white/82 border border-white px-3 py-2.5">
                    <div className="text-[11.5px] font-extrabold text-[#1A1B2E]">8 线程提速</div>
                    <div className="text-[10.5px] text-[#767B98] mt-0.5">独立高速下载节点</div>
                  </div>
                  <div className="rounded-[16px] bg-white/82 border border-white px-3 py-2.5">
                    <div className="text-[11.5px] font-extrabold text-[#1A1B2E]">批量导出</div>
                    <div className="text-[10.5px] text-[#767B98] mt-0.5">导出后自动清理</div>
                  </div>
                </div>
              </div>
            </div>
          </div>
        ) : viewMode === 'grid' ? (
          <div
            key={`grid:${mediaFilter}:${accountFilter}:${dateFilter}`}
            className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 gap-5 pb-20"
          >
            {filtered.map((asset, cardIdx) => {
              const checked = selectedIds.has(asset.id);
              const accMeta = accountMap.get(asset.accountId);
              const theme = resolvePastelTheme(accMeta?.colorTag, accMeta?.idx ?? 0);
              const thumbUrl =
                asset.mediaType === 'image'
                  ? `muse-media://asset/${encodeURIComponent(asset.id)}`
                  : asset.thumbnailPath
                    ? `muse-media://thumb/${encodeURIComponent(asset.id)}`
                    : null;

              return (
                <KineticCard
                  key={asset.id}
                  maxTilt={5.2}
                  conicActive={checked}
                  staggerIndex={cardIdx}
                  className={`group relative rounded-[24px] overflow-hidden bg-white/86 backdrop-blur-xl border-2 border-white p-2.5 flex flex-col gap-2.5 shadow-[0_16px_34px_-18px_rgba(78,68,165,0.22)] hover:shadow-[0_24px_44px_-18px_rgba(78,68,165,0.34)] ${
                    checked ? 'bg-white' : ''
                  }`}
                >
                  <div
                    onClick={() => openPreview(asset)}
                    className="relative aspect-video rounded-[16px] bg-[#16151D]/5 overflow-hidden cursor-pointer"
                  >
                    {thumbUrl && !asset.missingOnDisk ? (
                      <img
                        src={thumbUrl}
                        alt={asset.filename}
                        className="w-full h-full object-cover transition-transform duration-500 ease-[cubic-bezier(0.22,1,0.36,1)] group-hover:scale-[1.07]"
                      />
                    ) : (
                      <div
                        className="w-full h-full flex flex-col items-center justify-center text-[#565866] gap-1"
                        style={{ backgroundColor: theme.bg }}
                      >
                        {asset.mediaType === 'video' ? (
                          <Film className="w-6 h-6 stroke-[1.7]" />
                        ) : asset.mediaType === 'audio' ? (
                          <Music className="w-6 h-6 stroke-[1.7]" />
                        ) : (
                          <ImageIcon className="w-6 h-6 stroke-[1.7]" />
                        )}
                        {asset.missingOnDisk && (
                          <span className="text-[10.5px] text-[#D13447] font-bold">文件缺失</span>
                        )}
                      </div>
                    )}

                    {asset.mediaType === 'video' && !asset.missingOnDisk && (
                      <div className="absolute inset-0 bg-black/20 opacity-0 group-hover:opacity-100 transition duration-200 flex items-center justify-center">
                        <div className="w-10 h-10 rounded-full bg-white/95 shadow-lg flex items-center justify-center text-[#16151D]">
                          <Play className="w-4 h-4 ml-0.5 fill-[#16151D]" />
                        </div>
                      </div>
                    )}

                    <button
                      onClick={(e) => {
                        e.stopPropagation();
                        toggleSelect(asset.id);
                      }}
                      className={`absolute top-2.5 left-2.5 w-6 h-6 rounded-full flex items-center justify-center transition ${
                        checked
                          ? 'bg-[#111216] text-white'
                          : 'bg-white/90 text-transparent opacity-0 group-hover:opacity-100'
                      }`}
                    >
                      <Check className="w-3.5 h-3.5 stroke-[2.5]" />
                    </button>

                    <div
                      onClick={(e) => e.stopPropagation()}
                      className="absolute bottom-2.5 right-2.5 flex items-center gap-1 opacity-0 group-hover:opacity-100 transition"
                    >
                      <button
                        onClick={() => void window.museApi.revealAssetInFinder(asset.filePath)}
                        className="w-7 h-7 rounded-full bg-white text-[#111216] shadow-sm flex items-center justify-center"
                        title="在 Finder 中显示"
                      >
                        <FolderOpen className="w-3.5 h-3.5" />
                      </button>
                      <button
                        onClick={() => setDeleteTarget(asset)}
                        className="w-7 h-7 rounded-full bg-white text-[#585b66] hover:text-[#D13447] shadow-sm flex items-center justify-center"
                        title="删除"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>

                  <div className="px-1 pb-0.5 space-y-1">
                    <div
                      onClick={() => openPreview(asset)}
                      className="text-[12.5px] font-bold text-[#16151D] truncate cursor-pointer"
                      title={asset.filename}
                    >
                      {asset.filename}
                    </div>
                    <div className="flex items-center justify-between gap-2 text-[11px] tabular-nums">
                      <span
                        className="px-2 py-0.5 rounded-full font-bold truncate max-w-[130px]"
                        style={{ backgroundColor: theme.bg, color: theme.accent }}
                      >
                        {asset.accountNameSnapshot}
                      </span>
                      <span className="text-[#7C7E8C] font-semibold">
                        {formatBytes(asset.fileSizeBytes)}
                      </span>
                    </div>
                  </div>
                </KineticCard>
              );
            })}
          </div>
        ) : (
          <div className="rounded-[24px] bg-white/86 backdrop-blur-xl border border-[#16151D]/[0.07] p-2 space-y-1 shadow-[0_12px_28px_-18px_rgba(22,21,29,0.14)] app-no-drag">
            {filtered.map((asset) => {
              const checked = selectedIds.has(asset.id);
              return (
                <div
                  key={asset.id}
                  className="py-3 px-4 rounded-[18px] bg-white flex items-center justify-between gap-4 hover:shadow-xs transition"
                >
                  <div className="flex items-center gap-3 min-w-0">
                    <button
                      onClick={() => toggleSelect(asset.id)}
                      className={`w-5 h-5 rounded-full flex items-center justify-center transition ${
                        checked ? 'bg-[#111216] text-white' : 'bg-[#F5F1ED] text-transparent'
                      }`}
                    >
                      <Check className="w-3 h-3 stroke-[3]" />
                    </button>
                    <div onClick={() => openPreview(asset)} className="cursor-pointer min-w-0">
                      <div className="text-[#111216] font-semibold truncate">
                        {asset.filename}
                        {asset.missingOnDisk && (
                          <span className="ml-2 text-[11px] text-[#D13447]">缺失</span>
                        )}
                      </div>
                      <div className="text-[11px] text-[#7c7e89] tabular-nums">
                        {asset.accountNameSnapshot} · {formatBytes(asset.fileSizeBytes)} ·{' '}
                        {asset.createdAt.replace('T', ' ').slice(0, 16)}
                      </div>
                    </div>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    <button
                      onClick={() => void window.museApi.revealAssetInFinder(asset.filePath)}
                      className="w-8 h-8 rounded-full bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216] flex items-center justify-center"
                    >
                      <FolderOpen className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => void window.museApi.copyAssetPath(asset.filePath)}
                      className="w-8 h-8 rounded-full bg-[#F5F1ED] hover:bg-[#ECE6DF] text-[#111216] flex items-center justify-center"
                    >
                      <Copy className="w-3.5 h-3.5" />
                    </button>
                    <button
                      onClick={() => setDeleteTarget(asset)}
                      className="w-8 h-8 rounded-full bg-[#F5F1ED] hover:bg-[#FBDCE4] text-[#585b66] hover:text-[#D13447] flex items-center justify-center"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Floating Magnetic Batch Action Island (Rises with Spring Physics When Assets Selected) */}
      {selectedIds.size > 0 && (
        <div className="batch-island-enter pointer-events-none fixed bottom-6 left-1/2 -translate-x-1/2 z-40 app-no-drag">
          <div className="pointer-events-auto flex items-center gap-2.5 px-3.5 py-2 rounded-full bg-[#1B1C33]/94 backdrop-blur-2xl border border-white/15 text-white shadow-[0_22px_48px_-14px_rgba(26,27,46,0.65)]">
            <span className="inline-flex items-center gap-1.5 pl-1 pr-2 text-[12px] font-bold">
              <span className="w-2 h-2 rounded-full bg-[#2EC9A7] shadow-[0_0_8px_#2EC9A7]" />
              已选
              <OdometerNumber
                value={selectedIds.size}
                className="font-mono text-[13.5px] font-extrabold text-[#A59BF9]"
              />
              项
            </span>
            <span className="w-px h-4 bg-white/15" />
            <button
              type="button"
              onClick={toggleSelectAllFiltered}
              className="px-2.5 py-1 rounded-full bg-white/10 hover:bg-white/18 text-[11.5px] font-semibold transition"
            >
              {filtered.length > 0 && filtered.every((a) => selectedIds.has(a.id))
                ? '取消全选'
                : '全选当前'}
            </button>
            <MagneticButton
              type="button"
              pull={3.5}
              specular
              onClick={() => setShowExportModal(true)}
              className="h-8 px-3.5 rounded-full bg-gradient-to-r from-[#7465F7] to-[#594AE0] text-white text-[11.5px] font-extrabold flex items-center gap-1.5 shadow-sm"
            >
              <Download className="w-3.5 h-3.5" /> 批量导出
            </MagneticButton>
            <button
              type="button"
              onClick={() => setShowBatchDeleteModal(true)}
              className="h-8 px-3 rounded-full bg-[#EC5278]/20 hover:bg-[#EC5278] text-[#FDA4AF] hover:text-white text-[11.5px] font-bold flex items-center gap-1 transition"
            >
              <Trash2 className="w-3.5 h-3.5" /> 删除
            </button>
            <button
              type="button"
              onClick={() => setSelectedIds(new Set())}
              title="清除选择"
              className="w-7 h-7 rounded-full hover:bg-white/12 text-white/70 hover:text-white flex items-center justify-center transition"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        </div>
      )}

      {/* Lightbox Preview */}
      {previewAsset && (
        <div
          className="modal-backdrop-enter fixed inset-0 z-50 bg-black/45 backdrop-blur-md flex items-center justify-center p-6 app-no-drag"
          onClick={() => setPreviewAsset(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="lightbox-cinema-enter w-full max-w-4xl sheet-bento overflow-hidden flex flex-col max-h-[88vh]"
          >
            <div className="px-6 py-4 bg-[#F5F1ED] flex items-center justify-between">
              <div className="min-w-0">
                <div className="font-display text-[16px] font-semibold text-[#111216] truncate">
                  {previewAsset.filename}
                </div>
                <div className="text-[11.5px] text-[#7c7e89] tabular-nums mt-0.5">
                  {previewAsset.accountNameSnapshot} · {formatBytes(previewAsset.fileSizeBytes)}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <button
                  onClick={() => void window.museApi.revealAssetInFinder(previewAsset.filePath)}
                  className="btn-white-pill px-4 py-1.5 rounded-full text-[12px] font-medium flex items-center gap-1.5"
                >
                  <FolderOpen className="w-3.5 h-3.5" /> Finder
                </button>
                <button
                  onClick={() => setPreviewAsset(null)}
                  className="w-8 h-8 rounded-full bg-white text-[#111216] flex items-center justify-center"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 flex-1 min-h-0 overflow-hidden">
              <div className="md:col-span-2 bg-[#141519] flex items-center justify-center p-4 min-h-[340px]">
                {previewAsset.missingOnDisk ? (
                  <div className="text-rose-300 text-center space-y-1.5">
                    <AlertTriangle className="w-6 h-6 mx-auto" />
                    <div>本地文件已缺失</div>
                  </div>
                ) : previewAsset.mediaType === 'video' ? (
                  <video
                    src={`muse-media://asset/${encodeURIComponent(previewAsset.id)}`}
                    controls
                    autoPlay
                    className="max-h-[65vh] max-w-full rounded-2xl"
                  />
                ) : previewAsset.mediaType === 'image' ? (
                  <img
                    src={`muse-media://asset/${encodeURIComponent(previewAsset.id)}`}
                    alt={previewAsset.filename}
                    className="max-h-[65vh] max-w-full object-contain rounded-2xl"
                  />
                ) : previewAsset.mediaType === 'audio' ? (
                  <div className="w-full max-w-md rounded-3xl bg-white/10 border border-white/15 p-6 text-white space-y-4 text-center">
                    <div className="w-14 h-14 mx-auto rounded-2xl bg-gradient-to-br from-[#7465F7] to-[#2BBFA3] flex items-center justify-center shadow-lg">
                      <Music className="w-7 h-7 text-white" />
                    </div>
                    <div className="font-semibold text-[13.5px] truncate" title={previewAsset.filename}>
                      {previewAsset.filename}
                    </div>
                    <audio
                      src={`muse-media://asset/${encodeURIComponent(previewAsset.id)}`}
                      controls
                      autoPlay
                      className="w-full"
                    />
                  </div>
                ) : (
                  <div className="text-[#a1a1a6]">请使用 Finder 打开此文件</div>
                )}
              </div>

              <div className="p-5 bg-[#FAF8F5] space-y-4 overflow-y-auto">
                <div className="space-y-1.5">
                  <label className="text-[11.5px] font-semibold text-[#585b66]">文件名</label>
                  <input
                    value={editingName}
                    onChange={(e) => setEditingName(e.target.value)}
                    className="w-full h-10 rounded-2xl bg-white px-3.5 text-[#111216] shadow-2xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[11.5px] font-semibold text-[#585b66]">标签（逗号分隔）</label>
                  <input
                    value={editingTags}
                    onChange={(e) => setEditingTags(e.target.value)}
                    placeholder="成片, 镜头1"
                    className="w-full h-10 rounded-2xl bg-white px-3.5 text-[#111216] placeholder:text-[#a5a7b2] shadow-2xs"
                  />
                </div>
                <div className="space-y-1.5">
                  <label className="text-[11.5px] font-semibold text-[#585b66]">备注</label>
                  <textarea
                    rows={4}
                    value={editingNote}
                    onChange={(e) => setEditingNote(e.target.value)}
                    className="w-full rounded-2xl bg-white p-3.5 text-[#111216] shadow-2xs"
                  />
                </div>
                <button
                  disabled={busy}
                  onClick={() => void handleSaveMeta()}
                  className="btn-ink-pill w-full py-2.5 rounded-full font-semibold disabled:opacity-40"
                >
                  保存修改
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {showExportModal && (
        <div
          className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
          onClick={() => setShowExportModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="modal-spring-enter w-full max-w-md sheet-bento p-6 space-y-4"
          >
            <h3 className="font-display text-[17px] font-semibold text-[#111216]">
              批量导出 {selectedIds.size} 个素材
            </h3>
            <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-2xs">
              <label className="p-4 flex items-start gap-3 cursor-pointer">
                <input
                  type="radio"
                  checked={exportNamingMode === 'account_prefix'}
                  onChange={() => setExportNamingMode('account_prefix')}
                  className="mt-0.5 accent-[#111216]"
                />
                <div>
                  <div className="text-[#111216] font-semibold">附加账号前缀（推荐）</div>
                  <div className="text-[11.5px] text-[#7c7e89]">格式：账号名_原文件名，方便剪辑溯源</div>
                </div>
              </label>
              <label className="p-4 flex items-start gap-3 cursor-pointer">
                <input
                  type="radio"
                  checked={exportNamingMode === 'original'}
                  onChange={() => setExportNamingMode('original')}
                  className="mt-0.5 accent-[#111216]"
                />
                <div>
                  <div className="text-[#111216] font-semibold">保留原文件名</div>
                  <div className="text-[11.5px] text-[#7c7e89]">重名时自动追加编号防止覆盖</div>
                </div>
              </label>
            </div>
            <label className="flex items-start gap-2.5 px-1 text-[#3E4049] cursor-pointer select-none">
              <input
                type="checkbox"
                checked={exportRemoveSource}
                onChange={(e) => setExportRemoveSource(e.target.checked)}
                className="mt-0.5 accent-[#111216]"
              />
              <div>
                <div className="text-[#111216] font-semibold text-[12.5px]">
                  导出成功后移出画廊并删除原归档文件
                </div>
                <div className="text-[11.5px] text-[#7c7e89] mt-0.5">
                  校验文件完整写出后再清理原归档，避免双倍占用磁盘
                </div>
              </div>
            </label>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowExportModal(false)}
                className="btn-oat-pill px-5 py-2 rounded-full font-medium"
              >
                取消
              </button>
              <button
                disabled={busy}
                onClick={() => void handleBatchExport()}
                className="btn-ink-pill px-5 py-2 rounded-full font-semibold"
              >
                {exportRemoveSource ? '选择目录移动导出' : '选择目录复制导出'}
              </button>
            </div>
          </div>
        </div>
      )}

      {deleteTarget && (
        <div
          className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
          onClick={() => setDeleteTarget(null)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="modal-spring-enter w-full max-w-md sheet-bento p-6 space-y-4"
          >
            <h3 className="font-display text-[17px] font-semibold text-[#111216]">
              删除「{deleteTarget.filename}」
            </h3>
            <label className="flex items-center gap-2 text-[#4c4f5a] cursor-pointer">
              <input
                type="checkbox"
                checked={deleteMoveToTrash}
                onChange={(e) => setDeleteMoveToTrash(e.target.checked)}
                className="accent-[#D13447]"
              />
              同时将磁盘文件移至 macOS 废纸篓
            </label>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setDeleteTarget(null)}
                className="btn-oat-pill px-5 py-2 rounded-full font-medium"
              >
                取消
              </button>
              <button
                disabled={busy}
                onClick={() => void handleConfirmDelete()}
                className="px-5 py-2 rounded-full bg-[#D13447] hover:bg-[#B82047] text-white font-semibold transition"
              >
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}

      {showBatchDeleteModal && (
        <div
          className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
          onClick={() => setShowBatchDeleteModal(false)}
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="modal-spring-enter w-full max-w-md sheet-bento p-6 space-y-4"
          >
            <h3 className="font-display text-[17px] font-semibold text-[#111216]">
              批量删除 {selectedIds.size} 个素材
            </h3>
            <p className="text-[12.5px] text-[#6e717c]">
              确定删除已选中的 {selectedIds.size} 项素材记录吗？
            </p>
            <label className="flex items-center gap-2 text-[#4c4f5a] cursor-pointer">
              <input
                type="checkbox"
                checked={deleteMoveToTrash}
                onChange={(e) => setDeleteMoveToTrash(e.target.checked)}
                className="accent-[#D13447]"
              />
              同时将这 {selectedIds.size} 个磁盘文件移至 macOS 废纸篓
            </label>
            <div className="flex justify-end gap-2">
              <button
                onClick={() => setShowBatchDeleteModal(false)}
                className="btn-oat-pill px-5 py-2 rounded-full font-medium"
              >
                取消
              </button>
              <button
                disabled={busy}
                onClick={() => void handleConfirmBatchDelete()}
                className="px-5 py-2 rounded-full bg-[#D13447] hover:bg-[#B82047] text-white font-semibold transition disabled:opacity-40"
              >
                确认删除 {selectedIds.size} 项
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
