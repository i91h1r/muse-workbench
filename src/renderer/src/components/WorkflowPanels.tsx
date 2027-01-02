import { useState } from 'react';
import { ArrowRight, Check, Paperclip, X } from 'lucide-react';
import type { DeskAction, ProjectTask, ProjectView } from '../../../shared/collaboration';
import { describeTask } from '../../../shared/taskProgress';
import { formatTaskFullTime, formatTaskShortTime } from '../utils/formatTime';
import { groupPath, projectError, Sheet } from './ProjectSheets';

type SheetProps = {
  project: ProjectView; onClose: () => void; run: (action: DeskAction, feedback: string) => Promise<void>;
};

export function ReviewSheet({ task, project, onClose, run }: SheetProps & { task: ProjectTask }) {
  const [verdict, setVerdict] = useState<'accept' | 'revise'>('accept');
  const [reason, setReason] = useState('');
  const [file, setFile] = useState('');
  const [error, setError] = useState('');
  const dir = groupPath(project, task);
  const current = file || (!task.fileMissing && task.file) || '';
  return (
    <Sheet title={'验收 · ' + task.id + ' v' + task.version} submitLabel={verdict === 'accept' ? '确认归档' : '记录返修'}
      onClose={onClose} disabled={!reason.trim() || !current && verdict === 'accept'}
      submit={() => run({ type: 'review', root: project.root, key: task.key, verdict, reason, file: file || undefined },
        verdict === 'accept' ? '成品已验收归档' : '已记录返修意见')}>
      <p className="font-bold break-words">{task.title}</p>
      <div className="flex items-center gap-4">
        <label><input type="radio" name="review" checked={verdict === 'accept'} onChange={() => setVerdict('accept')} /> 验收通过</label>
        <label><input type="radio" name="review" checked={verdict === 'revise'} onChange={() => setVerdict('revise')} /> 需要返修</label>
      </div>
      <div className="flex gap-2 items-center">
        <button type="button" className="project-pill shrink-0" onClick={async () => {
          try {
            const picked = await window.museApi.pickProjectResult();
            if (picked) {
              if (!picked.startsWith(dir + '/')) {
                setError('请选择本组目录内的文件');
                return;
              }
              setError('');
              setFile(picked);
            }
          } catch (e) { setError(projectError(e)); }
        }}><Paperclip size={13} />{current ? '更换成品' : '关联成品'}</button>
        <span className="truncate text-[#656988]" title={current}>{current.split('/').pop() || '归档需要本组内的实际文件'}</span>
        {file && <button type="button" aria-label="清除所选成品" className="project-icon shrink-0" onClick={() => { setFile(''); setError(''); }}><X size={13} /></button>}
      </div>
      {error && <p role="alert" className="text-[#B8204B]">{error}</p>}
      <textarea className="project-field resize-none" aria-label="验收意见" rows={4}
        placeholder="记录核对过的画面、接缝或需要修改的地方" maxLength={1600} value={reason} onChange={e => setReason(e.target.value)} />
      <p className="text-[#656988] leading-5">归档保留现有文件位置。手动记录返修只写入意见，不会额外消耗生成额度。</p>
    </Sheet>
  );
}

export function TaskBadge({ task, newer }: {task: ProjectTask; newer?: ProjectTask}) {
  const { phase, label } = describeTask(task, newer);
  return <span className="project-status" data-phase={phase} key={label}>{label}</span>;
}

export function WorkflowPanel({ task, versions, select }: {
  task: ProjectTask; versions: ProjectTask[]; select: (key: string) => void;
}) {
  const flow = task.workflow;
  const notices = task.notices ?? [];
  const latest = versions.at(-1);
  const next = versions.find(v => v.version === flow?.next && v.parent?.ticket === flow?.ticket);
  const phase = describeTask(task).phase;
  if (!flow && versions.length < 2 && !notices.length && !task.waitingFor) return null;
  return (
    <section className="project-trail" data-phase={phase} aria-label="制作记录">
      {versions.length > 1 && <div className="project-versions">
        {versions.map((v,i) => <div key={v.key} className="flex items-center gap-1.5 shrink-0">
          {i > 0 && <ArrowRight size={13} color="#9895B7" />}
          <button
            type="button"
            aria-current={task.key === v.key}
            title={`v${v.version} · ${formatTaskFullTime(v.updatedAt)}`}
            onClick={() => select(v.key)}
          >
            <strong>v{v.version}</strong>
            {v.parent?.kind === 'revise' ? '返修' : v.parent ? '换号' : ''}
            <span>{v.submission?.account || v.account || (v.pool ? '待分配' : '未指定')}</span>
            {v.updatedAt && (
              <time dateTime={v.updatedAt} className="text-[10px] opacity-75 tabular-nums">
                {formatTaskShortTime(v.updatedAt)}
              </time>
            )}
          </button>
        </div>)}
      </div>}
      {latest && task.key !== latest.key && !flow?.next && <p>当前版本为 v{latest.version}，此处保留 v{task.version} 的原始记录。</p>}
      {task.waitingFor && <p>等待 {task.waitingFor} 验收归档{task.queued ? '后自动提交。' : '。'}</p>}
      {flow && <div className="select-text break-words leading-5">
        {flow.phase === 'archived' && <Check size={14} className="inline mr-1" />}
        {flow.next && <strong>{next?.submission?.account || flow.target || '等待分配'} · v{flow.next}　</strong>}
        {task.fileChanged || task.fileMissing ? '原验收文件已变更或丢失，请重新核对。原记录为 ' + flow.reason : flow.reason}
        {flow.at && (
          <time dateTime={flow.at} className="ml-2 text-[10.5px] opacity-70 tabular-nums whitespace-nowrap">
            {formatTaskFullTime(flow.at)}
          </time>
        )}
        {flow.owner === 'cli' && <p>等待提交任务的助手通过命令行回复。</p>}
      </div>}
      {!!notices.length && <div className="flex flex-wrap gap-x-3 gap-y-1 text-[11px]">
        {notices.map(n => <span key={n.agent} data-notice={n.state}>
          {n.agent} · {n.state === 'error' ? '通知失败' : n.state === 'running' ? '正在联络' : '已响应'}
        </span>)}
      </div>}
    </section>
  );
}
