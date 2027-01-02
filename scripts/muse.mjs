#!/usr/bin/env node
// 只交换项目文件，不连接 Muse。等待结束后可用相同的 id、version 继续 wait。
import { createHash, randomUUID } from 'node:crypto';
import { linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';

const usage = 'info、task submit draft.json [--wait] 、task status|wait ID VERSION [--after-approval] 、task respond ID VERSION answer.json [--wait] 或 worker resume codex|claude|gemini|antigravity，指定 --root 项目目录 [--group 分组] [--timeout 秒，0 或省略为不限时]';
const PUBLIC_STORAGE_PROMPT_RE = /临时存储|臨時存儲|一時ストレージ|muse\s*(?:temp(?:orary)?\s*)?storage|48\s*(?:小时|小時|時間|hours?|hrs?|시간|stunden|heures|horas|ore|часов).{0,16}(?:下载|下載|ダウンロード|download|링크|link|lien|enlace|ссылк)|公开(?:下载)?链接|公開(?:下載)?(?:連結|鏈接)|公開(?:ダウンロード)?リンク|public\s*(?:download\s*)?link|temporary\s*storage|공개\s*(?:다운로드\s*)?링크|öffentliche[rn]?\s*link|lien\s*public|enlace\s*público|link\s*público|link\s*pubblico|публичн\w*\s*ссылк/i;
const CLI_WORKERS = ['codex', 'claude', 'gemini', 'antigravity'];
const fail = message => { throw new Error(message); };
const stat = file => lstatSync(file, { throwIfNoEntry: false });
const text = s => typeof s === 'string' && s.trim().length > 0;

function part(name) {
  if (!text(name) || name !== name.trim() || name.startsWith('.') || /[\\/:\x00-\x1f]/.test(name)) {
    fail('只接受项目内的普通目录名或文件名');
  }
  return name;
}

// 每次轮询都从项目根目录重新检查各级目录，不通过符号链接读取回执或成品。
function directory(root, names, create = false) {
  let dir = root;
  if (!stat(dir)?.isDirectory()) fail('项目根目录不存在或为符号链接');
  for (const name of names) {
    dir = join(dir, part(name));
    let info = stat(dir);
    if (!info && create) {
      try { mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
      info = stat(dir);
    }
    if (info && !info.isDirectory()) fail('目录被文件或符号链接占用');
  }
  return dir;
}

function localFile(root, dirs, relative) {
  if (!text(relative)) fail('文件路径不能为空');
  const parts = relative.split('/');
  const name = part(parts.pop());
  const path = join(directory(root, [...dirs, ...parts]), name);
  const info = stat(path);
  if (info && !info.isFile()) fail('需要普通文件，不能使用符号链接');
  return { path, size: info?.size };
}

function small(path) {
  const info = stat(path);
  if (!info?.isFile() || info.size > 256 * 1024) fail('需要不超过 256 KiB 的普通 JSON 文件');
  return readFileSync(path, 'utf8');
}

function publish(path, source, draft) {
  const temp = path + '.' + randomUUID() + '.tmp';
  writeFileSync(temp, source, { flag: 'wx', mode: 0o600 });
  try {
    linkSync(temp, path);
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    if (!isDeepStrictEqual(JSON.parse(small(path)), draft)) fail('任务编号与版本冲突，请增加版本号');
  } finally {
    unlinkSync(temp);
  }
}

function locate(dir, id, version) {
  if (!stat(dir)) return;
  let found;
  for (const name of readdirSync(dir)) {
    if (!name.endsWith('.json') || name.startsWith('.')) continue;
    const path = join(dir, name);
    const task = JSON.parse(small(path));
    if (typeof task?.id !== 'string' || task.id.toLowerCase() !== id.toLowerCase() || task.version !== version) continue;
    if (task.id !== id || found && !isDeepStrictEqual(task, found.task)) fail('任务编号与版本冲突，请检查大小写和重复任务');
    found = { path, task };
  }
  return found;
}

function validate(task, root, dirs, downloads) {
  if (![task.agent, task.title, task.prompt].every(text)) fail('任务需要 agent、title、prompt');
  if (task.account != null && typeof task.account !== 'string') fail('account 应为账号名称');
  if (task.dispatch != null && (task.dispatch !== 'send' || task.agent.trim() !== task.agent ||
      !task.pool && (!text(task.account) || task.account.trim() !== task.account) || !['existing', 'portable'].includes(task.context))) {
    fail('自动提交需要有效的 agent、账号名称和 context');
  }
  if (task.pool !== undefined && (!['accounts', 'api', 'cli'].includes(task.pool) || task.dispatch !== 'send' ||
      task.context !== 'portable' || task.account || task.fallbackAccounts !== undefined)) fail('后台任务不指定账号或备用列表');
  if (task.pool === 'cli') {
    if (!CLI_WORKERS.includes(task.worker)) fail('本地 CLI 任务须指定有效的 worker（codex / claude / gemini / antigravity）');
  } else if (task.worker !== undefined) {
    fail('worker 仅适用于 pool 为 cli 的本地 CLI 协作任务');
  }
  if (task.session !== undefined && (task.pool !== 'cli' || !text(task.session) || !/^[A-Za-z0-9_.-]{1,64}$/.test(task.session))) {
    fail('session 标签仅适用于 CLI 任务，允许 1 到 64 位字母、数字、点、横线或下划线');
  }
  if (task.model !== undefined && (task.pool !== 'cli' || !text(task.model) || !/^[A-Za-z0-9._:/-]{1,80}$/.test(task.model))) {
    fail('model 仅适用于 CLI 任务，请填写有效的模型标识');
  }
  const { duration, aspect_ratio, resolution } = task;
  const video = /\.(mp4|webm)$/i.test(task.output || '');
  const audio = /\.(wav|mp3|m4a|ogg|flac)$/i.test(task.output || '');
  const musePool = task.pool === 'accounts' || task.pool === 'api';
  if (duration !== undefined && (!musePool || !(video || audio) || !Number.isSafeInteger(duration) || duration < 1)) fail('请填写后台视频或音频的正整数时长');
  if (resolution !== undefined && (!musePool || !video || typeof resolution !== 'string' || !/^[1-9]\d{2,3}p$/i.test(resolution))) fail('请核对后台视频分辨率');
  if (aspect_ratio !== undefined && (!musePool || audio || !['9:16','16:9','1:1'].includes(aspect_ratio))) fail('请核对后台任务画幅');
  if (task.parent !== undefined) fail('后续版本由工作台创建');
  if (task.after !== undefined && (!text(task.after) || !/^[A-Za-z0-9_-]{1,64}$/.test(task.after) ||
      task.after.toLowerCase() === task.id.toLowerCase())) fail('前置片段编号无效');
  if (task.maxRevisions !== undefined && (!Number.isSafeInteger(task.maxRevisions) || task.maxRevisions < 0)) fail('返修次数无效');
  const fallback = task.fallbackAccounts ?? [];
  if (!Array.isArray(fallback) || fallback.some(a => !text(a) || a.trim() !== a) ||
      new Set([task.account, ...fallback]).size !== fallback.length + 1 ||
      (fallback.length && task.context !== 'portable')) fail('请检查 fallbackAccounts');
  const refs = task.references ?? [];
  if (!Array.isArray(refs) || refs.length > 64) fail('references 最多 64 项');
  if (task.context === 'portable') {
    if (task.pool === 'cli') {
      if (refs.length > 16) fail('本地 CLI 协作任务最多引用 16 份参考文件');
    } else if (!task.pool && (!text(task.account) || task.account.trim() !== task.account) ||
        refs.length > 8 || !/\.(mp4|webm|png|jpe?g|webp|wav|mp3|m4a|ogg|flac)$/i.test(task.output)) {
      fail('请指定账号、图片/视频/音频成品名及最多 8 份素材');
    }
  }
  for (const ref of refs) {
    const file = localFile(root, dirs, ref);
    if (task.dispatch && !file.size) fail('参考文件不存在或为空');
  }
  if (duration || resolution || aspect_ratio) {
    const counts = { 图: 0, 视频: 0, 音频: 0 };
    for (const ref of refs) counts[/\.(mp4|webm|mov)$/i.test(ref) ? '视频' : /\.(wav|mp3|m4a|ogg|flac)$/i.test(ref) ? '音频' : '图']++;
    for (const [label, type, i] of task.prompt.matchAll(/\[(图|视频|音频)(\d+)\]/g)) {
      if (!/^[1-9]\d*$/.test(i) || Number(i) > counts[type]) fail('提示词引用了未提供的附件 ' + label);
    }
  }
  if (task.output) localFile(root, [...dirs, downloads], task.output);
}

async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    root: { type: 'string' }, group: { type: 'string' }, wait: { type: 'boolean' }, timeout: { type: 'string' },
    'after-approval': { type: 'boolean' },
  } });
  const [kind, cmd, arg, v] = positionals;
  if (kind === 'info' && positionals.length === 1 && text(values.root)) {
    const root = resolve(values.root);
    const config = JSON.parse(small(localFile(root, [], 'muse_config.json').path));
    if (config.schema !== 'muse-project-1' || !text(config.name)) fail('项目配置无效');
    const capPath = join(root, '.muse-workbench-capabilities.json');
    const capStat = stat(capPath);
    let cap = null;
    if (capStat) {
      if (capStat.isSymbolicLink() || !capStat.isFile() || capStat.size > 64 * 1024) {
        fail('能力状态文件异常');
      }
      const parsed = JSON.parse(readFileSync(capPath, 'utf8'));
      if (parsed?.schema === 'muse-capabilities-1') cap = parsed;
    }
    return {
      state: 'ok',
      root,
      name: config.name,
      directories: {
        groupsDir: config.groupsDir,
        tasksDir: config.tasksDir,
        resultsDir: config.resultsDir,
        downloadsDir: config.downloadsDir,
      },
      capabilitiesSynced: Boolean(cap),
      paused: cap ? Boolean(cap.paused) : undefined,
      pools: cap?.pools ?? [],
      museAccountsCount: cap?.museAccountsCount ?? 0,
      museParallel: cap?.museParallel ?? 0,
      cliWorkers: cap?.cliWorkers ?? {},
      updatedAt: cap?.updatedAt,
    };
  }
  if (kind === 'worker' && cmd === 'resume' && positionals.length === 3 && text(values.root)) {
    const worker = arg;
    if (!CLI_WORKERS.includes(worker)) fail('不支持的 CLI 类型，请填写 codex / claude / gemini / antigravity');
    const root = resolve(values.root);
    const config = JSON.parse(small(localFile(root, [], 'muse_config.json').path));
    if (config.schema !== 'muse-project-1' || !text(config.name)) fail('项目配置无效');
    const signalPath = join(root, `.muse-cli-resume-${worker}.json`);
    const existingSignal = stat(signalPath);
    if (existingSignal && existingSignal.isSymbolicLink()) fail('恢复信号文件异常');
    const payload = JSON.stringify({ schema: 'muse-cli-resume-1', worker, at: new Date().toISOString() }, null, 2) + '\n';
    const temp = signalPath + '.' + randomUUID() + '.tmp';
    writeFileSync(temp, payload, { flag: 'wx', mode: 0o600 });
    try {
      try { unlinkSync(signalPath); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      linkSync(temp, signalPath);
    } finally {
      try { unlinkSync(temp); } catch (e) { if (e.code !== 'ENOENT') throw e; }
    }
    return { state: 'resume_requested', worker, root };
  }
  const submit = cmd === 'submit';
  if (submit && process.env.MUSE_WORKBENCH_WORKER === '1') {
    fail('当前进程为 Muse Workbench 后台执行 Worker（MUSE_WORKBENCH_WORKER=1），禁止嵌套提交新任务，请直接完成当前任务并交付');
  }
  let respond = cmd === 'respond';
  const wait = cmd === 'wait' || values.wait;
  const afterApproval = Boolean(values['after-approval']);
  const timeout = values.timeout === undefined ? 0 : Number(values.timeout);
  if (kind !== 'task' || !['submit', 'status', 'wait', 'respond'].includes(cmd) || positionals.length !== (submit ? 3 : respond ? 5 : 4) ||
      !text(values.root) || !Number.isFinite(timeout) || timeout < 0 || timeout > 86400) fail(usage);
  const root = resolve(values.root);
  const config = JSON.parse(small(localFile(root, [], 'muse_config.json').path));
  const { groupsDir, tasksDir, resultsDir, downloadsDir } = config;
  if (config.schema !== 'muse-project-1' || !text(config.name)) fail('项目配置无效');
  const names = [tasksDir, resultsDir, downloadsDir].map(s => part(s).normalize().toLowerCase());
  if (new Set(names).size !== names.length || names.some(s => ['muse_config.json', 'muse_workbench.md'].includes(s))) {
    fail('任务、回执和成品目录不能重名或占用项目文件名');
  }
  if ((groupsDir !== '') !== (values.group !== undefined)) fail('请按项目 groupsDir 设置指定或去掉 --group');
  const dirs = groupsDir === '' ? [] : [part(groupsDir), part(values.group)];
  const source = submit ? small(resolve(arg)) : undefined;
  const draft = submit ? JSON.parse(source) : undefined;
  const id = submit ? draft?.id : arg;
  let version = submit ? draft?.version : Number(v);
  if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(id) || !Number.isSafeInteger(version) ||
      version < 1 || (!submit && String(version) !== v)) fail('请检查 id 和正整数版本号');
  const fileName = id + '.v' + version + '.json';
  const readLocation = () => localFile(root, [...dirs, resultsDir], id + '.v' + version + '.json');
  const receiptPath = readLocation().path;
  const found = locate(directory(root, [...dirs, tasksDir]), id, version);
  if (!found && !submit) fail('找不到任务，请核对项目、分组、编号及版本');
  let task = found?.task ?? draft;
  if (submit && !isDeepStrictEqual(task, draft)) fail('任务编号与版本冲突，请增加版本号');
  const warnings = [];
  if (submit && task?.pool === 'accounts' && typeof task.prompt === 'string' && PUBLIC_STORAGE_PROMPT_RE.test(task.prompt)) {
    const warn = '提示词包含「临时存储 / 48小时公开下载链接」要求，会触发 Muse 公开分享授权弹窗；纯协议后台制片会直接从沙箱拉取无压缩原片到 downloadsDir，建议移除该句以实现零点击全自动。';
    warnings.push(warn);
    process.stderr.write(`[muse-workbench] 提示：${warn}\n`);
  }
  let taskPath = found?.path;
  if (!found) {
    if (stat(receiptPath)) fail('已有回执但任务文件缺失，请先核对原任务');
    validate(task, root, dirs, downloadsDir);
    // 统一小写文件名，让并发提交的大小写变体也竞争同一个目标。任务 JSON 保留原文。
    taskPath = join(directory(root, [...dirs, tasksDir], true), fileName.toLowerCase());
    publish(taskPath, source, draft);
  }

  const firstVersion = version;
  const deadline = timeout > 0 ? Date.now() + timeout * 1000 : Number.POSITIVE_INFINITY;
  let notifiedQuotaPause = false;
  let notifiedApprovalWait = false;
  for (;;) {
    const file = readLocation();
    const r = file.size === undefined ? null : JSON.parse(small(file.path));
    if (r !== null && (r.schema !== 'muse-receipt-1' || r.id !== id || r.version !== version ||
        r.agent !== task.agent.trim() || !['pending', 'working', 'delivered'].includes(r.status))) fail('回执与任务不匹配');
    const sub = r?.submission, muse = r?.muse, flow = r?.workflow;
    const info = {
      id, version, firstVersion, taskPath, receiptPath: file.path, account: sub?.account ?? task.account ?? '',
      ...(sub?.worker || task.worker ? { worker: sub?.worker ?? task.worker } : {}),
      ...(sub?.workerSessionId ? { workerSessionId: sub.workerSessionId } : {}),
      ...(sub?.resumeCount ? { resumeCount: sub.resumeCount } : {}),
      ...(sub?.quotaResetAt ? { quotaResetAt: sub.quotaResetAt } : {}),
      ...(sub?.checkpoint ? { checkpoint: sub.checkpoint } : {}),
      status: r?.status, submission: sub?.state, reason: flow?.reason ?? sub?.reason ?? sub?.waiting,
      remoteId: sub?.remoteId, progress: sub?.progress, attempts: sub?.attempts,
      museState: muse?.state, limitKind: muse?.limitKind,
      ...(muse?.approval ? { museApproval: muse.approval } : {}),
      ...(muse?.replies?.length ? { museReply: muse.replies.at(-1) } : {}),
      ...(warnings.length ? { warnings } : {}),
      workflow: flow,
    };
    let state = flow?.phase ?? sub?.state ?? r?.status ?? 'submitted';
    if (r?.status === 'delivered' && r.file) {
      const result = localFile(root, dirs, r.file);
      if (result.size) info.file = result.path;
    }
    if (respond) {
      if (!['review','rebuild'].includes(state) || flow?.owner !== 'cli' || !/^[a-f0-9-]{36}$/.test(flow.ticket)) {
        fail('此版本没有等待命令行回应的请求');
      }
      const source = small(resolve(positionals[4]));
      const answer = JSON.parse(source);
      if (answer?.ticket !== flow.ticket || !text(answer.reason) ||
          !(state === 'review' ? ['accept','revise','block'] : ['rebuild','block']).includes(answer.action)) fail('答复类型或 ticket 不匹配');
      if (state === 'review' && answer.action !== 'block' && (!flow.sha256 || flow.sha256 !== answer.sha256)) fail('请核对审核文件');
      publish(localFile(root, [...dirs, resultsDir], id + '.v' + version + '.' + flow.ticket + '.answer.json').path, source, answer);
      if (!wait) return { ...info, state: 'answered' };
      respond = false;
    }
    if (flow && ['moved','revising'].includes(state) && wait) {
      if (flow.next !== version + 1 || !flow.ticket) fail('后续版本无效');
      const next = locate(directory(root, [...dirs,tasksDir]), id, flow.next);
      const parent = next?.task?.parent;
      if (!parent || parent.version !== version || parent.ticket !== flow.ticket ||
          parent.kind !== (state === 'moved' ? 'rebuild' : 'revise') ||
          next.task.agent !== task.agent || next.task.pool !== task.pool || next.task.worker !== task.worker ||
          next.task.account !== flow.target) fail('后续任务未关联本次处理记录');
      version = flow.next;
      task = next.task;
      taskPath = next.path;
      continue;
    }
    if (flow) {
      if (!['review','rebuild','moved','revising','archived','blocked','no_account','revise'].includes(state)) fail('未知协作阶段');
      if (['review','archived'].includes(state) && (r.status !== 'delivered' || !info.file)) state = 'missing_file';
      if (state === 'archived') {
        if (!/^[a-f0-9]{64}$/.test(flow.sha256)) fail('归档回执没有有效的文件摘要');
        const statInfo = stat(info.file);
        if (!statInfo || statInfo.size > 128 * 1024 * 1024 || statInfo.nlink !== 1 ||
            createHash('sha256').update(readFileSync(info.file)).digest('hex') !== flow.sha256) state = 'changed_file';
        else return { ...info, state };
      }
      if (wait && ['review','rebuild'].includes(state) && flow.owner === 'cli') {
        if (!/^[a-f0-9-]{36}$/.test(flow.ticket)) fail('处理编号无效');
        const answer = localFile(root, [...dirs, resultsDir], id + '.v' + version + '.' + flow.ticket + '.answer.json');
        if (!answer.size) {
          process.exitCode = 4;
          return { ...info, state, needsAnswer: true };
        }
      }
    } else if (r?.status === 'delivered') {
      if (info.file) return { ...info, state: 'delivered' };
      state = 'missing_file';
    } else if (['awaiting_decision', 'needs_approval', 'request_limit', 'failed', 'approval_closed'].includes(muse?.state)) {
      state = muse.state;
    }
    if (!wait) return { ...info, state };
    if (state === 'paused_quota') {
      if (!notifiedQuotaPause) {
        notifiedQuotaPause = true;
        process.stderr.write(`[muse-workbench] ${info.account || info.worker || 'CLI'} 额度不足已暂停，正原地等待切号自动恢复或手动一键恢复（无需重新提交或重复 wait）...\n`);
      }
    } else if (notifiedQuotaPause) {
      notifiedQuotaPause = false;
      process.stderr.write(`[muse-workbench] ${info.account || info.worker || 'CLI'} 已恢复继续执行...\n`);
    }
    const activeSent = !flow && sub?.state === 'sent' && !sub.reason;
    const trackingApproval = activeSent && (
      state === 'approval_closed' ||
      (afterApproval && state === 'needs_approval')
    );
    if (state === 'needs_approval' && trackingApproval) {
      if (!notifiedApprovalWait) {
        notifiedApprovalWait = true;
        process.stderr.write(`[muse-workbench] ${info.account || 'Muse'} 正在等待授权确认，当前进程将原地持续跟踪，授权完成后自动继续接收成品（无需定时轮询或重复 wait）...\n`);
      }
    } else if (notifiedApprovalWait && state !== 'needs_approval') {
      notifiedApprovalWait = false;
      process.stderr.write(`[muse-workbench] ${info.account || 'Muse'} 授权状态已更新，继续等待成品交付...\n`);
    }
    const trackingQuota = (state === 'request_limit' && muse.limitKind === 'quota' && task.context === 'portable' &&
      sub?.state === 'sent' && !sub.reason) || state === 'paused_quota';
    if (!trackingQuota && !trackingApproval && (['blocked','no_account','revise','changed_file','missing_file','held','uncertain','awaiting_decision',
        'needs_approval','request_limit','failed','approval_closed'].includes(state) ||
        (!flow && sub?.reason && !['queued', 'submitting', 'paused_quota'].includes(sub.state)))) {
      process.exitCode = 2;
      return { ...info, state };
    }
    const left = Number.isFinite(deadline) ? deadline - Date.now() : 400;
    if (left <= 0) {
      process.exitCode = 3;
      return { ...info, state: 'timeout', lastState: state, resumable: true };
    }
    await sleep(Math.min(400, left));
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (e) {
  process.exitCode = 1;
  console.log(JSON.stringify({ state: 'error', error: e.message }));
}
