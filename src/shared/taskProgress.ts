import { limitLabels, type ProjectTask } from './collaboration';

export const phaseNames = {
  pending: '待处理', working: '制作中', attention: '需介入', review: '待验收',
  archived: '已归档', history: '历史版本',
};

export type TaskPhase = keyof typeof phaseNames;
type Display = { phase: TaskPhase; label: string };
const badge = (phase: TaskPhase, label: string): Display => ({ phase, label });
const shot = (t: ProjectTask) => t.group + '/' + t.id.toLowerCase();

export function summarizeTasks(tasks: ProjectTask[]) {
  const latest = new Map<string, ProjectTask>();
  for (const task of tasks) {
    if ((latest.get(shot(task))?.version ?? 0) < task.version) latest.set(shot(task), task);
  }
  const current = [...latest.values()];
  const pending = current.filter(t => ['pending','attention'].includes(describeTask(t).phase)).length;
  const archived = current.filter(t => describeTask(t).phase === 'archived').length;
  return { current, pending, archived, successor: (t: ProjectTask) => {
    const newer = latest.get(shot(t));
    return newer && newer.version > t.version ? newer : undefined;
  } };
}

export function describeTask(t: ProjectTask, newer?: ProjectTask): Display {
  const flow = t.workflow;
  if (flow?.phase === 'moved') return badge('history', '已换号 · v' + flow.next);
  if (flow?.phase === 'revising') return badge('history', '已转返修 · v' + flow.next);
  if (newer && !t.sync && !t.queued) return badge('history', '历史版本');
  if (t.fileChanged) return badge('attention', '成品已变更');
  if (t.fileMissing) return badge('attention', '成品缺失');
  if (flow?.phase === 'archived' && t.file) return badge('archived', '已归档');
  if (flow?.phase === 'no_account') return badge('attention', '待备用账号');
  if (flow?.phase === 'rebuild') return badge('working', flow.owner === 'agent' ? '换号 · 重建中' : '换号 · 待重建');
  if (flow?.phase === 'review') return badge('review', flow.owner === 'agent' ? '审核中' : '待验收');
  if (flow?.phase === 'revise') return badge('attention', '待返修');
  if (flow?.phase === 'blocked') return badge('attention', '需要核对');
  if (t.status === 'delivered') return t.file ? badge('review', '待验收') : badge('review', '已交回说明');
  if (t.sync?.stopped) return badge('attention', '同步中断');
  if (t.muse?.state === 'needs_approval') return badge('attention', '待授权');
  if (t.muse?.state === 'approval_closed') return badge('attention', '授权待核实');
  if (t.muse?.state === 'awaiting_decision') return badge('attention', '待决策');
  if (t.muse?.state === 'failed') return badge('attention', '生成失败');
  if (t.muse?.state === 'request_limit') return badge('attention', limitLabels[t.muse.limitKind ?? 'unknown']);
  if (t.submission?.state === 'paused_quota') return badge('attention', '额度暂停 · 待切号');
  if (t.submission?.state === 'uncertain') return badge('attention', '发送待核实');
  if (t.submission?.reason) return badge('attention', t.missing.length ? '缺少素材' : '已暂停');
  if (t.submission?.state === 'submitting') return badge('working', t.pool === 'cli' ? '启动 CLI' : '提交中');
  if (t.submission?.state === 'sent') {
    if (t.pool === 'cli') {
      if (!t.sync) return badge('attention', '执行已中断');
      return badge('working', t.submission.resumeCount ? '续跑中' : t.parent?.kind === 'revise' ? '返修中' : '执行中');
    }
    if (!t.sync) return badge('attention', '待恢复同步');
    if (t.pool && t.submission.progress !== undefined) return badge('working',
      t.submission.progress === 100 ? '收取成品' : (t.parent?.kind === 'revise' ? '返修 ' : '生成 ') + t.submission.progress + '%');
    if (t.sync.status === '正在生成') return badge('working', t.parent?.kind === 'revise' ? '返修中' : '生成中');
    if (t.parent) return badge('working', t.parent.kind === 'revise' ? '返修中' : '新账号已接单');
    return badge('working', t.muse?.state === 'reply' ? '等待成品' : '已发送');
  }
  if (t.waitingFor) return badge('working', '等前段归档');
  if (t.missing.length) return badge('attention', '缺少素材');
  if (t.candidate) return badge('review', '待确认成品');
  if (t.pool && t.sync) return badge('working', t.sync.status);
  if (t.pool === 'cli' && t.submission?.waiting?.includes('额度暂停')) return badge('attention', '等通道恢复');
  if (t.pool && t.submission?.waiting?.startsWith('暂无')) return badge('attention', t.pool === 'api' ? '等待服务' : '等待可用账号');
  if (t.queued) return badge('working', t.parent?.kind === 'rebuild' ? '等待换号' : t.parent ? '返修排队中' : '已排队');
  if (t.submission?.state === 'queued') return badge('attention', '排队已中断');
  return t.status === 'working' ? badge('working', '处理中') : badge('pending', '待处理');
}
