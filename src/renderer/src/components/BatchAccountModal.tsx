import React, { useEffect, useMemo, useState } from 'react';
import { X } from 'lucide-react';
import { allocateNextAccountNumbers, formatSlotNumber } from '../../../shared/accountNaming';
import { useAutoDismiss } from '../utils/useAutoDismiss';

interface BatchAccountModalProps {
  nodeCount: number;
  existingNames: string[];
  onClose: () => void;
  onCreated: () => void;
}

export const BatchAccountModal: React.FC<BatchAccountModalProps> = ({
  nodeCount,
  existingNames,
  onClose,
  onCreated,
}) => {
  const [mode, setMode] = useState<'generate' | 'paste'>('generate');
  const [prefix, setPrefix] = useState('Muse-');
  const [count, setCount] = useState(5);
  const [startIndex, setStartIndex] = useState(1);
  const [groupName, setGroupName] = useState('默认分组');
  const [pasteText, setPasteText] = useState('');
  const [nodeFilter, setNodeFilter] = useState('美国');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const errorHoverHandlers = useAutoDismiss(Boolean(error), () => setError(null), 7000, error);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) onClose();
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [onClose, busy]);

  const previewNames = useMemo(() => {
    const safeCount = Math.min(50, Math.max(1, Number(count) || 1));
    const safeStart = Math.max(1, Number(startIndex) || 1);
    const nums = allocateNextAccountNumbers(existingNames, prefix, safeCount, safeStart);
    return nums.map((n) => `${prefix}${formatSlotNumber(n)}`);
  }, [existingNames, prefix, count, startIndex]);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setError(null);

    let items: Array<{ name: string; groupName?: string; notes?: string }> = [];
    if (mode === 'generate') {
      items = previewNames.map((n) => ({ name: n, groupName: groupName.trim() || '默认分组' }));
    } else {
      items = pasteText
        .split(/\r?\n/)
        .map((line) => line.trim())
        .filter(Boolean)
        .map((line) => {
          const [name, grp, notes] = line.split(/[,，\t]/).map((s) => s.trim());
          return { name, groupName: grp || groupName.trim() || '默认分组', notes: notes || '' };
        })
        .filter((i) => Boolean(i.name));
    }

    if (items.length === 0) {
      setError('请至少输入 1 个账号');
      return;
    }

    setBusy(true);
    const res = await window.museApi.batchCreateAccounts(items, nodeFilter.trim() || undefined);
    setBusy(false);
    if (!res.ok) {
      setError(res.error || '批量创建失败');
      return;
    }
    onCreated();
  };

  return (
    <div
      className="modal-backdrop-enter fixed inset-0 z-50 bg-black/30 backdrop-blur-sm flex items-center justify-center p-4 app-no-drag"
      onClick={() => {
        if (!busy) onClose();
      }}
    >
      <form
        onClick={(e) => e.stopPropagation()}
        onSubmit={handleSubmit}
        className="modal-spring-enter w-full max-w-[490px] sheet-bento overflow-hidden text-[12.5px] text-[#111216]"
      >
        <div className="px-6 py-4 bg-[#E5E0FE] flex items-center justify-between">
          <h2 className="font-display text-[17px] font-semibold text-[#111216]">批量新建隔离账号</h2>
          <button
            type="button"
            onClick={onClose}
            className="w-8 h-8 rounded-full bg-white/85 hover:bg-white text-[#111216] flex items-center justify-center"
          >
            <X className="w-4 h-4 stroke-[2.2]" />
          </button>
        </div>

        <div className="px-6 py-5 space-y-4">
          {error && (
            <div
              {...errorHoverHandlers}
              className="px-4 py-2.5 rounded-2xl bg-[#FBDCE4] text-[#9E1C44] font-medium flex items-center justify-between gap-2"
            >
              <span>{error}</span>
              <button
                type="button"
                onClick={() => setError(null)}
                className="text-[11.5px] opacity-70 hover:opacity-100 shrink-0"
              >
                关闭
              </button>
            </div>
          )}

          <div className="inline-flex w-full rounded-full bg-[#EFEAE4] p-1 text-[12px]">
            <button
              type="button"
              onClick={() => setMode('generate')}
              className={`flex-1 py-1.5 rounded-full font-medium transition ${
                mode === 'generate' ? 'bg-[#111216] text-white' : 'text-[#585b66]'
              }`}
            >
              按序号生成
            </button>
            <button
              type="button"
              onClick={() => setMode('paste')}
              className={`flex-1 py-1.5 rounded-full font-medium transition ${
                mode === 'paste' ? 'bg-[#111216] text-white' : 'text-[#585b66]'
              }`}
            >
              粘贴清单
            </button>
          </div>

          {mode === 'generate' ? (
            <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-2xs">
              <div className="px-4 py-3 flex items-center justify-between">
                <span className="text-[#585b66] font-medium">名称前缀</span>
                <input
                  value={prefix}
                  onChange={(e) => setPrefix(e.target.value)}
                  className="bg-transparent text-right text-[#111216] font-medium focus:outline-none w-40"
                />
              </div>
              <div className="px-4 py-3 flex items-center justify-between">
                <span className="text-[#585b66] font-medium">创建数量 (1-50)</span>
                <input
                  type="number"
                  min={1}
                  max={50}
                  value={count}
                  onChange={(e) => setCount(Number(e.target.value))}
                  className="bg-transparent text-right text-[#111216] font-medium focus:outline-none w-24 tabular-nums"
                />
              </div>
              <div className="px-4 py-3 flex items-center justify-between">
                <span className="text-[#585b66] font-medium">起始编号（自动优先补空位）</span>
                <input
                  type="number"
                  min={1}
                  value={startIndex}
                  onChange={(e) => setStartIndex(Number(e.target.value))}
                  className="bg-transparent text-right text-[#111216] font-medium focus:outline-none w-24 tabular-nums"
                />
              </div>
              {previewNames.length > 0 && (
                <div className="px-4 py-2.5 bg-[#FAF8F5] flex items-center gap-1.5 flex-wrap rounded-b-[20px]">
                  <span className="text-[11px] text-[#7c7e89] mr-1">将生成：</span>
                  {previewNames.slice(0, 6).map((n) => (
                    <span
                      key={n}
                      className="px-2 py-0.5 rounded-full bg-white text-[11px] font-semibold text-[#111216] shadow-2xs"
                    >
                      {n}
                    </span>
                  ))}
                  {previewNames.length > 6 && (
                    <span className="text-[11px] text-[#7c7e89]">等 {previewNames.length} 个</span>
                  )}
                </div>
              )}
            </div>
          ) : (
            <textarea
              rows={5}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={'每行一个：别名,分组,备注\nMuse-US01,美区,主号'}
              className="w-full rounded-[20px] bg-white p-4 text-[#111216] placeholder:text-[#a5a7b2] shadow-2xs focus:outline-none"
            />
          )}

          <div className="bg-white rounded-[20px] divide-y divide-black/[0.05] shadow-2xs">
            <div className="px-4 py-3 flex items-center justify-between">
              <span className="text-[#585b66] font-medium">默认分组</span>
              <input
                value={groupName}
                onChange={(e) => setGroupName(e.target.value)}
                className="bg-transparent text-right text-[#111216] font-medium focus:outline-none w-40"
              />
            </div>
            <div className="px-4 py-3 flex items-center justify-between gap-3">
              <span className="text-[#585b66] font-medium shrink-0">自动分配节点关键词</span>
              <input
                value={nodeFilter}
                onChange={(e) => setNodeFilter(e.target.value)}
                placeholder={`留空从全部 ${nodeCount} 个节点分配`}
                className="flex-1 bg-transparent text-right text-[#111216] placeholder:text-[#a5a7b2] focus:outline-none"
              />
            </div>
          </div>

          <p className="text-[11.5px] text-[#7c7e89] px-1">
            每个账号将自动获得独立指纹种子，并优先分配互不重复的可用节点。
          </p>
        </div>

        <div className="px-6 py-4 border-t border-black/[0.06] flex justify-end gap-2 bg-white/70">
          <button
            type="button"
            onClick={onClose}
            className="btn-oat-pill px-5 py-2 rounded-full font-medium"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={busy}
            className="btn-ink-pill px-6 py-2 rounded-full disabled:opacity-40 font-semibold"
          >
            {busy ? '创建中...' : '创建并分配'}
          </button>
        </div>
      </form>
    </div>
  );
};
