import React, { useEffect, useMemo, useState } from 'react';
import { Check, FolderOpen, RotateCcw, X } from 'lucide-react';
import type { AccountRecord } from '../../../shared/types';
import {
  buildBatchDownloadDirUpdates,
  type BatchDownloadDirMode,
} from '../utils/batchDownloadDir';

interface BatchDownloadDirModalProps {
  accounts: AccountRecord[];
  initialSelectedIds: string[];
  globalArchiveRoot: string;
  onClose: () => void;
  onApplied: (updatedCount: number) => void;
}

export const BatchDownloadDirModal: React.FC<BatchDownloadDirModalProps> = ({
  accounts,
  initialSelectedIds,
  globalArchiveRoot,
  onClose,
  onApplied,
}) => {
  const [groupFilter, setGroupFilter] = useState<string>('ALL');
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => {
    const valid = initialSelectedIds.filter((id) => accounts.some((a) => a.id === id));
    return new Set(valid.length > 0 ? valid : accounts.map((a) => a.id));
  });
  const [mode, setMode] = useState<BatchDownloadDirMode>('per_account_subdir');
  const [baseDir, setBaseDir] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !saving) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, saving]);

  const groups = useMemo(() => {
    const set = new Set<string>();
    accounts.forEach((a) => set.add(a.groupName || '默认分组'));
    return Array.from(set);
  }, [accounts]);

  const visibleAccounts = useMemo(
    () =>
      groupFilter === 'ALL'
        ? accounts
        : accounts.filter((a) => (a.groupName || '默认分组') === groupFilter),
    [accounts, groupFilter],
  );

  const selectedAccounts = useMemo(
    () => accounts.filter((a) => selectedIds.has(a.id)),
    [accounts, selectedIds],
  );

  const plannedUpdates = useMemo(
    () => buildBatchDownloadDirUpdates(selectedAccounts, baseDir, mode),
    [selectedAccounts, baseDir, mode],
  );

  const allVisibleSelected =
    visibleAccounts.length > 0 && visibleAccounts.every((a) => selectedIds.has(a.id));

  const toggleAccount = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const toggleAllVisible = () => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) {
        visibleAccounts.forEach((a) => next.delete(a.id));
      } else {
        visibleAccounts.forEach((a) => next.add(a.id));
      }
      return next;
    });
  };

  const handlePickBaseDir = async () => {
    const picked = await window.museApi.pickArchiveDir();
    if (picked) {
      setBaseDir(picked);
      setError(null);
    }
  };

  const canSubmit =
    !saving &&
    selectedAccounts.length > 0 &&
    (mode === 'reset_global' || baseDir.trim().length > 0);

  const handleApply = async (e: React.FormEvent) => {
    e.preventDefault();
    if (selectedAccounts.length === 0) {
      setError('请至少勾选一个账号');
      return;
    }
    if (mode !== 'reset_global' && !baseDir.trim()) {
      setError('请先选择目标文件夹');
      return;
    }
    setSaving(true);
    setError(null);
    const res = await window.museApi.batchSetAccountDownloadDirs(plannedUpdates);
    setSaving(false);
    if (!res.ok) {
      setError(res.error || '批量修改失败');
      return;
    }
    onApplied(res.updated);
  };

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
      onClick={() => {
        if (!saving) onClose();
      }}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleApply}
        className="modal-spring-enter w-full max-w-[600px] sheet-bento flex flex-col max-h-[86vh] overflow-hidden text-[#1A1B2E]"
      >
        {/* Header */}
        <div className="px-6 py-4 bg-[#EFEBFD] flex items-center justify-between gap-3">
          <div className="flex items-center gap-2.5 min-w-0">
            <span className="w-8 h-8 rounded-[11px] bg-white text-[#6E5FF2] flex items-center justify-center shadow-2xs shrink-0">
              <FolderOpen className="w-4 h-4 stroke-[2.2]" />
            </span>
            <div className="min-w-0">
              <h2 className="font-display text-[16.5px] font-extrabold text-[#1A1B2E] leading-tight">
                批量修改账号下载目录
              </h2>
              <p className="text-[11px] text-[#5D627E] mt-0.5">
                修改立即生效且不重载已打开网页，所有下载仍照常收入素材画廊
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#1A1B2E] flex items-center justify-center transition shrink-0"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        {/* Body */}
        <div className="px-6 py-5 space-y-4 overflow-y-auto flex-1 text-[12.5px]">
          {error && (
            <div className="px-4 py-2.5 rounded-2xl bg-[#FFE6EE] text-[#B8204B] font-semibold">
              {error}
            </div>
          )}

          {/* Section 1: Mode & Folder */}
          <div className="space-y-2.5">
            <div className="text-[12px] font-bold text-[#5D627E] px-1">分配方式</div>
            <div className="grid grid-cols-3 gap-2">
              {(
                [
                  {
                    id: 'per_account_subdir',
                    title: '按账号分文件夹',
                    desc: '父目录/账号名',
                  },
                  {
                    id: 'shared_folder',
                    title: '共用同一文件夹',
                    desc: '直接存进该目录',
                  },
                  {
                    id: 'reset_global',
                    title: '恢复跟随全局',
                    desc: '清除专属目录',
                  },
                ] as const
              ).map((opt) => {
                const active = mode === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => {
                      setMode(opt.id);
                      setError(null);
                    }}
                    className={`rounded-[16px] px-3 py-2.5 text-left border transition ${
                      active
                        ? 'bg-[#F2F0FE] border-[#6E5FF2]/45 shadow-2xs'
                        : 'bg-white border-black/[0.05] hover:bg-[#FAF9FF]'
                    }`}
                  >
                    <div
                      className={`text-[12px] font-extrabold ${
                        active ? 'text-[#5142CF]' : 'text-[#1A1B2E]'
                      }`}
                    >
                      {opt.title}
                    </div>
                    <div className="text-[10.5px] text-[#767B98] mt-0.5">{opt.desc}</div>
                  </button>
                );
              })}
            </div>

            {mode !== 'reset_global' ? (
              <div className="bg-white rounded-[18px] px-4 py-3 border border-black/[0.05] flex items-center justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <div className="text-[10.5px] font-semibold text-[#767B98]">
                    {mode === 'per_account_subdir' ? '基础父目录' : '统一目标目录'}
                  </div>
                  <div
                    title={baseDir || '尚未选择文件夹'}
                    className={`text-[12px] truncate mt-0.5 ${
                      baseDir ? 'font-mono font-semibold text-[#1A1B2E]' : 'text-[#9BA0B8]'
                    }`}
                  >
                    {baseDir || '点击右侧选择文件夹...'}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => void handlePickBaseDir()}
                  className="px-3.5 py-1.5 rounded-full bg-[#6E5FF2] hover:bg-[#594AE0] text-white text-[11.5px] font-bold inline-flex items-center gap-1.5 shrink-0 transition shadow-2xs"
                >
                  <FolderOpen className="w-3.5 h-3.5" />
                  选择文件夹
                </button>
              </div>
            ) : (
              <div className="bg-white rounded-[18px] px-4 py-3 border border-black/[0.05] flex items-center gap-2.5 text-[11.5px] text-[#5D627E]">
                <RotateCcw className="w-3.5 h-3.5 text-[#6E5FF2] shrink-0" />
                <span className="truncate">
                  所选账号将清空专属目录，恢复跟随全局目录（
                  <span className="font-mono text-[#1A1B2E]">{globalArchiveRoot}</span>）
                </span>
              </div>
            )}
          </div>

          {/* Section 2: Account Multi-Select */}
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 px-1 flex-wrap">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="text-[12px] font-bold text-[#5D627E]">
                  勾选账号（{selectedAccounts.length}/{accounts.length}）
                </span>
                {groups.length > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      onClick={() => setGroupFilter('ALL')}
                      className={`px-2 py-[2px] rounded-full text-[10.5px] font-bold transition ${
                        groupFilter === 'ALL'
                          ? 'bg-[#6E5FF2] text-white'
                          : 'bg-white text-[#5D627E] hover:text-[#1A1B2E]'
                      }`}
                    >
                      全部
                    </button>
                    {groups.map((grp) => (
                      <button
                        key={grp}
                        type="button"
                        onClick={() => setGroupFilter(grp)}
                        className={`px-2 py-[2px] rounded-full text-[10.5px] font-bold transition ${
                          groupFilter === grp
                            ? 'bg-[#6E5FF2] text-white'
                            : 'bg-white text-[#5D627E] hover:text-[#1A1B2E]'
                        }`}
                      >
                        {grp}
                      </button>
                    ))}
                  </div>
                )}
              </div>

              <div className="flex items-center gap-1.5 text-[11px]">
                <button
                  type="button"
                  onClick={toggleAllVisible}
                  className="text-[#594AE0] hover:underline font-bold"
                >
                  {allVisibleSelected ? '取消全选' : '全选当前'}
                </button>
                {selectedIds.size > 0 && (
                  <>
                    <span className="text-[#D4D6E8]">·</span>
                    <button
                      type="button"
                      onClick={() => setSelectedIds(new Set())}
                      className="text-[#767B98] hover:text-[#1A1B2E] font-medium"
                    >
                      清空
                    </button>
                  </>
                )}
              </div>
            </div>

            <div className="bg-white rounded-[18px] border border-black/[0.05] max-h-[210px] overflow-y-auto divide-y divide-black/[0.04]">
              {visibleAccounts.map((acc) => {
                const checked = selectedIds.has(acc.id);
                return (
                  <button
                    key={acc.id}
                    type="button"
                    onClick={() => toggleAccount(acc.id)}
                    className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition ${
                      checked ? 'bg-[#F7F6FF]' : 'hover:bg-[#FAF9FF]'
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <span
                        className={`w-4 h-4 rounded-[5px] flex items-center justify-center shrink-0 transition ${
                          checked
                            ? 'bg-[#6E5FF2] text-white'
                            : 'border border-[#C8CBE0] bg-white'
                        }`}
                      >
                        {checked && <Check className="w-3 h-3 stroke-[3]" />}
                      </span>
                      <span className="font-bold text-[#1A1B2E] shrink-0">{acc.name}</span>
                      <span className="text-[10px] px-1.5 py-[1px] rounded-full bg-[#F1F0FF] text-[#594AE0] font-semibold shrink-0">
                        {acc.groupName}
                      </span>
                    </div>
                    <span
                      title={acc.downloadDir || '当前跟随全局目录'}
                      className={`text-[11px] truncate max-w-[260px] ${
                        acc.downloadDir ? 'font-mono text-[#3D425E]' : 'text-[#9BA0B8]'
                      }`}
                    >
                      {acc.downloadDir || '跟随全局'}
                    </span>
                  </button>
                );
              })}
            </div>
          </div>

          {/* Section 3: Live Preview */}
          {plannedUpdates.length > 0 && (
            <div className="rounded-[16px] bg-[#F4F3FC] px-3.5 py-2.5 space-y-1">
              <div className="text-[10.5px] font-bold text-[#594AE0]">
                生效路径预览（共 {plannedUpdates.length} 个账号）
              </div>
              {plannedUpdates.slice(0, 3).map((u) => {
                const accName =
                  accounts.find((a) => a.id === u.accountId)?.name ?? u.accountId;
                return (
                  <div
                    key={u.accountId}
                    className="flex items-center justify-between gap-2 text-[11px]"
                  >
                    <span className="font-bold text-[#1A1B2E] shrink-0">{accName}</span>
                    <span className="font-mono text-[#5D627E] truncate">
                      {u.downloadDir ?? '恢复跟随全局目录'}
                    </span>
                  </div>
                );
              })}
              {plannedUpdates.length > 3 && (
                <div className="text-[10.5px] text-[#767B98]">
                  … 其余 {plannedUpdates.length - 3} 个账号将按同一规则同步更新
                </div>
              )}
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-6 py-4 border-t border-black/[0.06] flex items-center justify-between bg-white/75">
          <span className="text-[11px] text-[#767B98]">
            直接落盘进对应目录，不套多余子文件夹
          </span>
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={onClose}
              className="btn-oat-pill px-4 py-2 rounded-full text-[12px] font-medium"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={!canSubmit}
              className="btn-ink-pill px-5 py-2 rounded-full disabled:opacity-40 text-[12px] font-bold"
            >
              {saving
                ? '应用中...'
                : mode === 'reset_global'
                  ? `恢复默认 (${selectedAccounts.length})`
                  : `应用到 ${selectedAccounts.length} 个账号`}
            </button>
          </div>
        </div>
      </form>
    </div>
  );
};
