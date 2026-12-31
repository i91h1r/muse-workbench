import { useState } from 'react';
import { ArrowUpRight, Film, Image as ImageIcon, MessageCircle, ShieldAlert } from 'lucide-react';
import { limitLabels, type ProjectTask } from '../../../shared/collaboration';

export function dialogueBadge(task: ProjectTask) {
  if (task.status === 'delivered') return;
  if (task.sync?.stopped) return '同步中断';
  if (task.muse?.state === 'needs_approval' && task.sync) return '待你授权';
  if (task.muse?.state === 'request_limit') return limitLabels[task.muse.limitKind ?? 'unknown'];
  if (task.muse?.state === 'awaiting_decision') return '待决策';
}

export function DialoguePanel({ task, open, stop }: {
  task: ProjectTask; open?: () => void; stop: () => void;
}) {
  const { muse, sync } = task;
  const replies = muse?.replies ?? [];
  const [history, setHistory] = useState('');
  const latest = history === '';
  const item = latest ? replies.at(-1) : replies[Number(history)];
  const approval = muse?.approval;
  const linked = sync && !sync.stopped;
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
            {muse?.state === 'needs_approval' ? '去 Muse 授权' : '回到 Muse'}
            <ArrowUpRight size={12} />
          </button>
        )}
        {sync && !task.pool && <button className="text-[#6C7290] hover:text-[#B8204B]" onClick={stop}>{linked ? '停止同步' : '关闭提示'}</button>}
      </div>
      {approval && (
        <div className="dialogue-approval space-y-1" role="status">
          <strong className="flex items-center gap-1.5"><ShieldAlert size={15} />{linked ? '待你授权' : '曾请求授权'} · 创建公开链接</strong>
          <div className="select-text break-all">{[approval.file, approval.size, approval.expires].filter(Boolean).join(' · ')}</div>
          <p>任何拿到链接的人都能访问。请回 Muse 原页核对并决定是否允许。</p>
        </div>
      )}
      {muse?.state === 'approval_closed' && <p>授权提示已消失，结果请在 Muse 确认。</p>}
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
          <time>{new Date(item.at).toLocaleString('zh-CN')}</time>
          {latest && muse?.state === 'answered' && <span>已回复 Muse</span>}
        </div>
        {item.text && <p className="leading-[1.7] whitespace-pre-wrap select-text break-words">{item.text}</p>}
        {!!item.media.length && <div className="flex flex-wrap gap-2">
          {item.media.map((m,i) => <span key={i} className="dialogue-media select-text">
            {m.kind === 'video' ? <Film size={13} /> : <ImageIcon size={13} />}
            <span className="truncate" title={m.label}>{m.label}</span>
          </span>)}
        </div>}
        {!!item.expires.length && <p className="text-[11.5px] select-text text-[#805613]">过期时间 · {item.expires.join('、')}</p>}
        {item.file && <p className="select-text break-all">本地文件 · {item.file}</p>}
        {!!item.options.length && <div className="space-y-1.5 select-text">
          <div className="text-[11.5px] text-[#6159A2]">
            {latest && (muse?.state === 'awaiting_decision' || muse?.state === 'request_limit') ? '待决策 · 请在 Muse 原页选择' : '当时的选项'}
          </div>
          {item.options.map((option, i) => <p key={i} className="dialogue-option">{i+1}　{option}</p>)}
        </div>}
      </div>}
    </section>
  );
}
