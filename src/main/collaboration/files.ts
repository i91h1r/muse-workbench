import { generationSettings, validateGeneration } from '../../shared/generation';
import { randomUUID } from 'node:crypto';
import { lstat, link, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  CLI_WORKER_KINDS,
  CONFIG_NAME,
  DELIVERABLE_OUTPUT_RE,
  GUIDE_NAME,
  type CliWorkerKind,
  type ProjectConfig,
  type TaskInput,
} from '../../shared/collaboration';

export function message(error: unknown): string {
  if (error instanceof SyntaxError) return 'JSON 格式有误或文件还没写完';
  const code = (error as NodeJS.ErrnoException).code;
  if (code === 'EACCES' || code === 'EPERM') return '请检查文件夹的读写权限';
  if (code === 'ENOENT') return '找不到文件或目录';
  return error instanceof Error ? error.message : '无法读取文件';
}

function required(value: unknown, field: string): string {
  if (typeof value !== 'string' || !value.trim()) throw new Error('请填写 ' + field);
  return value.trim();
}

export function directory(value: string): string {
  if (typeof value !== 'string' || !value.trim() || value.startsWith('.') ||
      value.trim() !== value || /[\\/:\x00-\x1f]/.test(value)) {
    throw new Error('目录名需为单层文件夹名称');
  }
  return value;
}

export function validateConfig(raw: ProjectConfig): ProjectConfig {
  const config = {
    name: required(raw?.name, '项目名'),
    groupsDir: raw.groupsDir === '' ? '' : directory(raw.groupsDir),
    tasksDir: directory(raw.tasksDir),
    resultsDir: directory(raw.resultsDir),
    downloadsDir: directory(raw.downloadsDir),
  };
  const names = [config.tasksDir, config.resultsDir, config.downloadsDir];
  if ([config.groupsDir, ...names].some(n => [CONFIG_NAME, GUIDE_NAME.toLowerCase()].includes(n.toLowerCase()))) {
    throw new Error('目录不能与项目配置或协作指南同名');
  }
  if (new Set(names.map(n => n.normalize().toLowerCase())).size !== names.length) {
    throw new Error('任务、回执和成品需要不同的目录');
  }
  return config;
}

function relativeFile(value: string): string {
  if (typeof value !== 'string' || value.split('/').some(part =>
    !part || part.startsWith('.') || /[\\:\x00-\x1f]/.test(part))) {
    throw new Error('只能选择本组内的相对文件路径');
  }
  return value;
}

export function validateTask(raw: TaskInput): TaskInput {
  if (!/^[A-Za-z0-9_-]{1,64}$/.test(required(raw?.id, 'id')) || raw.id !== raw.id.trim()) {
    throw new Error('id 只能包含 1 到 64 位英文、数字、横线或下划线');
  }
  if (!Number.isSafeInteger(raw.version) || raw.version < 1) throw new Error('version 应为正整数');
  required(raw.prompt, 'prompt');
  const refs = raw.references ?? [];
  if (!Array.isArray(refs) || refs.length > 64) throw new Error('references 需要是最多 64 项的数组');
  if (raw.after !== undefined && (typeof raw.after !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(raw.after) ||
      raw.after.toLowerCase() === raw.id.toLowerCase())) throw new Error('前置片段编号无效');
  if (raw.maxRevisions !== undefined && (!Number.isSafeInteger(raw.maxRevisions) || raw.maxRevisions < 0)) {
    throw new Error('自动返修次数应为非负整数');
  }
  const parent = raw.parent;
  if (parent !== undefined && (!parent || parent.version !== raw.version - 1 || parent.version < 1 ||
      !['rebuild', 'revise'].includes(parent.kind) || !/^[a-f0-9-]{36}$/.test(parent.ticket))) {
    throw new Error('任务来源版本有误');
  }
  if (raw.pool !== undefined && (!['accounts', 'api', 'cli'].includes(raw.pool) || raw.context !== 'portable' ||
      raw.dispatch !== 'send' || raw.account || raw.fallbackAccounts !== undefined)) {
    throw new Error('后台任务须明确标记发送，不指定账号或备用列表');
  }
  if (raw.pool === 'cli') {
    if (!raw.worker || !CLI_WORKER_KINDS.includes(raw.worker)) {
      throw new Error('本地 CLI 任务须指定有效的 worker（codex / claude / gemini / antigravity）');
    }
  } else if (raw.worker !== undefined) {
    throw new Error('worker 仅适用于 pool 为 cli 的本地 CLI 协作任务');
  }
  if (raw.session !== undefined && (raw.pool !== 'cli' || typeof raw.session !== 'string' || !/^[A-Za-z0-9_.-]{1,64}$/.test(raw.session))) {
    throw new Error('session 标签仅适用于 CLI 任务，允许 1 到 64 位字母、数字、点、横线或下划线');
  }
  if (raw.model !== undefined && (raw.pool !== 'cli' || typeof raw.model !== 'string' || !/^[A-Za-z0-9._:/-]{1,80}$/.test(raw.model))) {
    throw new Error('model 仅适用于 CLI 任务，请填写有效的模型标识');
  }
  validateGeneration(raw);
  const fallback = raw.fallbackAccounts;
  if (fallback !== undefined && (raw.context !== 'portable' || !Array.isArray(fallback) ||
      fallback.some(a => typeof a !== 'string' || !a.trim() || a !== a.trim()) ||
      new Set([raw.account, ...fallback]).size !== fallback.length + 1)) throw new Error('请检查备用账号列表');
  if (raw.context === 'portable') {
    if (raw.pool === 'cli') {
      if (refs.length > 16) throw new Error('本地 CLI 协作任务最多引用 16 份参考文件');
    } else if (!raw.pool && (!raw.account || raw.account !== raw.account.trim()) ||
        refs.length > 8 || !DELIVERABLE_OUTPUT_RE.test(raw.output)) {
      throw new Error('独立生成需指定账号、图片/视频/音频成品名，最多 8 份素材');
    }
  }
  return {
    id: raw.id, version: raw.version, title: required(raw.title, 'title'), prompt: raw.prompt,
    agent: required(raw.agent, 'agent'), account: raw.account ? required(raw.account, 'account') : '',
    references: refs.map(relativeFile), output: raw.output ? relativeFile(raw.output) : '',
    ...(raw.dispatch === 'send' && raw.agent === raw.agent?.trim() && raw.account === raw.account?.trim()
      ? { dispatch: raw.dispatch } : {}),
    ...(raw.context === 'existing' || raw.context === 'portable' ? { context: raw.context } : {}),
    ...(raw.pool ? { pool: raw.pool } : {}),
    ...(raw.worker ? { worker: raw.worker as CliWorkerKind } : {}),
    ...(raw.session ? { session: raw.session } : {}),
    ...(raw.model ? { model: raw.model } : {}),
    ...generationSettings(raw),
    ...(fallback ? { fallbackAccounts: fallback } : {}),
    ...(raw.after ? { after: raw.after } : {}),
    ...(raw.maxRevisions !== undefined ? { maxRevisions: raw.maxRevisions } : {}),
    ...(parent ? { parent: { version: parent.version, kind: parent.kind, ticket: parent.ticket } } : {}),
  };
}

// 逐层检查，项目里指向外部的链接也不能作为收件或写入目录。
export async function inspectPath(root: string, relative: string, folder = false) {
  const parts = relativeFile(relative).split('/');
  let current = root;
  for (const [i, part] of parts.entries()) {
    current = join(current, part);
    const info = await lstat(current).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
    if (!info) return;
    if (info.isSymbolicLink()) throw new Error('请使用实际文件或目录，不能使用符号链接');
    if (i === parts.length - 1 && !folder) {
      if (!info.isFile()) throw new Error('需要普通文件');
      return info;
    }
    if (!info.isDirectory()) throw new Error('目录名已被文件占用');
    if (i === parts.length - 1) return info;
  }
}

export async function readSmall(root: string, file: string) {
  const info = await inspectPath(root, file);
  if (!info) return;
  if (info.size > 256 * 1024) throw new Error('文件超过 256 KiB');
  return readFile(join(root, file), 'utf8');
}

export async function saveFile(file: string, text: string | Uint8Array, replace = false) {
  const temp = file + '.' + randomUUID() + '.tmp';
  await writeFile(temp, text, { flag: 'wx', mode: 0o600 });
  try {
    if (replace) await rename(temp, file);
    else await link(temp, file);
  } finally {
    await unlink(temp).catch((e: NodeJS.ErrnoException) => {
      if (e.code !== 'ENOENT') throw e;
    });
  }
}
