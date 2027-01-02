import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import type { ProjectTask, ProjectView, TaskInput, Workflow } from '../../shared/collaboration';
import { inspectPath, validateTask } from './files';

export function stage(
  project: ProjectView,
  phase: Workflow['phase'],
  reason: string,
  taskAgent?: string,
): Workflow {
  const useBoundAgent = (!taskAgent || taskAgent === 'Antigravity') && Boolean(project.agents?.Antigravity);
  const owner = phase === 'rebuild' || phase === 'review' ? (useBoundAgent ? 'agent' : 'cli') : undefined;
  return { phase, ticket: randomUUID(), reason, owner, at: new Date().toISOString() };
}

export function checkWorkflow(flow: Workflow) {
  if (!flow || !['rebuild', 'review', 'archived', 'revising', 'moved', 'blocked', 'no_account', 'revise'].includes(flow.phase) ||
      !/^[a-f0-9-]{36}$/.test(flow.ticket) || typeof flow.at !== 'string' || typeof flow.reason !== 'string' ||
      (['review','archived'].includes(flow.phase) && !flow.sha256) ||
      (['review','rebuild'].includes(flow.phase) && !flow.owner) ||
      (['moved','revising'].includes(flow.phase) && (flow.target === undefined || !flow.next)) ||
      (flow.owner !== undefined && !['cli', 'agent'].includes(flow.owner)) ||
      (flow.target !== undefined && typeof flow.target !== 'string') ||
      (flow.sha256 !== undefined && !/^[a-f0-9]{64}$/.test(flow.sha256)) ||
      (flow.next !== undefined && (!Number.isSafeInteger(flow.next) || flow.next < 1))) throw new Error('工作流状态有误');
}

export const hash = (data: Uint8Array) => createHash('sha256').update(data).digest('hex');

export async function fileHash(dir: string, file: string) {
  const info = await inspectPath(dir, file);
  if (!info?.size || info.nlink !== 1 || info.size > 128 * 1024 * 1024) throw new Error('成品缺失、存在链接或超过 128 MiB');
  return hash(await readFile(join(dir, file)));
}

export async function referenceStamp(root: string, dir: string, refs: string[], upload: boolean) {
  const stamps = [];
  for (const file of refs) {
    const stat = await inspectPath(root, join(dir, file));
    if (!stat?.size) throw new Error('参考文件缺失或为空');
    if (upload && stat.nlink !== 1) throw new Error('请使用无硬链接的参考文件');
    stamps.push([stat.dev, stat.ino, stat.size, stat.ctimeMs, stat.mtimeMs]);
  }
  return JSON.stringify(stamps);
}

export type Answer = {
  ticket: string;
  action: 'rebuild' | 'accept' | 'revise' | 'block';
  reason: string;
  sha256?: string;
  standalone?: boolean;
  prompt?: string;
  references?: string[];
};

export function validateAnswer(task: ProjectTask, raw: unknown): Answer {
  const a = raw as Answer;
  const flow = task.workflow!;
  if (!a || a.ticket !== flow.ticket || typeof a.reason !== 'string' || !a.reason.trim() || a.reason.length > 1600 ||
      Object.keys(a).some(k => !['ticket','action','reason','sha256','standalone','prompt','references'].includes(k))) {
    throw new Error('助手答复与本次请求不匹配');
  }
  if (a.action === 'block') return a;
  if (flow.phase === 'review') {
    if (!flow.sha256 || a.sha256 !== flow.sha256 || !['accept','revise'].includes(a.action)) throw new Error('未核对本次成品');
    if (a.action === 'accept' || !task.maxRevisions) return a;
  } else if (flow.phase !== 'rebuild' || a.action !== 'rebuild') throw new Error('需要换号后的独立提示词');
  const allowSamePromptOnPoolRebuild =
    flow.phase === 'rebuild' && a.action === 'rebuild' && Boolean(task.pool) && task.context === 'portable';
  if (a.standalone !== true || typeof a.prompt !== 'string' || !a.prompt.trim() ||
      (!allowSamePromptOnPoolRebuild &&
        a.prompt.normalize().replace(/\s+/g, '') === task.prompt.normalize().replace(/\s+/g, '')) ||
      /^(?:(?:沿用|照着|按|同|接着|继续|再来)(?:刚才|上次|上一[个条段版本]|原来|前面)|(?:continue|same as|as) (?:the )?(?:previous|before|last)|(?:先ほど|前回)の続き|繼續上一)/i.test(a.prompt.trim())) {
    throw new Error('助手未提供可独立使用的新提示词');
  }
  const allowed = new Set(task.references);
  if (a.action === 'revise' && task.file) allowed.add(task.file);
  if (!Array.isArray(a.references) || task.references.length && !a.references.length ||
      a.references.some(r => !allowed.has(r)) || new Set(a.references).size !== a.references.length) {
    throw new Error('助手未核对参考素材或指定了任务以外的文件');
  }
  return a;
}

// 编号、账号、版本、额度和路径全部由工作台决定，助手只给出创作内容和审核意见。
export function successor(task: ProjectTask, answer: Answer, account: string): TaskInput {
  const version = task.version + 1;
  const kind = answer.action === 'revise' ? 'revise' : 'rebuild';
  let output = '';
  if (task.output) {
    const ext = extname(task.output);
    const stem = (ext ? task.output.slice(0, -ext.length) : task.output).replace(/\.v\d+$/, '');
    output = stem + '.v' + version + ext;
  }
  return validateTask({
    ...task, version, account, prompt: answer.prompt!, references: answer.references!, output,
    fallbackAccounts: task.fallbackAccounts?.filter(a => a !== account && a !== task.account),
    maxRevisions: (task.maxRevisions ?? 0) - (kind === 'revise' ? 1 : 0),
    parent: { version: task.version, kind, ticket: answer.ticket }, context: 'portable',
  });
}

export function issue(task: ProjectTask) {
  if (task.fileChanged) return 'changed_file';
  if (task.fileMissing) return 'missing_file';
  if (task.workflow) return task.workflow.phase;
  if (task.sync?.stopped) return 'interrupted';
  if (task.submission?.state === 'uncertain') return 'uncertain';
  if (task.muse?.state === 'failed') return 'failed';
  if (task.submission?.reason) return 'held';
  if (task.submission?.waiting?.startsWith('暂无')) return 'unavailable';
  if (task.muse && ['needs_approval','request_limit','awaiting_decision','approval_closed'].includes(task.muse.state)) return task.muse.state;
}
