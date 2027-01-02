import { useState } from 'react';
import { ArrowUpRight, Check, Film, Image as ImageIcon, MessageCircle, Music, ShieldAlert, X } from 'lucide-react';
import { limitLabels, type ProjectTask } from '../../../shared/collaboration';
import { formatTaskFullTime } from '../utils/formatTime';
import { joinProjectPath, ProjectFileChip } from './ProjectMediaPreview';

export function dialogueBadge(task: ProjectTask) {
  if (task.status === 'delivered') return;
  if (task.sync?.stopped) return '同步中断';
  if (task.muse?.state === 'needs_approval' && task.sync) return '待你授权';
  if (task.muse?.state === 'request_limit') return limitLabels[task.muse.limitKind ?? 'unknown'];
  if (task.muse?.state === 'awaiting_decision') return '待决策';
}

export function DialoguePanel({ task, open, stop, onDecideApproval, onReplyOption, baseDir, onPreviewFile }: {
  task: ProjectTask;
  open?: () => void;
  stop: () => void;
  onDecideApproval?: (decision: 'allow_once' | 'deny', approvalId?: string) => Promise<void>;
  onReplyOption?: (option: string) => Promise<void>;
  baseDir?: string;
  onPreviewFile?: (path: string) => void;
}) {
  const { muse, sync } = task;
  const replies = muse?.replies ?? [];
  const [history, setHistory] = useState('');
  const [deciding, setDeciding] = useState<'allow_once' | 'deny' | null>(null);
  const [sendingOption, setSendingOption] = useState<string | null>(null);
  const latest = history === '';
  const item = latest ? replies.at(-1) : replies[Number(history)];
  const approval = muse?.approval;
  const linked = sync && !sync.stopped;
  const canDirectDecide = Boolean(
    linked &&
    muse?.state === 'needs_approval' &&
    approval?.canDecide &&
    onDecideApproval,
  );
  const canDirectReplyOption = Boolean(
    latest &&
    task.pool === 'accounts' &&
    task.status !== 'delivered' &&
    !task.workflow &&
    task.submission?.state === 'sent' &&
    (muse?.state === 'awaiting_decision' || muse?.state === 'request_limit') &&
    onReplyOption,
  );
  const pendingCount = approval?.pendingCount ?? 1;

  const submitDecision = async (decision: 'allow_once' | 'deny') => {
    if (!onDecideApproval || deciding) return;
    setDeciding(decision);
    try {
      // 多条并发授权（如原片 + 网页优化版）时传 undefined 一次性处理全部待决项
      await onDecideApproval(decision, pendingCount > 1 ? undefined : approval?.approvalId);
    } finally {
      setDeciding(null);
    }
  };

  const submitOption = async (option: string) => {
    if (!onReplyOption || sendingOption) return;
    setSendingOption(option);
    try {
      await onReplyOption(option);
    } finally {
      setSendingOption(null);
    }
  };

  return (
    <section className="dialogue-panel space-y-2.5" aria-label="Muse 对话">
      <div className="flex items-center gap-2 font-semibold text-[11.5px] text-[#6255BF]">
        <MessageCircle size={14} className="shrink-0" />
        <span className="truncate flex-1" title={sync?.label}>
          {task.pool === 'api' ? '生成服务 · 任务结果' : sync ? sync.label + ' · ' + sync.status : 'Muse · 已保存的回复'}
        </span>
        {replies.length > 1 && <select aria-label="查看往期回复" className="cursor-pointer" value={history}
          onChange={e => setHistory(e.target.value)}>
          <option value="">最新回复</option>
          {replies.slice(0,-1).map((_, i) => <option key={i} value={i}>第 {i + 1} 条</option>)}
        </select>}
        {(linked || task.pool === 'accounts') && open && (
          <button className="project-link" onClick={open}>
            {muse?.state === 'needs_approval' ? '去 Muse 原页' : '回到 Muse'}
            <ArrowUpRight size={12} />
          </button>
        )}
        {sync && !task.pool && <button className="text-[#6C7290] hover:text-[#B8204B]" onClick={stop}>{linked ? '停止同步' : '关闭提示'}</button>}
      </div>
      {approval && (
        <div className="dialogue-approval space-y-2" role="status">
          <div className="space-y-1">
            <div className="flex items-center justify-between gap-2 flex-wrap">
              <strong className="flex items-center gap-1.5">
                <ShieldAlert size={15} />
                {linked ? '待你授权' : '曾请求授权'} · {approval.title || '创建公开链接'}
                {pendingCount > 1 && (
                  <span className="ml-1 rounded-full bg-[#885011]/12 px-1.5 py-0.5 text-[10.5px] font-bold">
                    共 {pendingCount} 项
                  </span>
                )}
              </strong>
              {(approval.requestedAt || task.updatedAt) && (
                <time
                  dateTime={approval.requestedAt || task.updatedAt}
                  className="text-[11px] font-semibold opacity-75 tabular-nums shrink-0"
                >
                  {formatTaskFullTime(approval.requestedAt || task.updatedAt)}
                </time>
              )}
            </div>
            <div className="select-text break-all font-semibold">
              {[approval.file, approval.size, approval.expires].filter(Boolean).join(' · ')}
            </div>
            {approval.summary && (
              <p className="text-[12px] opacity-90 select-text break-words">{approval.summary}</p>
            )}
            <p className="text-[11.5px] opacity-85">
              {canDirectDecide
                ? '可直接在此通过纯协议提交审批，无需打开网页；若涉及公开链接请先确认内容无误。'
                : '任何拿到链接的人都能访问。请回 Muse 原页核对并决定是否允许。'}
            </p>
          </div>
          {canDirectDecide && (
            <div className="flex items-center gap-2 pt-0.5 flex-wrap">
              <button
                type="button"
                disabled={deciding !== null}
                onClick={() => void submitDecision('allow_once')}
                className="inline-flex items-center gap-1.5 rounded-full bg-[#117561] text-white px-3.5 h-7.5 text-[11.5px] font-bold shadow-sm hover:bg-[#0D5E4E] transition disabled:opacity-55 cursor-pointer"
              >
                <Check size={13} />
                {deciding === 'allow_once'
                  ? '正在批准…'
                  : pendingCount > 1
                    ? `允许全部 (${pendingCount})`
                    : '允许一次'}
              </button>
              <button
                type="button"
                disabled={deciding !== null}
                onClick={() => void submitDecision('deny')}
                className="inline-flex items-center gap-1.5 rounded-full bg-white/90 text-[#9E1C44] border border-[#9E1C44]/25 px-3.5 h-7.5 text-[11.5px] font-bold hover:bg-[#FFF0F4] transition disabled:opacity-55 cursor-pointer"
              >
                <X size={13} />
                {deciding === 'deny'
                  ? '正在拒绝…'
                  : pendingCount > 1
                    ? '全部拒绝'
                    : '拒绝'}
              </button>
            </div>
          )}
        </div>
      )}
      {muse?.state === 'approval_closed' && <p className="text-[12px] text-[#595F7D]">授权已处理，正在等待 Muse 继续输出成品…</p>}
      {muse?.state === 'request_limit' && !task.workflow && <div className="dialogue-approval" role="status">
        <strong>{limitLabels[muse.limitKind ?? 'unknown']}</strong>
        <p>{muse.limitKind === 'request' ? '请先保存已生成的版本，再核对本次还有哪些片段没启动。' :
          muse.limitKind === 'quota' && task.context === 'portable' ?
            '仅见额度提示，仍需核实本段是否启动。确认失败后才能重建上下文并换号。' :
          '请回原对话核实进度和恢复条件，先保存已有素材。此任务不会自动重试或换号。'}</p>
      </div>}
      {item && <div className="dialogue-reply space-y-2" key={item.at}>
        <div className="text-[11px] text-[#656988] flex gap-2">
          <span>{item.source === 'manual' ? '手动补录' : 'Muse 回复'}</span>
          <time dateTime={item.at} className="tabular-nums">{formatTaskFullTime(item.at)}</time>
          {latest && muse?.state === 'answered' && <span>已回复 Muse</span>}
        </div>
        {item.text && <p className="leading-[1.7] whitespace-pre-wrap select-text break-words">{item.text}</p>}
        {!!item.media.length && <div className="flex flex-wrap gap-2">
          {item.media.map((m,i) => <span key={i} className="dialogue-media select-text">
            {m.kind === 'video' ? <Film size={13} /> : m.kind === 'audio' ? <Music size={13} /> : <ImageIcon size={13} />}
            <span className="truncate" title={m.label}>{m.label}</span>
          </span>)}
        </div>}
        {!!item.expires.length && <p className="text-[11.5px] select-text text-[#805613]">过期时间 · {item.expires.join('、')}</p>}
        {item.file && (
          <div className="flex items-center gap-2 flex-wrap">
            <span className="text-[11.5px] text-[#656988] shrink-0">本地文件</span>
            <ProjectFileChip
              path={joinProjectPath(baseDir, item.file)}
              versionKey={item.at}
              onPreview={onPreviewFile}
            />
          </div>
        )}
        {!!item.options.length && <div className="space-y-1.5 select-text">
          <div className="text-[11.5px] text-[#6159A2]">
            {canDirectReplyOption
              ? '待决策 · 点击选项直接回复 Muse（无需打开网页）'
              : latest && (muse?.state === 'awaiting_decision' || muse?.state === 'request_limit')
                ? '待决策 · 请在 Muse 原页选择'
                : '当时的选项'}
          </div>
          {canDirectReplyOption ? (
            <div className="flex flex-col gap-1.5">
              {item.options.map((option, i) => (
                <button
                  key={i}
                  type="button"
                  disabled={sendingOption !== null}
                  onClick={() => void submitOption(option)}
                  className="dialogue-option text-left flex items-center justify-between gap-2 hover:bg-[#ECE8FE] hover:border-[#6E5FF2]/35 transition cursor-pointer disabled:opacity-55"
                >
                  <span>{i + 1}　{option}</span>
                  <span className="shrink-0 text-[11px] font-bold text-[#594AE0]">
                    {sendingOption === option ? '发送中…' : '点击发送'}
                  </span>
                </button>
              ))}
            </div>
          ) : (
            item.options.map((option, i) => <p key={i} className="dialogue-option">{i + 1}　{option}</p>)
          )}
        </div>}
      </div>}
    </section>
  );
}
