import { createHash } from 'node:crypto';
import { lstat, mkdir, readdir, readFile, unlink } from 'node:fs/promises';
import { basename, extname, join, relative } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  CAPABILITIES_NAME, CLI_WORKER_COMMANDS, CLI_WORKER_KINDS, CLI_WORKER_LABELS,
  CONFIG_NAME as CONFIG, GUIDE_NAME, isMuseRegionRestrictedText, isMuseServiceBusyText, outputMediaKind, type CliWorkerBinaryStatus, type CliWorkerKind, type CliWorkerRuntimeState,
  type CliWorkersSettings, type DeliverableMediaKind, type DeskState, type ProjectCapabilitiesSnapshot, type ProjectChoice, type ProjectConfig,
  type ProjectTask, type ProjectView, type PublicUpload, type TaskInput, type TaskUpdate, type DeskAction, type DialogueTarget,
  type SendResult, type DialogueProbe, type AgentSettings, type AgentName, type PoolInput, museLimitKind, limitLabels,
} from '../../shared/collaboration';
import { summarizeTasks } from '../../shared/taskProgress';
import { parseQuotaRetryAtFromText } from '../../shared/museQuota';
import { asJpeg, asPng } from './png';
import { ProductionPool, type PoolHost, type Lease } from './pool';
import { AgentBridge, runLocalAgent, validateAgents, type AgentRunner } from './agents';
import { CliWorkerManager, validateCliWorkersSettings, type ActiveCliRun } from './cliWorkers';
import { checkWorkflow, fileHash, hash, issue, referenceStamp, stage, successor, validateAnswer } from './workflow';
import { directory, inspectPath, message, readSmall, saveFile, validateConfig, validateTask } from './files';
import { detectMediaFromMagicBytes } from '../downloads/pageMediaScanner';
import { dialogueGuide, guide, originalGuide, previousGuide, v5Guide, v6Guide, v7Guide, v8Guide, v8MultiGuide, v9Guide, v10Guide } from './guide';
import { confirmedQuotaFailure, confirmedRegionRestrictionFailure, confirmedServiceBusyFailure, manualReply, nextDialogue, observe, stopReason, validateDialogue, type ReadDialogue, type Subscription } from './dialogue';

const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
type Project = Pick<ProjectView, 'config' | 'root' | 'paused' | 'agents' | 'pool' | 'cliWorkers'>;
type Receipt = Pick<ProjectTask, 'id' | 'version' | 'agent' | 'status' | 'updatedAt' | 'note' | 'file' | 'muse' | 'submission' | 'workflow'> &
  { schema: 'muse-receipt-1'; digest: string };
type Job = {
  allowed?: Set<string>;
  lease?: Lease;
  resume?: string;
  references?: string;
  ticket?: string;
  tabId?: string;
  sourceTab?: string;
  cliAuthorized?: boolean;
  cliWorker?: CliWorkerKind;
  inheritedSessionId?: string;
};
type Route = {
  root: string; target: DialogueTarget; preview: DialogueProbe; queue: Map<string, Job>;
  active?: { key: string; job: Job; preventRetry?: boolean }; hold?: string; portable: boolean; depleted?: boolean;
};
type SendPrompt = (target: DialogueTarget, prompt: string, preview: DialogueProbe, files: string[]) => Promise<SendResult>;
type Collect = (target: DialogueTarget, prompt: string, sample: DialogueProbe, kind: DeliverableMediaKind) => Promise<Uint8Array | null>;
const reasons = {
  ...limitLabels,
  attachment: '附件未能核对，请检查格式、文件大小和上传状态',
  draft: '输入框有草稿或内容变化，请核对原对话',
  busy: 'Muse 仍在处理上一条消息',
  blocked: '页面有授权提示或无法安全提交，请查看原对话',
  uncertain: '发送结果不确定，请核对原对话，勿重复提交',
  missing: '原对话或输入框已变化，请重新核对',
};

const digestOf = (input: TaskInput) => createHash('sha256').update(json(input)).digest('hex');

function parseConfig(text: string): ProjectConfig {
  const raw = JSON.parse(text);
  if (raw?.schema !== 'muse-project-1') throw new Error('已有同名配置，未覆盖。请检查 ' + CONFIG);
  return validateConfig(raw);
}

async function folder(root: string) {
  if (!(await lstat(root)).isDirectory()) throw new Error('项目目录不可用');
}

async function listGroups(root: string, groupsDir: string) {
  if (!groupsDir) return [''];
  if (!await inspectPath(root, groupsDir, true)) throw new Error('找不到分组目录 ' + groupsDir);
  const entries = await readdir(join(root, groupsDir), { withFileTypes: true });
  return entries.filter(d => d.isDirectory() && !d.name.startsWith('.')).map(d => d.name);
}

async function protectReceipts(root: string, before: ProjectConfig, after: ProjectConfig) {
  if (before.groupsDir === after.groupsDir && before.tasksDir === after.tasksDir && before.resultsDir === after.resultsDir) return;
  for (const group of await listGroups(root, before.groupsDir)) {
    const dir = join(root, before.groupsDir, group);
    if (await inspectPath(dir, before.resultsDir, true) &&
        (await readdir(join(dir, before.resultsDir))).some(name => /\.v\d+\.json$/.test(name))) {
      throw new Error('项目已有回执，为保留历史进度，不能更改分组、任务和回执目录');
    }
  }
}

async function readReceipt(dir: string, name: string, input: TaskInput): Promise<{receipt: Receipt; fresh: boolean}> {
  const digest = digestOf(input);
  const text = await readSmall(dir, name);
  if (text !== undefined) {
    const value = JSON.parse(text);
    if (value?.schema !== 'muse-receipt-1' || value.digest !== digest ||
        value.id !== input.id || value.version !== input.version || value.agent !== input.agent ||
        !['pending', 'working', 'delivered'].includes(value.status) || typeof value.updatedAt !== 'string' ||
        (value.note !== undefined && typeof value.note !== 'string') ||
        (value.file !== undefined && typeof value.file !== 'string')) {
      throw new Error('任务与已有回执冲突，请保留原文件并增加版本号');
    }
    if (value.workflow !== undefined) {
      checkWorkflow(value.workflow);
      if (['review','archived'].includes(value.workflow.phase) && (value.status !== 'delivered' || !value.file)) {
        throw new Error('审核或归档回执缺少成品');
      }
    }
    if (value.muse !== undefined) validateDialogue(value.muse);
    if (value.submission !== undefined && (!['held', 'sent', 'uncertain', 'submitting', 'queued', 'paused_quota'].includes(value.submission?.state) ||
        (value.submission.account !== undefined && typeof value.submission.account !== 'string') ||
        (value.submission.worker !== undefined && !CLI_WORKER_KINDS.includes(value.submission.worker)) ||
        (value.submission.workerSessionId !== undefined && typeof value.submission.workerSessionId !== 'string') ||
        (value.submission.resumeCount !== undefined && (!Number.isSafeInteger(value.submission.resumeCount) || value.submission.resumeCount < 0)) ||
        (value.submission.quotaResetAt !== undefined && (typeof value.submission.quotaResetAt !== 'number' || !Number.isFinite(value.submission.quotaResetAt))) ||
        (value.submission.pausedAt !== undefined && typeof value.submission.pausedAt !== 'string') ||
        (value.submission.checkpoint !== undefined && typeof value.submission.checkpoint !== 'string') ||
        (value.submission.remoteId !== undefined && ((input.pool !== 'api' && input.pool !== 'accounts') || typeof value.submission.remoteId !== 'string' ||
          !/^[a-zA-Z0-9_-]{1,160}$/.test(value.submission.remoteId))) ||
        (value.submission.progress !== undefined && (!Number.isInteger(value.submission.progress) ||
          value.submission.progress < 0 || value.submission.progress > 100)) ||
        (value.submission.waiting !== undefined && typeof value.submission.waiting !== 'string') ||
        (value.submission.attempts !== undefined && (!Array.isArray(value.submission.attempts) ||
          !value.submission.attempts.every((a: {account: string; reason: string; at?: string}) =>
            a && typeof a.account === 'string' && typeof a.reason === 'string' &&
            (a.at === undefined || typeof a.at === 'string')))) ||
        (value.submission.reason !== undefined && typeof value.submission.reason !== 'string'))) {
      throw new Error('发送记录格式不正确，请检查回执');
    }
    return { receipt: value, fresh: false };
  }
  const receipt: Receipt = {
    schema: 'muse-receipt-1', id: input.id, version: input.version, agent: input.agent,
    digest, status: 'pending', updatedAt: new Date().toISOString(),
  };
  await saveFile(join(dir, name), json(receipt));
  return { receipt, fresh: true };
}

export class ProjectDesk {
  private projects: Project[];
  private background: boolean;
  private links: Subscription[] = [];
  private routes: Route[] = [];

  private activeJobs = new Map<string, Map<string, Job>>();
  private agents: AgentBridge;
  private pool: ProductionPool;
  private cliWorkers: CliWorkerManager;
  private checkedFiles = new Map<string, { stamp: string; digest: string }>();
  private capabilitySignatures = new Map<string, string>();

  constructor(
    private readonly db: DatabaseSync,
    runner: AgentRunner = runLocalAgent,
    private readonly host?: PoolHost,
    cliOpts?: ConstructorParameters<typeof CliWorkerManager>[1],
  ) {
    this.pool = new ProductionPool(db, host);
    this.agents = new AgentBridge(runner);
    this.cliWorkers = new CliWorkerManager(db, cliOpts);
    const row = db.prepare("SELECT value FROM settings WHERE key = 'projectDesk'").get();
    const saved = row ? JSON.parse(String(row.value)) : {};
    this.projects = saved.projects ?? [];
    this.background = saved.background ?? false;
  }

  private save() {
    const value = json({ projects: this.projects, background: this.background });
    this.db.prepare("INSERT OR REPLACE INTO settings (key, value) VALUES ('projectDesk', ?)").run(value);
  }

  get active() { return this.projects.some(p => !p.paused); }
  get keepRunning() { return this.background && this.active; }
  has(root: string) { return this.projects.some(p => p.root === root); }
  projectRoots() { return this.projects.map(p => p.root); }

  getGlobalPoolStatus(accountIds: string[]) {
    const names = new Map(this.projects.map(p => [p.root, p.config.name]));
    return this.pool.globalStatus(accountIds, names);
  }

  clearPoolCooldown(accountId: string, onlyStates?: readonly import('../../shared/collaboration').MemberState[]) {
    const cleared = this.pool.clearCooldown(accountId, onlyStates);
    let routeCleared = false;
    const allowQuotaClear = !onlyStates || onlyStates.includes('quota');
    for (const route of this.routes) {
      if (route.target.accountId !== accountId) continue;
      if (allowQuotaClear && route.depleted) {
        route.depleted = false;
        if (route.hold === '额度不足') delete route.hold;
        routeCleared = true;
      } else if (!onlyStates && route.hold) {
        delete route.hold;
        routeCleared = true;
      }
    }
    return cleared || routeCleared;
  }

  recordQuotaLimit(
    accountId: string,
    opts?: {
      source?: import('../../shared/museQuota').QuotaLimitSource;
      explicitRetryAtMs?: number;
      errorText?: string;
      taskKind?: DeliverableMediaKind;
    },
  ) {
    return this.pool.recordQuotaLimit(accountId, opts);
  }

  reconcileQuotaSnapshot(accountId: string, snapshot: import('../../shared/museQuota').MuseQuotaSnapshot) {
    return this.pool.reconcileQuotaSnapshot(accountId, snapshot);
  }

  isAccountBusyInPool(accountId: string): boolean {
    return this.pool.occupied(accountId);
  }

  reportBrowserApproval(accountId: string, approval: PublicUpload | null): boolean {
    return this.pool.reportBrowserApproval(accountId, approval);
  }

  reveal(root:string, key:string) {
    const lease=this.activeJobs.get(root)?.get(key)?.lease;
    if (!lease?.worker?.reveal || lease.cancelled || lease.result?.state!=='sent') throw new Error('原任务页面已关闭或尚未提交');
    lease.worker.reveal();
  }

  async decideApproval(root: string, key: string, decision: 'allow_once' | 'deny', approvalId?: string) {
    const project = this.projects.find(p => p.root === root);
    if (!project || project.paused) throw new Error('项目已暂停或解除关联');
    const lease = this.activeJobs.get(root)?.get(key)?.lease;
    if (!lease?.worker?.decideApproval || lease.cancelled || lease.result?.state !== 'sent') {
      throw new Error('当前任务不在活跃协议连接中，请前往 Muse 原页处理授权');
    }
    const result = await lease.worker.decideApproval(decision, approvalId);
    const view: ProjectView = { ...project, tasks: [], errors: [] };
    await this.scanProject(view).catch(() => undefined);
    const task = view.tasks.find(t => t.key === key);
    if (task && task.status !== 'delivered' && !task.workflow && task.muse?.state === 'needs_approval') {
      if (result.remaining === 0) {
        await this.writeReceipt(view, task, {
          muse: { state: 'approval_closed', replies: task.muse.replies ?? [] },
        });
      }
    }
    return result;
  }

  async replyOption(root: string, key: string, option: string) {
    const project = this.projects.find(p => p.root === root);
    if (!project || project.paused) throw new Error('项目已暂停或解除关联');
    const cleanOption = typeof option === 'string' ? option.trim() : '';
    if (!cleanOption || cleanOption.length > 240) throw new Error('无效的选项内容');

    const view: ProjectView = { ...project, tasks: [], errors: [] };
    await this.scanProject(view);
    const task = view.tasks.find(t => t.key === key);
    if (!task) throw new Error('任务不存在或已变更，请刷新');
    if (task.pool !== 'accounts') throw new Error('仅后台账号池任务支持卡片直发选项');
    if (task.status === 'delivered' || task.workflow) throw new Error('该任务已结束或已转交，无法继续回复');
    if (task.submission?.state !== 'sent' || !task.submission.account) {
      throw new Error('该任务尚未绑定已发送账号，请去 Muse 原页处理');
    }
    const latestReply = task.muse?.replies?.at(-1);
    if (!latestReply?.options?.includes(cleanOption)) {
      throw new Error('该选项已失效，请刷新后重试');
    }

    const accountName = task.submission.account;
    const accountId = (project.pool?.members ?? []).find(id => this.host?.name(id) === accountName);
    if (!accountId || !this.host) {
      throw new Error(`账号「${accountName}」已不在本项目后台账号池中，请前往原页操作`);
    }

    const live = this.activeJobs.get(root) ?? new Map<string, Job>();
    this.activeJobs.set(root, live);
    const existingJob = live.get(key);
    const existingLease = existingJob?.lease;
    const canReuseLease = Boolean(
      existingLease &&
      !existingLease.cancelled &&
      existingLease.id === accountId &&
      existingLease.worker?.replyOption,
    );
    if (!canReuseLease && this.pool.occupied(accountId)) {
      throw new Error(`账号「${accountName}」正在执行其他任务，请等待完成后再点击选项`);
    }

    let worker = canReuseLease ? existingLease!.worker! : undefined;
    let newlyOpened = false;
    if (!worker) {
      worker = await this.host.open(accountId, { ...task, prompt: cleanOption });
      newlyOpened = true;
    }
    if (!worker.replyOption) {
      if (newlyOpened) worker.close();
      throw new Error('当前账号通道暂不支持卡片直发选项，请前往 Muse 原页点击');
    }

    const res = await worker.replyOption(cleanOption);
    if (res.state !== 'sent') {
      if (newlyOpened) worker.close();
      if (res.state === 'login') throw new Error(`账号「${accountName}」登录态已失效，请重新登录后再试`);
      if (res.state === 'rate') throw new Error(`账号「${accountName}」请求过于频繁，请稍后再点`);
      if (res.state === 'quota') throw new Error(`账号「${accountName}」额度不足，请换号重试`);
      throw new Error('发送选项失败，请重试或前往 Muse 原页点击');
    }

    const lease = canReuseLease
      ? existingLease!
      : this.pool.attach(view, task, accountId, accountName, worker);
    lease.result = { state: 'sent', ...(res.remoteId ? { remoteId: res.remoteId } : {}) };
    lease.failures = 0;
    lease.downloads = 0;
    lease.sample = undefined;
    lease.preventRetry = false;
    lease.error = false;
    lease.pending = false;
    delete lease.report;
    delete lease.data;

    const allowed = existingJob?.allowed ?? new Set(project.pool?.members ?? [accountId]);
    allowed.add(accountId);
    const job: Job = existingJob ?? { allowed };
    job.allowed = allowed;
    job.references ??= await referenceStamp(root, join(project.config.groupsDir, task.group), task.references, true);
    job.lease = lease;
    live.set(key, job);
    if (res.remoteId) {
      this.pool.remember(view, task, accountId, res.remoteId, job.references, allowed);
    }

    const nextSub = {
      ...task.submission,
      state: 'sent' as const,
      progress: 20,
      ...(res.remoteId ? { remoteId: res.remoteId } : {}),
    };
    delete nextSub.reason;
    delete nextSub.waiting;
    await this.writeReceipt(view, task, {
      status: 'working',
      updatedAt: new Date().toISOString(),
      muse: { state: 'answered', replies: task.muse!.replies },
      submission: nextSub,
    });
  }

  private buildCapabilitiesSnapshot(
    project: Project,
    cliBinaries?: Record<CliWorkerKind, CliWorkerBinaryStatus>,
    cliRuntime?: Record<CliWorkerKind, CliWorkerRuntimeState>,
  ): { signature: string; payload: ProjectCapabilitiesSnapshot } {
    const validMembers = (project.pool?.members ?? []).filter(id => !this.host || Boolean(this.host.name(id)));
    const hasAccounts = !project.pool?.protocolOnly && validMembers.length > 0;
    const hasApi = Boolean(project.pool?.services?.length);
    const cliWorkersOut: ProjectCapabilitiesSnapshot['cliWorkers'] = {};
    let hasCli = false;
    for (const worker of CLI_WORKER_KINDS) {
      const cfg = project.cliWorkers?.[worker];
      const installed = cliBinaries ? cliBinaries[worker]?.installed !== false : true;
      const state = cliRuntime?.[worker]?.state ?? (installed ? 'idle' : 'unavailable');
      if (cfg?.enabled) hasCli = true;
      cliWorkersOut[worker] = {
        enabled: Boolean(cfg?.enabled),
        mode: cfg?.mode === 'readonly' ? 'readonly' : 'edit',
        autoResumeOnSwitch: cfg?.autoResumeOnSwitch !== false,
        installed,
        state,
      };
    }
    const pools: Array<'accounts' | 'api' | 'cli'> = [];
    if (hasAccounts) pools.push('accounts');
    if (hasApi) pools.push('api');
    if (hasCli) pools.push('cli');
    const core = {
      schema: 'muse-capabilities-1' as const,
      paused: project.paused,
      pools,
      museAccountsCount: hasAccounts ? validMembers.length : 0,
      museParallel: hasAccounts ? (project.pool?.parallel ?? 1) : 0,
      cliWorkers: cliWorkersOut,
    };
    const signature = JSON.stringify(core);
    return {
      signature,
      payload: { ...core, updatedAt: new Date().toISOString() },
    };
  }

  private async syncProjectCapabilities(
    project: Project,
    cliBinaries?: Record<CliWorkerKind, CliWorkerBinaryStatus>,
    cliRuntime?: Record<CliWorkerKind, CliWorkerRuntimeState>,
    force = false,
  ): Promise<void> {
    try {
      const capFile = join(project.root, CAPABILITIES_NAME);
      const { signature, payload } = this.buildCapabilitiesSnapshot(project, cliBinaries, cliRuntime);
      const existing = await lstat(capFile).catch(() => null);
      if (existing && (existing.isSymbolicLink() || !existing.isFile())) return;
      if (!force && existing && this.capabilitySignatures.get(project.root) === signature) return;
      await saveFile(capFile, json(payload), Boolean(existing));
      this.capabilitySignatures.set(project.root, signature);
    } catch {
      // 项目目录暂不可写时不阻断主流程
    }
  }

  private async removeProjectCapabilities(root: string): Promise<void> {
    this.capabilitySignatures.delete(root);
    try {
      const capFile = join(root, CAPABILITIES_NAME);
      const info = await lstat(capFile).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 64 * 1024) return;
      const parsed = JSON.parse(await readFile(capFile, 'utf8'));
      if (parsed?.schema === 'muse-capabilities-1') {
        await unlink(capFile).catch(() => undefined);
      }
    } catch {
      // ignore cleanup error
    }
  }

  async setPool(root:string, input:PoolInput) {
    const project=this.projects.find(p=>p.root===root);
    if (!project || project.paused) throw new Error('请先恢复项目收件');
    const prevPool = project.pool;
    if (this.pool.inUse(root)) {
      if (Boolean(input.protocolOnly) !== Boolean(prevPool?.protocolOnly)) {
        throw new Error('后台仍有制作任务，切换纯协议模式请等待本轮结束');
      }
      const nextServiceIds = new Set((input.services ?? []).map((s) => s.id).filter(Boolean));
      const busyRemovedService = (prevPool?.services ?? []).find(
        (s) => !nextServiceIds.has(s.id) && this.pool.occupied(s.id),
      );
      if (busyRemovedService) {
        throw new Error(`服务「${busyRemovedService.name}」正在执行任务，请等待完成后再移除`);
      }
    }
    // 保存授权之前先登记已有文件，不能因新增连接把它们当成新订单。
    const view=(await this.scan()).projects.find(p=>p.root===root)!;
    if (view.errors.length) throw new Error('请先处理项目文件错误');
    if (input.protocolOnly && this.routes.some(r=>r.root===root)) throw new Error('启用纯协议制作前，请关闭此项目的网页自动提交');
    project.pool=this.pool.configure(input, prevPool);
    // 允许运行中热增删账号和并发数：正在生成中的租约不受打断，已取消勾选的账号立即从排队/重建任务的允许集移除；
    // 新增勾选的账号不追溯加入已排队的旧任务，保持既有权限边界。
    const live = this.activeJobs.get(root);
    if (live) {
      const activeAllowedIds = new Set([
        ...project.pool.members,
        ...(project.pool.services ?? []).map((s) => s.id),
      ]);
      for (const job of live.values()) {
        if (!job.allowed) continue;
        for (const id of [...job.allowed]) {
          if (!activeAllowedIds.has(id)) {
            job.allowed.delete(id);
          }
        }
      }
    }
    this.save();
    await this.syncProjectCapabilities(project, undefined, undefined, true);
  }

  setAgents(root: string, agents: AgentSettings) {
    const project = this.projects.find(p => p.root === root);
    if (!project) throw new Error('项目已解除关联');
    const checked = validateAgents(agents);
    if (json(project.agents) !== json(checked)) {
      if (checked.Antigravity !== project.agents?.Antigravity) {
        for (const job of this.activeJobs.get(root)?.values() ?? []) delete job.ticket;
      }
      for (const name of Object.keys(project.agents ?? {}) as AgentName[]) {
        if (checked[name] !== project.agents?.[name]) this.agents.stop(root, undefined, name);
      }
      project.agents = checked;
      this.save();
    }
  }

  async setCliWorkers(root: string, workers: CliWorkersSettings) {
    const project = this.projects.find(p => p.root === root);
    if (!project || project.paused) throw new Error('请先恢复项目收件');
    // 先扫描登记已有任务，启用 CLI 后不把旧文件误当成新订单。
    const view = (await this.scan()).projects.find(p => p.root === root)!;
    if (view.errors.length) throw new Error('请先处理项目文件错误');
    project.cliWorkers = validateCliWorkersSettings(workers);
    this.save();
    const bins = await this.cliWorkers.getBinaries(root).catch(() => undefined);
    await this.syncProjectCapabilities(project, bins, this.cliWorkers.getRuntimeSnapshot(bins), true);
  }

  resumeCliWorker(worker: CliWorkerKind) {
    if (!CLI_WORKER_KINDS.includes(worker)) throw new Error('不支持的 CLI 类型');
    return this.cliWorkers.resumeWorker(worker, 'manual');
  }

  async pauseCliWorker(worker: CliWorkerKind, reason?: string) {
    if (!CLI_WORKER_KINDS.includes(worker)) throw new Error('不支持的 CLI 类型');
    await this.cliWorkers.pauseWorker(worker, reason?.trim() || `${CLI_WORKER_LABELS[worker]} 已手动暂停`, { notify: false });
  }

  dispose(root?: string) {
    this.pool.stop(root);
    this.cliWorkers.stop(root);
    this.agents.stop(root);
    this.checkedFiles.clear();
    if (root) this.activeJobs.delete(root);
    else this.activeJobs.clear();
  }

  removeAccount(accountId: string) {
    this.pool.releaseAccount(accountId);
    for (const route of [...this.routes]) {
      if (route.target.accountId === accountId) this.unroute(route.root, route.target.tabId);
    }
    this.links = this.links.filter(l => l.target.accountId !== accountId);
    let changed = false;
    for (const project of this.projects) {
      if (project.pool?.members.includes(accountId)) {
        project.pool = { ...project.pool, members: project.pool.members.filter(id => id !== accountId) };
        changed = true;
      }
    }
    if (changed) this.save();
  }

  setBackground(enabled: boolean) {
    this.background = enabled;
    this.save();
  }

  async inspect(root: string): Promise<ProjectChoice> {
    await folder(root);
    const text = await readSmall(root, CONFIG);
    const config = text !== undefined ? parseConfig(text) : {
      name: basename(root), groupsDir: '', tasksDir: 'tasks', resultsDir: 'results', downloadsDir: 'downloads',
    };
    return { root, config, existing: text !== undefined };
  }

  async connect(root: string, input: ProjectConfig) {
    const config = validateConfig(input);
    const registered = this.projects.find(p => p.root === root);
    const current = await this.inspect(root);
    const changed = json(current.config) !== json(config);
    if (current.existing && changed && (!registered || json(current.config) !== json(registered.config))) {
      throw new Error('目录配置已变化，请重新选择项目文件夹');
    }
    const rules = await readSmall(root, GUIDE_NAME);
    if (rules !== undefined && ![originalGuide, dialogueGuide, previousGuide, v5Guide, v6Guide, v7Guide, v8Guide, v8MultiGuide, v9Guide, v10Guide, guide].includes(rules)) throw new Error('已有不同内容的 ' + GUIDE_NAME + '，未覆盖');
    if (registered) await protectReceipts(root, registered.config, config);
    if (config.groupsDir) {
      if (!await inspectPath(root, config.groupsDir, true)) {
        await mkdir(join(root, config.groupsDir));
      } else if (changed) {
        for (const group of await listGroups(root, config.groupsDir)) {
          const dir = join(root, config.groupsDir, group);
          if (await inspectPath(dir, config.tasksDir, true)) {
            await inspectPath(dir, config.resultsDir, true);
            await inspectPath(dir, config.downloadsDir, true);
          }
        }
      }
    } else {
      await this.createInboxes(root, config);
    }
    if (rules === undefined) await saveFile(join(root, GUIDE_NAME), guide);
    if (!current.existing || changed) {
      await saveFile(join(root, CONFIG), json({ schema: 'muse-project-1', ...config }), current.existing);
    }
    if (registered && changed) {
      this.dispose(root);
      this.routes = this.routes.filter(r => r.root !== root);
      this.links = this.links.filter(l => l.root !== root);
    }
    if (registered) registered.config = config;
    else this.projects.push({ root, config, paused: false });
    this.save();
    const targetProject = this.projects.find(p => p.root === root);
    if (targetProject) {
      await this.syncProjectCapabilities(targetProject, undefined, undefined, true);
    }
  }

  private async createInboxes(dir: string, config: ProjectConfig) {
    const missing: string[] = [];
    for (const name of [config.tasksDir, config.resultsDir, config.downloadsDir]) {
      if (!await inspectPath(dir, name, true)) missing.push(name);
    }
    for (const name of missing) await mkdir(join(dir, name));
  }

  unlink(root: string) {
    const old=this.projects.find(p=>p.root===root)?.pool;
    if (old) this.pool.configure({members:[],parallel:1},old);
    this.dispose(root);
    this.routes = this.routes.filter(r => r.root !== root);
    this.links = this.links.filter(link => link.root !== root);
    this.projects = this.projects.filter(p => p.root !== root);
    if (!this.projects.length) this.background = false;
    this.save();
    void this.removeProjectCapabilities(root);
  }

  pause(root: string, paused: boolean) {
    const project = this.projects.find(p => p.root === root);
    if (!project) throw new Error('项目已解除关联');
    project.paused = paused;
    if (paused) {
      this.dispose(root);
      this.links = this.links.filter(link => link.root !== root);
      this.routes = this.routes.filter(r => r.root !== root);
    }
    this.save();
    void this.syncProjectCapabilities(project, undefined, undefined, true);
  }

  async route(root: string, target: DialogueTarget, preview: DialogueProbe, portable = false) {
    // 先登记目录里已有的任务，开启后只接收新版本。
    const project = (await this.scan()).projects.find(p => p.root === root);
    if (!project || project.paused || project.errors.length) throw new Error('请先恢复收件并处理项目文件错误');
    if (project.pool?.protocolOnly) throw new Error('纯协议项目不能启用网页自动提交');
    if (!preview || !('text' in preview) || stopReason(preview)) throw new Error(stopReason(preview) || '请先核对原对话的最新回复');
    if (!target.accountName || this.pool.occupied(target.accountId) || this.routes.some(r => r.target.tabId === target.tabId ||
        r.target.accountId === target.accountId || r.root === root && r.target.accountName === target.accountName) ||
        this.links.some(l => l.target.tabId === target.tabId && !l.info.stopped)) {
      throw new Error('该账号或标签已有任务，请先关闭原有同步或自动提交');
    }
    this.routes.push({ root, target, queue: new Map(), preview, portable });
  }

  unroute(root: string, tabId: string) {
    for (const [key, job] of this.activeJobs.get(root) ?? []) {
      if (job.tabId !== tabId && job.sourceTab !== tabId) continue;
      for (const route of this.routes) if (route.root === root) route.queue.delete(key);
      this.agents.stop(root, key);
      this.activeJobs.get(root)?.delete(key);
    }
    this.routes = this.routes.filter(r => r.root !== root || r.target.tabId !== tabId);
    this.links = this.links.filter(l => !l.prompt || l.root !== root || l.target.tabId !== tabId);
  }

  async scan(read?: ReadDialogue, send?: SendPrompt, collect?: Collect, runCli = Boolean(send)): Promise<DeskState> {
    const projects: ProjectView[] = [];
    for (const project of this.projects) {
      const view: ProjectView = { ...project, tasks: [], errors: [] };
      projects.push(view);
      if (project.paused) continue;
      try {
        await this.scanProject(view);
      } catch (e) {
        view.errors.push(message(e));
      }
    }
    for (const link of [...this.links]) {
      const project = projects.find(p => p.root === link.root);
      const task = project?.tasks.find(t => t.key === link.key);
      if (!project || !task || task.status === 'delivered') {
        this.links = this.links.filter(item => item !== link);
        continue;
      }
      if (read && !link.info.stopped) {
        const route = link.prompt && this.routes.find(r => r.root === link.root && r.target.tabId === link.target.tabId);
        try {
          const sample = await read(link.target, link.prompt);
          // 授权或额度提示先阻止新任务发送，仍跟踪当前任务。
          if (sample && !('userTurn' in sample)) {
            const limit = 'limit' in sample ? sample.kind ?? 'unknown' : 'text' in sample && museLimitKind(sample.text);
            if (limit === 'quota') {
              this.pool.recordQuotaLimit(link.target.accountId, {
                source: 'route',
                errorText: 'text' in sample ? sample.text : undefined,
                taskKind: outputMediaKind(task.output),
              });
            }
            if (route) {
              if ('approval' in sample || limit) route.hold ??= stopReason(sample);
              if (route.active && ('approval' in sample || limit && limit !== 'quota' ||
                  'text' in sample && (sample.media.length || sample.options.length))) route.active.preventRetry = true;
            }
          }
          const next = observe(link, sample, task);
          if (next && JSON.stringify(next) !== JSON.stringify(task.muse)) {
            if (route && route.active?.key === task.key && task.context === 'portable' &&
                task.status === 'working' && task.submission?.state === 'sent' && sample && 'text' in sample &&
                !sample.streaming && !route.active.preventRetry && !project.errors.length && confirmedQuotaFailure(next)) {
              await this.reassign(project, task, route, route.active.job, next);
              continue;
            }
            if (route && task.submission && next.state === 'failed') {
              route.hold = '生成失败，请核对原对话';
              if (route.active) route.active.preventRetry = true;
              await this.writeReceipt(project, task, { muse: next, submission: { ...task.submission, reason: route.hold } });
            } else await this.writeReceipt(project, task, { muse: next });
          }
          if (route && route.active?.key === task.key && task.context === 'portable' && collect &&
              task.status === 'working' && task.submission?.state === 'sent' && !task.submission.reason &&
              task.muse?.state === 'reply' && sample && 'text' in sample && !sample.streaming &&
              link.recorded === link.sample && sample.media.length && !project.errors.length) {
            const delivered = await this.collectResult(project, task, route, sample, collect);
            if (delivered) {
              this.links = this.links.filter(l => l !== link);
              continue;
            }
          }
        } catch (error) {
          link.info = { ...link.info, status: message(error), stopped: true };
          if (route) route.hold ??= link.info.status;
          if (route && task.submission && !task.submission.reason) {
            try {
              await this.writeReceipt(project, task, { submission: { ...task.submission, reason: link.info.status } });
            } catch (writeError) { project.errors.push(message(writeError)); }
          }
        }
      }
      task.sync = { ...link.info };
    }
    if (!this.projects.length) {
      return { projects, background: this.background };
    }
    const firstRoot = this.projects.find(p => !p.paused)?.root ?? this.projects[0]?.root;
    const cliBinaries = await this.cliWorkers.getBinaries(firstRoot).catch(() => undefined);
    const autoResumeEnabled: Partial<Record<CliWorkerKind, boolean>> = {};
    for (const worker of CLI_WORKER_KINDS) {
      const configs = projects
        .filter(p => !p.paused && p.cliWorkers?.[worker]?.enabled)
        .map(p => p.cliWorkers![worker]!);
      autoResumeEnabled[worker] = configs.length > 0 ? configs.some(c => c.autoResumeOnSwitch !== false) : true;
    }
    if (runCli) {
      for (const view of projects) {
        if (!view.paused) await this.checkCliResumeSignals(view);
      }
      await this.cliWorkers.tickAutoResume(autoResumeEnabled, cliBinaries);
    }
    for (const view of projects) {
      if (view.paused || view.errors.length) continue;
      try {
        if (send || runCli) await this.processWorkflows(view);
        await this.checkProgress(view, !!(send || runCli));
        if (send) await this.processPool(view);
        if (runCli) await this.processCliWorkers(view, cliBinaries);
      } catch (error) {
        view.errors.push(message(error));
      }
    }
    for (const route of this.routes) {
      const project = projects.find(p => p.root === route.root)!;
      if (route.depleted && !this.pool.isInCooldown(route.target.accountId)) {
        route.depleted = false;
        if (route.hold === '额度不足') delete route.hold;
      }
      if (!route.hold || route.depleted) {
        try {
          if (project.errors.length) throw new Error('项目文件有变化，请先检查');
          await this.dispatch(route, project, read, send);
        } catch (error) {
          route.hold = message(error);
        }
      }
      const { tabId, accountId, accountName, label } = route.target;
      (project.routes ??= []).push({ tabId, accountId, accountName, label, hold: route.hold, portable: route.portable });
      for (const task of project.tasks) {
        if (route.queue.has(task.key) && !route.hold) task.queued = true;
      }
    }
    for (const view of projects) {
      if (view.pool) {
        view.members=this.pool.info(view);
      }
      if (view.pool || view.cliWorkers) {
        this.showPoolStatus(view);
      }
      if (send) this.notifyAgents(view);
      if (view.agents) for (const task of view.tasks) {
        const notices = this.agents.notices(view.root, task.key);
        if (notices.length) task.notices = notices;
      }
    }
    const cliRuntime = this.cliWorkers.getRuntimeSnapshot(cliBinaries, autoResumeEnabled);
    for (const project of this.projects) {
      if (!project.paused) {
        await this.syncProjectCapabilities(project, cliBinaries, cliRuntime);
      }
    }
    return { projects, background: this.background, cliBinaries, cliRuntime };
  }

  private async checkProgress(view: ProjectView, refresh: boolean) {
    const stats = summarizeTasks(view.tasks);
    for (const t of stats.current) {
      if (t.workflow?.phase !== 'archived' || !t.file || t.fileMissing) continue;
      const dir = join(view.root, view.config.groupsDir, t.group);
      const path = join(dir, t.file);
      try {
        const stamp = await referenceStamp(dir, '', [t.file], true);
        let checked = this.checkedFiles.get(path);
        if (checked?.stamp !== stamp) {
          checked = { stamp, digest: await fileHash(dir, t.file) };
          this.checkedFiles.set(path, checked);
        }
        t.fileChanged = checked.digest !== t.workflow.sha256;
      } catch { t.fileChanged = true; }
    }
    for (const t of view.tasks) {
      if (t.workflow || t.status === 'delivered') continue;
      if (refresh && !t.pool && t.context === 'portable' && t.submission?.state === 'sent' && !t.sync && !t.submission.reason) {
        await this.writeReceipt(view, t, { submission: { ...t.submission, reason: '原任务同步中断，请先核对原对话，勿重发' } });
      }
      if (t.status !== 'pending' || (t.submission && t.submission.state !== 'queued')) continue;
      const route = this.routes.find(r => r.root === view.root && r.queue.has(t.key));
      if (refresh && !route && !t.pool && t.context === 'portable' && t.submission?.state === 'queued') {
        await this.writeReceipt(view, t, { submission: { ...t.submission, state: 'held', reason: '排队已中断，未自动提交' } });
        continue;
      }
      let reason = stats.successor(t) ? '已有更新版本，旧版本不会提交' : '';
      const seen = new Set([t.id.toLowerCase()]);
      let after = t.after;
      while (!reason && after) {
        const id = after.toLowerCase();
        if (seen.has(id)) { reason = '前置片段循环依赖，请检查分镜顺序'; break; }
        seen.add(id);
        const previous = stats.current.find(p => p.group === t.group && p.id.toLowerCase() === id);
        if (previous?.workflow?.phase === 'archived' && previous.file && !previous.fileMissing && !previous.fileChanged) break;
        t.waitingFor = t.after;
        after = previous?.after;
      }
      if (!reason && route?.hold && !route.depleted && t.context === 'portable') reason = route.hold;
      if (reason && (route || t.pool && t.submission?.state==='queued')) {
        route?.queue.delete(t.key);
        delete t.waitingFor;
        await this.writeReceipt(view, t, {
          submission: {
            state: 'held',
            account: t.pool === 'cli' && t.worker ? CLI_WORKER_LABELS[t.worker] : t.account,
            ...(t.pool === 'cli' && t.worker ? { worker: t.worker } : {}),
            reason,
          },
        });
      }
    }
  }

  private async scanProject(view: ProjectView) {
    const { root, config } = view;
    const actual = await this.inspect(root);
    if (!actual.existing || json(actual.config) !== json(config)) {
      throw new Error('共享配置已变化，请重新关联项目目录');
    }
    const { groupsDir } = config;
    for (const group of await listGroups(root, groupsDir)) {
      try {
        const dir = join(root, groupsDir, group);
        if (group) directory(group);
        if (!await inspectPath(dir, config.tasksDir, true)) continue;
        const files = (await readdir(join(dir, config.tasksDir))).filter(f => f.endsWith('.json') && !f.startsWith('.'));
        if (!files.length) continue;
        await this.createInboxes(dir, config);
        await this.readTasks(view, dir, group, files);
      } catch (e) {
        view.errors.push([group, message(e)].filter(Boolean).join(' · '));
      }
    }
    view.tasks.sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.version - a.version);
  }

  private async readTasks(view: ProjectView, dir: string, group: string, files: string[]) {
    const { config } = view;
    const entries = new Map<string, { task: TaskInput; source: string }>();
    const conflicts = new Set<string>();
    for (const filename of files.sort()) {
      const source = join(config.tasksDir, filename);
      try {
        const task = validateTask(JSON.parse(await readSmall(dir, source) ?? ''));
        const key = task.id.toLowerCase() + '.v' + task.version;
        const previous = entries.get(key);
        if (!previous) entries.set(key, { task, source });
        else if (json(previous.task) !== json(task)) {
          conflicts.add(key);
          throw new Error('与 ' + previous.source + ' 编号和版本冲突，请增加版本号');
        }
      } catch (e) {
        view.errors.push(join(group, source) + ' · ' + message(e));
      }
    }
    for (const [key, { task, source }] of entries) {
      if (conflicts.has(key)) continue;
      const id = task.id + '.v' + task.version;
      try {
        const missing = [];
        for (const file of task.references) {
          if (!await inspectPath(dir, file)) missing.push(file);
        }
        const output = task.output && join(config.downloadsDir, task.output);
        const candidate = output && (await inspectPath(dir, output))?.size ? output : undefined;
        const { receipt, fresh } = await readReceipt(dir, join(config.resultsDir, id + '.json'), task);
        const { status, updatedAt, file, note, digest } = receipt;
        const taskKey = join(group, id, digest);
        const item: ProjectTask = {
          ...task, key: taskKey, group, source, missing, candidate, muse: receipt.muse, submission: receipt.submission, workflow: receipt.workflow,
          status, updatedAt, file, note, fileMissing: file ? !(await inspectPath(dir, file))?.size : undefined,
        };
        if (fresh && task.dispatch === 'send' && task.context) {
          // 本机只存任务标识摘要。回执被移走或程序异常退出也不能自动重发。
          const key = createHash('sha256').update(join(view.root, config.groupsDir, group, id).normalize().toLowerCase()).digest('hex');
          const seen = this.db.prepare("INSERT OR IGNORE INTO settings (key, value) VALUES (?, '1')").run('muse-dispatch:' + key);
          const route = this.routes.find(r => r.root === view.root && r.target.accountName === task.account);
          const live = this.activeJobs.get(view.root) ?? new Map<string, Job>();
          this.activeJobs.set(view.root, live);
          const authorized = seen.changes && (!task.parent || live.has(taskKey) && (task.pool || live.get(taskKey)?.tabId === route?.target.tabId));
          const job = live.get(taskKey) ?? {};
          if (authorized) live.set(taskKey, job);
          if (view.pool?.protocolOnly && task.pool!=='api') {
            await this.writeReceipt(view,item,{submission:{state:'held',reason:'本项目仅允许纯协议生成，未发送。请使用 pool 为 api 的独立任务'}});
          } else if (task.pool === 'cli' && task.worker) {
            const label = CLI_WORKER_LABELS[task.worker];
            const enabled = Boolean(authorized && view.cliWorkers?.[task.worker]?.enabled);
            if (enabled) {
              job.cliAuthorized = true;
              job.cliWorker = task.worker;
              await this.writeReceipt(view, item, { submission: { state: 'queued', worker: task.worker, account: label } });
            } else {
              const reason = !authorized
                ? '本机已有处理记录，请核对原任务'
                : `本项目尚未启用 ${label} 后台协作，请在「协作配置」开启`;
              await this.writeReceipt(view, item, { submission: { state: 'held', worker: task.worker, account: label, reason } });
            }
          } else if (task.pool && authorized) {
            job.allowed ??= new Set(this.pool.candidates(view,item).map(member=>member.id));
            const enabled=job.allowed.size>0;
            await this.writeReceipt(view,item,{submission:enabled ? {state:'queued'} :
              {state:'held',reason:task.pool==='api'?'本项目尚未授权生成服务':'本项目尚未授权后台账号'}});
          } else if (authorized && route && (task.context === 'existing' ? !route.hold : route.portable && (!route.hold || route.depleted))) {
            job.tabId = route.target.tabId;
            if (task.context === 'portable') {
              await this.writeReceipt(view, item, { submission: { state: 'queued', account: task.account } });
            }
            route.queue.set(taskKey, job);
          } else if (task.context === 'portable') {
            const reason = !authorized ? '本机已有处理记录，请核对原任务' :
              route?.hold || '请先为主账号开启自动上传和接单，旧任务不会补发';
            await this.writeReceipt(view, item, { submission: { state: 'held', account: task.account, reason } });
          }
        }
        if (task.pool === 'cli' && task.worker && !item.workflow && item.status !== 'delivered' &&
            item.submission?.state === 'paused_quota' && !this.activeJobs.get(view.root)?.has(taskKey)) {
          // 重启恢复：原样恢复额度暂停中的 CLI 任务及其会话 ID 和进度断点，绝不重头重跑。
          const live = this.activeJobs.get(view.root) ?? new Map<string, Job>();
          live.set(taskKey, { cliAuthorized: true, cliWorker: task.worker });
          this.activeJobs.set(view.root, live);
          this.cliWorkers.ensurePausedState(task.worker, {
            reason: item.submission.waiting || `${CLI_WORKER_LABELS[task.worker]} 额度不足已暂停`,
            pausedAt: item.submission.pausedAt,
            quotaResetAt: item.submission.quotaResetAt,
            taskKey,
            root: view.root,
          });
        }
        if ((task.pool==='api' || (task.pool==='accounts' && Boolean(item.submission?.remoteId))) &&
            !item.workflow && item.submission?.state==='sent' && !item.submission.reason &&
            !this.activeJobs.get(view.root)?.has(taskKey)) {
          const resume=this.pool.restore(view,item);
          if (resume) {
            const live=this.activeJobs.get(view.root)??new Map<string,Job>();
            live.set(taskKey,resume);
            this.activeJobs.set(view.root,live);
          }
        }
        view.tasks.push(item);
      } catch (e) {
        view.errors.push(join(group, source) + ' · ' + message(e));
      }
    }
  }

  private async processPool(project:ProjectView) {
    const {root}=project;
    const live=this.activeJobs.get(root);
    const tasks=project.tasks.filter(t=>(t.pool==='accounts' || t.pool==='api') && t.submission && !t.workflow && t.status!=='delivered' && !t.submission.reason);
    this.pool.stop(root,new Set(tasks.map(t=>t.key)));
    const excluded=new Set([...this.routes,...this.links].map(r=>r.target.accountId));
    for (const task of tasks) {
      const job=live?.get(task.key);
      const sub=task.submission!;
      if (!job?.allowed || job.lease?.cancelled) {
        if (['submitting','queued','sent'].includes(sub.state)) {
          await this.writeReceipt(project,task,{submission:{...sub,state:sub.state==='queued'?'held':'uncertain',
            reason:sub.state==='queued'?'原排队已中断，未发送':'原任务已中断，请核实生成结果，勿重复提交'}});
        }
        continue;
      }
      if (task.waitingFor) continue;
      try {
        if (job.lease?.pending) {
          if (Date.now() - job.lease.started! > (job.lease.pendingTimeoutMs ?? 90000)) throw new Error('后台操作超时，请核对当前任务，勿重复提交');
          continue;
        }
        if (!job.lease) {
          if (!this.pool.candidates(project,task).some(m=>job.allowed!.has(m.id) && (!job.resume || job.resume===m.id))) {
            throw new Error('本任务原获准使用的账号或服务已不可用，请核对');
          }
          const lease=this.pool.acquire(project,task,excluded,job.allowed,job.resume);
          if (lease) {
            job.lease=lease;
            if (sub.waiting) await this.writeReceipt(project,task,{submission:{...sub,waiting:undefined}});
          } else {
            const ready = job.resume
              ? this.pool.candidates(project,task).some(m=>m.id===job.resume && job.allowed!.has(m.id) && !excluded.has(m.id))
              : this.pool.available(project,task,job.allowed).some(m=>!excluded.has(m.id));
            const waiting=ready?'等待空闲名额':task.pool==='api'?'暂无可用服务，等待自动复查':'暂无可用账号，等待自动复查';
            if (sub.waiting!==waiting) await this.writeReceipt(project,task,{submission:{...sub,waiting}});
          }
          continue;
        }
        await this.advancePool(project,task,job,job.lease);
      } catch (error) {
        let partialMuse = task.muse;
        try {
          const partial = job.lease?.worker?.getPartialReply?.();
          if (partial && (partial.text || partial.options.length > 0)) {
            const candidate = nextDialogue(
              task.muse,
              { text: partial.text, options: partial.options, expires: [], media: [], streaming: false },
              'muse',
            );
            if (candidate && json(candidate) !== json(task.muse)) {
              partialMuse = candidate;
            }
          }
        } catch {
          // ignore partial reply extraction errors
        }
        if (job.lease) this.pool.release(job.lease);
        delete job.lease;
        this.pool.forget(project, task);
        const previous=task.submission!;
        const state=previous.state==='queued'?'held':previous.state==='submitting'?'uncertain':previous.state;
        await this.writeReceipt(project,task,{
          ...(partialMuse && json(partialMuse) !== json(task.muse) ? { muse: partialMuse } : {}),
          submission:{...previous,state,reason:message(error)},
        });
      }
    }
  }

  private async checkCliResumeSignals(view: ProjectView) {
    for (const worker of CLI_WORKER_KINDS) {
      const file = join(view.root, `.muse-cli-resume-${worker}.json`);
      const info = await lstat(file).catch(() => null);
      if (!info || info.isSymbolicLink() || !info.isFile() || info.size > 4096) continue;
      try {
        const text = await readFile(file, 'utf8').catch(() => undefined);
        await unlink(file).catch(() => undefined);
        if (!text) continue;
        const parsed = JSON.parse(text) as { schema?: string; worker?: string };
        if (parsed?.schema === 'muse-cli-resume-1' && parsed.worker === worker) {
          this.cliWorkers.resumeWorker(worker, 'manual');
        }
      } catch {
        await unlink(file).catch(() => undefined);
      }
    }
  }

  private resolveCliSession(project: ProjectView, task: ProjectTask, job: Job): {
    existingSessionId?: string;
    isPausedResume: boolean;
    isRevisionContinuation: boolean;
    isNamedSessionContinuation: boolean;
    sessionBindingKey?: string;
  } {
    const worker = task.worker!;
    const sub = task.submission!;
    // 1. 同一任务遇额度暂停恢复 -> 强制续接原会话 ID
    if (sub.state === 'paused_quota' && sub.workerSessionId) {
      const bindingKey =
        task.session && task.session !== 'new'
          ? this.cliWorkers.sessionBindingKey(project.root, task.group, worker, task.session)
          : undefined;
      return {
        existingSessionId: sub.workerSessionId,
        isPausedResume: true,
        isRevisionContinuation: false,
        isNamedSessionContinuation: Boolean(bindingKey),
        sessionBindingKey: bindingKey,
      };
    }

    // 2. 同一任务返修 (v1 -> v2) -> 除非显式声明 session: "new"，否则自动继承上一版本会话
    if (task.parent?.kind === 'revise' && task.session !== 'new') {
      const parentTask = project.tasks.find(
        t => t.group === task.group && t.id.toLowerCase() === task.id.toLowerCase() &&
          t.version === task.parent!.version && t.pool === 'cli' && t.worker === worker,
      );
      const inherited = job.inheritedSessionId || parentTask?.submission?.workerSessionId;
      const bindingKey =
        task.session && task.session !== 'new'
          ? this.cliWorkers.sessionBindingKey(project.root, task.group, worker, task.session)
          : undefined;
      if (inherited) {
        return {
          existingSessionId: inherited,
          isPausedResume: false,
          isRevisionContinuation: true,
          isNamedSessionContinuation: Boolean(bindingKey),
          sessionBindingKey: bindingKey,
        };
      }
    }

    // 3. 显式会话组标签 (session !== 'new') -> 同组任务串行复用持久化会话 ID
    if (task.session && task.session !== 'new') {
      const bindingKey = this.cliWorkers.sessionBindingKey(project.root, task.group, worker, task.session);
      const existing = this.cliWorkers.getNamedSession(project.root, task.group, worker, task.session);
      return {
        existingSessionId: existing,
        isPausedResume: false,
        isRevisionContinuation: false,
        isNamedSessionContinuation: Boolean(existing),
        sessionBindingKey: bindingKey,
      };
    }

    // 4. 默认：新独立任务开启全新隔离会话
    return {
      isPausedResume: false,
      isRevisionContinuation: false,
      isNamedSessionContinuation: false,
    };
  }

  private async storeCliResult(project: ProjectView, task: ProjectTask, run: ActiveCliRun) {
    const { root, config } = project;
    const dir = join(config.groupsDir, task.group);
    const groupAbs = join(root, dir);
    const outputName = task.output || `${task.id}.v${task.version}.md`;
    const file = join(config.downloadsDir, outputName);
    const label = CLI_WORKER_LABELS[run.worker];

    await folder(root);
    const input = validateTask(JSON.parse(await readSmall(root, join(dir, task.source)) ?? ''));
    if (digestOf(input) !== basename(task.key)) throw new Error('任务信息有变化');

    let sha256: string;
    const existing = await inspectPath(root, join(dir, file)).catch(() => undefined);
    if (existing?.size) {
      sha256 = await fileHash(groupAbs, file);
    } else {
      let parentDir = join(dir, config.downloadsDir);
      for (const part of outputName.split('/').slice(0, -1)) {
        parentDir = join(parentDir, part);
        if (!await inspectPath(root, parentDir, true)) await mkdir(join(root, parentDir));
      }
      const body = run.outcome?.assistantText?.trim() ||
        (run.outcome?.checkpoint
          ? `# ${task.title}\n\n${label} 已执行完成。\n\n执行步骤：${run.outcome.checkpoint}\n`
          : `# ${task.title}\n\n${label} 已执行完成。\n`);
      const content = body.endsWith('\n') ? body : body + '\n';
      const bytes = Buffer.from(content, 'utf8');
      await saveFile(join(root, dir, file), bytes, false);
      sha256 = hash(bytes);
    }

    const summary = run.outcome?.assistantText?.trim();
    const note = summary
      ? `${label} 已完成交付：${summary.replace(/\s+/g, ' ').slice(0, 260)}`
      : `${label} 已完成交付`;
    const workflow = {
      ...stage(project, 'review', `${label} 已完成并交回结果，等待验收`, task.agent),
      sha256,
    };
    const sub = task.submission!;
    await this.writeReceipt(project, task, {
      status: 'delivered',
      file,
      note,
      workflow,
      updatedAt: workflow.at,
      submission: {
        ...sub,
        state: 'sent',
        worker: run.worker,
        account: label,
        workerSessionId: run.outcome?.workerSessionId ?? sub.workerSessionId,
        checkpoint: run.outcome?.checkpoint ?? sub.checkpoint,
        waiting: undefined,
        reason: undefined,
      },
    });
    return workflow;
  }

  private async processCliWorkers(
    project: ProjectView,
    binaries?: Record<CliWorkerKind, import('../../shared/collaboration').CliWorkerBinaryStatus>,
  ) {
    const { root, config } = project;
    const live = this.activeJobs.get(root);
    const tasks = project.tasks
      .filter(t => t.pool === 'cli' && t.worker && t.submission && !t.workflow && t.status !== 'delivered' && !t.submission.reason)
      .sort((a, b) => {
        // 已暂停待续跑的任务绝对优先于新排队任务，防止乱序
        const ap = a.submission?.state === 'paused_quota' ? 0 : 1;
        const bp = b.submission?.state === 'paused_quota' ? 0 : 1;
        if (ap !== bp) return ap - bp;
        return a.updatedAt.localeCompare(b.updatedAt) || a.version - b.version;
      });

    for (const task of tasks) {
      const worker = task.worker!;
      const label = CLI_WORKER_LABELS[worker];
      const sub = task.submission!;
      const job = live?.get(task.key);
      const taskUid = JSON.stringify([root, task.key]);

      // 1. 先收取已完成的 CLI 后台运行结果
      const completed = this.cliWorkers.takeCompletedRun(taskUid);
      if (completed?.outcome) {
        const outcome = completed.outcome;
        try {
          if (outcome.status === 'completed') {
            const flow = await this.storeCliResult(project, task, completed);
            if (job) job.ticket = flow.ticket;
          } else if (outcome.status === 'paused_quota') {
            const waitingMsg =
              (outcome.error || `${label} 额度不足已暂停`) +
              '（请在 Cockpit Tools 切号；开启自动感知后会自行续跑，或点击一键恢复）';
            await this.writeReceipt(project, task, {
              submission: {
                ...sub,
                state: 'paused_quota',
                worker,
                account: label,
                workerSessionId: outcome.workerSessionId ?? sub.workerSessionId,
                checkpoint: outcome.checkpoint ?? sub.checkpoint,
                pausedAt: new Date().toISOString(),
                quotaResetAt: outcome.quotaResetAt,
                waiting: waitingMsg,
                reason: undefined,
              },
            });
          } else {
            await this.writeReceipt(project, task, {
              submission: {
                ...sub,
                state: 'held',
                worker,
                account: label,
                workerSessionId: outcome.workerSessionId ?? sub.workerSessionId,
                checkpoint: outcome.checkpoint ?? sub.checkpoint,
                waiting: undefined,
                reason: outcome.error || `${label} 执行失败`,
              },
            });
          }
        } catch (err) {
          await this.writeReceipt(project, task, {
            submission: {
              ...sub,
              state: 'held',
              worker,
              account: label,
              waiting: undefined,
              reason: message(err),
            },
          });
        }
        continue;
      }

      // 2. 正在运行中：周期性把捕获到的 workerSessionId 和 checkpoint 落盘，防止意外退出丢断点
      const active = this.cliWorkers.getActiveRun(taskUid);
      if (active) {
        const nextSid = active.workerSessionId ?? sub.workerSessionId;
        const nextCheckpoint = active.checkpointText || sub.checkpoint;
        if (nextSid !== sub.workerSessionId || nextCheckpoint !== sub.checkpoint) {
          await this.writeReceipt(project, task, {
            submission: {
              ...sub,
              workerSessionId: nextSid,
              checkpoint: nextCheckpoint,
            },
          });
        }
        continue;
      }

      // 3. 未运行：核查本机授权（重启后非 paused_quota 的旧任务绝不自动重跑）
      if (!job?.cliAuthorized) {
        if (['queued', 'submitting', 'sent'].includes(sub.state)) {
          await this.writeReceipt(project, task, {
            submission: {
              ...sub,
              state: sub.state === 'queued' ? 'held' : 'uncertain',
              worker,
              account: label,
              waiting: undefined,
              reason: sub.state === 'queued'
                ? '原排队已中断，未启动'
                : '工作台重启导致 CLI 执行中断，请核对已写入文件，勿重复提交',
            },
          });
        }
        continue;
      }

      if (task.waitingFor) continue;

      const cfg = project.cliWorkers?.[worker];
      if (!cfg?.enabled) {
        await this.writeReceipt(project, task, {
          submission: { ...sub, state: 'held', worker, account: label, waiting: undefined, reason: `${label} 已在项目配置中停用` },
        });
        continue;
      }

      const bin = binaries?.[worker];
      if (!bin?.installed || !bin.path) {
        await this.writeReceipt(project, task, {
          submission: { ...sub, state: 'held', worker, account: label, waiting: undefined, reason: `本机未检测到 ${CLI_WORKER_COMMANDS[worker]} 命令，请安装后重试` },
        });
        continue;
      }

      // 通道熔断：额度暂停时冻结该 CLI 的全部排队任务，避免后续任务连续撞墙
      if (this.cliWorkers.isPaused(worker)) {
        if (sub.state === 'queued') {
          const waitText = `${label} 额度暂停中，等待切号恢复后继续排队`;
          if (sub.waiting !== waitText) {
            await this.writeReceipt(project, task, { submission: { ...sub, waiting: waitText } });
          }
        }
        continue;
      }

      if (this.cliWorkers.isWorkerBusy(worker)) {
        if (sub.state === 'queued') {
          const waitText = `等待 ${label} 当前任务完成`;
          if (sub.waiting !== waitText) {
            await this.writeReceipt(project, task, { submission: { ...sub, waiting: waitText } });
          }
        }
        continue;
      }

      // 4. 启动或精准续跑
      try {
        const dir = join(config.groupsDir, task.group);
        const groupAbs = join(root, dir);
        const input = validateTask(JSON.parse(await readSmall(root, join(dir, task.source)) ?? ''));
        if (digestOf(input) !== basename(task.key)) throw new Error('启动前任务文件已变化');
        const stamp = await referenceStamp(root, dir, task.references, false);
        if (job.references && job.references !== stamp) throw new Error('参考文件已变更，请核对');
        job.references = stamp;

        const resolvedSession = this.resolveCliSession(project, task, job);
        const outputName = task.output || `${task.id}.v${task.version}.md`;
        const targetRelOutput = join(config.downloadsDir, outputName);
        if (!resolvedSession.isPausedResume && task.output && await inspectPath(root, join(dir, targetRelOutput))) {
          throw new Error('已有同名成品，请先核对');
        }

        const nextResumeCount = resolvedSession.isPausedResume
          ? (sub.resumeCount ?? 0) + 1
          : (sub.resumeCount ?? 0);

        await this.writeReceipt(project, task, {
          status: 'working',
          updatedAt: new Date().toISOString(),
          submission: {
            ...sub,
            state: 'sent',
            worker,
            account: label,
            workerSessionId: resolvedSession.existingSessionId ?? sub.workerSessionId,
            resumeCount: nextResumeCount || undefined,
            pausedAt: undefined,
            quotaResetAt: undefined,
            waiting: undefined,
            reason: undefined,
          },
        });

        const started = this.cliWorkers.startRun({
          taskUid,
          project,
          task,
          worker,
          mode: cfg.mode,
          binaryPath: bin.path,
          groupDir: groupAbs,
          targetRelOutput,
          targetOutputAbsPath: join(groupAbs, targetRelOutput),
          existingSessionId: resolvedSession.existingSessionId,
          isPausedResume: resolvedSession.isPausedResume,
          isRevisionContinuation: resolvedSession.isRevisionContinuation,
          isNamedSessionContinuation: resolvedSession.isNamedSessionContinuation,
          sessionBindingKey: resolvedSession.sessionBindingKey,
          checkpoint: sub.checkpoint,
        });

        if (started?.workerSessionId && started.workerSessionId !== task.submission?.workerSessionId) {
          await this.writeReceipt(project, task, {
            submission: {
              ...task.submission!,
              workerSessionId: started.workerSessionId,
            },
          });
        }
      } catch (err) {
        await this.writeReceipt(project, task, {
          submission: {
            ...task.submission!,
            state: 'held',
            worker,
            account: label,
            waiting: undefined,
            reason: message(err),
          },
        });
      }
    }
  }

  private showPoolStatus(project:ProjectView) {
    const live=this.activeJobs.get(project.root);
    for (const task of project.tasks) {
      if (!task.pool) continue;
      if (task.pool === 'cli' && task.worker) {
        if (task.submission?.state === 'queued' && live?.has(task.key)) task.queued = true;
        const run = this.cliWorkers.getActiveRun(JSON.stringify([project.root, task.key]));
        if (run && !run.finished && !run.cancelled) {
          task.sync = {
            tabId: 'cli-' + task.worker,
            label: CLI_WORKER_LABELS[task.worker],
            status: run.checkpointText || (task.submission?.resumeCount ? '续跑中' : '执行中'),
          };
        }
        continue;
      }
      if (task.submission?.state==='queued' && live?.has(task.key)) task.queued=true;
      const lease=live?.get(task.key)?.lease;
      if (lease && !lease.cancelled) {
        const revealable = lease.worker?.canReveal ? lease.worker.canReveal() : Boolean(lease.worker?.reveal);
        task.sync={tabId:'pool-'+lease.id,label:lease.account,revealable,
          status:task.submission?.state==='sent'?'正在生成':lease.inspection?'准备提交':'正在检查账号'};
      }
    }
  }

  private async advancePool(project:ProjectView,task:ProjectTask,job:Job,l:Lease) {
    const {root,config}=project;
    const dir=join(config.groupsDir,task.group);
    const sub=task.submission!;
    const finish=()=>{this.pool.release(l);delete job.lease;};
    const taskKind = outputMediaKind(task.output);
    const quota=async (muse?:ProjectTask['muse'], retryAt?: number, errorText?: string)=>{
      const textHint = errorText || muse?.replies.at(-1)?.text;
      this.pool.update(
        l,
        'quota',
        { state: 'quota', preview: null, ...(retryAt ? { retryAt } : {}), ...(textHint ? { errorText: textHint } : {}), taskKind },
      );
      const reason='额度不足，'+(sub.state==='sent'?'生成未启动或失败':'提交未被接受');
      job.allowed!.delete(l.id);
      this.pool.forget(project,task);
      const hasBackup=this.pool.available(project,task,job.allowed!).length>0;
      const workflow=stage(project,hasBackup?'rebuild':'no_account',hasBackup?reason:'额度不足，等待可用的授权账号',task.agent);
      job.ticket=workflow.ticket;
      await this.writeReceipt(project,task,{muse,workflow,updatedAt:workflow.at,submission:{...sub,
        state:sub.state==='sent'?'sent':'held',reason,attempts:[{account:l.account,reason,at:workflow.at}]}});
      finish();
    };
    const regionRestricted = async (muse?: ProjectTask['muse'], errorText?: string) => {
      const textHint = errorText || muse?.replies.at(-1)?.text;
      this.pool.recordRegionRestriction(l.id, { taskKind, errorText: textHint });
      const reason = taskKind === 'video' ? '当前账号受地区限制，无法生成视频' : '当前账号所在地区受限，无法生成';
      job.allowed!.delete(l.id);
      this.pool.forget(project, task);
      const hasBackup = this.pool.available(project, task, job.allowed!).length > 0;
      const workflow = stage(
        project,
        hasBackup ? 'rebuild' : 'no_account',
        hasBackup ? `${reason}，已自动隔离并换号` : `${reason}，等待其他可用账号`,
        task.agent,
      );
      job.ticket = workflow.ticket;
      await this.writeReceipt(project, task, {
        muse,
        workflow,
        updatedAt: workflow.at,
        submission: {
          ...sub,
          state: sub.state === 'sent' ? 'sent' : 'held',
          reason,
          attempts: [{ account: l.account, reason, at: workflow.at }],
        },
      });
      finish();
    };
    const serviceBusy = async (muse?: ProjectTask['muse'], errorText?: string) => {
      // 上游生成服务当前繁忙属于临时拥堵，不破坏周额度记录，仅对当前账号短冷却 2 分钟
      this.pool.update(l, 'rate');
      const reason = '视频/生成服务当前繁忙，本次未产出成品';
      job.allowed!.delete(l.id);
      this.pool.forget(project, task);
      const hasBackup = this.pool.available(project, task, job.allowed!).length > 0;
      if (!hasBackup && muse?.state === 'awaiting_decision' && muse.replies.at(-1)?.options.length) {
        const waitReason = '服务当前繁忙且暂无其他备用号，可直接点击下方按钮重试（无需开网页）';
        await this.writeReceipt(project, task, {
          muse,
          submission: { ...sub, state: sub.state === 'sent' ? 'sent' : 'held', reason: waitReason },
        });
        const optPreview = muse.replies.at(-1)?.options.slice(0, 2).join(' / ') || '';
        this.host?.onAttention?.({
          accountId: l.id,
          accountName: l.account,
          kind: 'awaiting_decision',
          summary: optPreview ? `服务繁忙，可直点选项：${optPreview}` : waitReason,
          taskTitle: task.title,
        });
        finish();
        return;
      }
      const workflow = stage(
        project,
        hasBackup ? 'rebuild' : 'no_account',
        hasBackup
          ? `${reason}，已短冷却 ${l.account} 并自动换号续跑`
          : `${errorText ? reason : '生成服务当前繁忙'}，等待其他可用账号`,
        task.agent,
      );
      job.ticket = workflow.ticket;
      await this.writeReceipt(project, task, {
        muse,
        workflow,
        updatedAt: workflow.at,
        submission: {
          ...sub,
          state: sub.state === 'sent' ? 'sent' : 'held',
          reason,
          attempts: [{ account: l.account, reason, at: workflow.at }],
        },
      });
      finish();
    };
    if (sub.state==='queued') {
      const check=l.inspection;
      if (l.error || !check || check.state!=='ready') {
        const state=check?.state ?? 'offline';
        this.pool.update(l,state,check);
        const event=state;
        for (const agent of Object.keys(project.agents??{}) as AgentName[]) this.agents.start(project,task,agent,event);
        finish();
        return;
      }
      if (task.candidate) throw new Error('已有同名成品，请先核对');
      const input=validateTask(JSON.parse(await readSmall(root,join(dir,task.source))??''));
      if (digestOf(input)!==basename(task.key)) throw new Error('提交前任务已变化');
      const stamp=await referenceStamp(root,dir,task.references,true);
      if (job.references && job.references!==stamp) throw new Error('参考文件已变更，请核对');
      job.references=stamp;
      this.pool.update(l,'ready',check);
      await this.writeReceipt(project,task,{submission:{account:l.account,state:'submitting'}});
      this.pool.run(l,async()=>{l.result=await l.worker!.submit(check.preview,task.references.map(r=>join(root,dir,r)));},600000);
      return;
    }
    if (sub.state==='submitting') {
      const result=l.result?.state ?? 'uncertain';
      if (result==='protocol') {
        await this.writeReceipt(project,task,{submission:{...sub,state:'held',reason:'无法确认服务为纯协议模式，未上传素材，未提交生成'}});
        finish();
        return;
      }
      if (result==='quota') return quota(undefined, l.result?.retryAt, l.result?.errorText);
      if (result==='login' || result==='rate' || result==='offline') {
        this.pool.update(l,result);
        if (result !== 'offline') {
          for (const agent of Object.keys(project.agents??{}) as AgentName[]) this.agents.start(project,task,agent,result);
        }
        await this.writeReceipt(project,task,{submission:{state:'queued'}});
        finish();
        return;
      }
      if (result!=='sent') {
        this.pool.update(l,'blocked');
        throw new Error(reasons[result]);
      }
      const remoteId=l.result?.remoteId;
      if (remoteId) this.pool.remember(project,task,l.id,remoteId,job.references!,job.allowed!);
      await this.writeReceipt(project,task,{status:'working',updatedAt:new Date().toISOString(),
        submission:{...sub,state:'sent',remoteId}});
    }
    if (l.data!==undefined) {
      const flow=await this.storeResult(project,task,l.data);
      job.ticket=flow.ticket;
      this.pool.forget(project,task);
      this.pool.markDelivered(l.id, taskKind);
      this.host?.onAccountActivity?.(l.id, 'delivered');
      finish();
      return;
    }
    if (l.error) {
      if (++l.failures>=3) throw new Error('读取或下载中断，请核对原任务，勿重发');
    } else l.failures=0;
    const report=l.report;
    delete l.report;
    if (report) {
      const {sample,progress,failure,retryAt,errorText,settled,noMediaReply}=report;
      if (failure==='quota') return quota(undefined, retryAt, errorText);
      if (failure==='region') return regionRestricted(undefined, errorText);
      if (failure==='service_busy') {
        const busyMuse = sample && 'text' in sample ? nextDialogue(task.muse, sample, 'muse') : task.muse;
        return serviceBusy(busyMuse, errorText);
      }
      if (failure) {
        if (failure==='login') this.pool.update(l,'login');
        else if (failure==='rate') this.pool.update(l,'rate');
        if (sample && 'text' in sample) {
          const errMuse = nextDialogue(task.muse, sample, 'muse');
          if (errMuse && json(errMuse) !== json(task.muse)) {
            await this.writeReceipt(project, task, { muse: errMuse });
            task.muse = errMuse;
          }
        }
        throw new Error(
          failure==='login'?'服务授权失效，无法查询原任务':
          failure==='rate'?'请求过于频繁，已暂缓该账号接单':'生成失败，请核对服务中的任务',
        );
      }
      if (progress!==undefined && task.submission?.progress!==progress) {
        await this.writeReceipt(project,task,{submission:{...task.submission!,progress}});
      }
      const sampleIsRegionRestricted = Boolean(
        sample && 'text' in sample && !sample.media.length && isMuseRegionRestrictedText(sample.text),
      );
      const sampleIsServiceBusy = Boolean(
        sample && 'text' in sample && !sample.media.length && isMuseServiceBusyText(sample.text),
      );
      if (sample && ('approval' in sample || 'limit' in sample && sample.kind!=='quota' ||
          'text' in sample && (sample.media.length || (sample.options.length && !sampleIsRegionRestricted && !sampleIsServiceBusy)))) l.preventRetry=true;
      const content=sample && 'text' in sample;
      const stable=content && !sample.streaming && (task.pool==='api' || Boolean(settled) || Boolean(noMediaReply) || l.sample===json(sample));
      l.sample=content && !sample.streaming?json(sample):undefined;
      if (stable || !content) {
        const prevMuseState = task.muse?.state;
        const next=nextDialogue(task.muse,sample,'muse');
        if (next && !l.preventRetry && stable && confirmedQuotaFailure(next)) return quota(next);
        if (next && !l.preventRetry && stable && confirmedRegionRestrictionFailure(next)) return regionRestricted(next);
        if (next && !l.preventRetry && stable && confirmedServiceBusyFailure(next)) return serviceBusy(next);
        if (noMediaReply && next) {
          const replyText = next.replies.at(-1)?.text ?? '';
          if (!l.preventRetry && (next.limitKind === 'quota' || museLimitKind(replyText) === 'quota')) {
            return quota(next, parseQuotaRetryAtFromText(replyText), replyText);
          }
          if (!l.preventRetry && isMuseRegionRestrictedText(replyText)) {
            return regionRestricted(next, replyText);
          }
          if (!l.preventRetry && confirmedServiceBusyFailure(next)) {
            return serviceBusy(next, replyText);
          }
          const reason = 'Muse 回复了建议或说明，未生成目标成品（已回传给助手）';
          await this.writeReceipt(project, task, {
            muse: next,
            submission: { ...task.submission!, reason },
          });
          this.pool.forget(project, task);
          this.host?.onAttention?.({
            accountId: l.id,
            accountName: l.account,
            kind: 'reply_no_media',
            summary: next.replies.at(-1)?.text.slice(0, 90) || reason,
            taskTitle: task.title,
          });
          finish();
          return;
        }
        if (next?.state === 'awaiting_decision' && settled) {
          const reason = 'Muse 给出了选项，等待决策（已回传给助手）';
          await this.writeReceipt(project, task, {
            muse: next,
            submission: { ...task.submission!, reason },
          });
          this.pool.forget(project, task);
          if (prevMuseState !== 'awaiting_decision') {
            const optPreview = next.replies.at(-1)?.options.slice(0, 2).join(' / ') || '';
            this.host?.onAttention?.({
              accountId: l.id,
              accountName: l.account,
              kind: 'awaiting_decision',
              summary: optPreview ? `给出了选项：${optPreview}` : 'Muse 给出了建议或选项，等待确认',
              taskTitle: task.title,
            });
          }
          finish();
          return;
        }
        if (next && json(next)!==json(task.muse)) {
          await this.writeReceipt(project,task,{muse:next});
          if (next.state === 'needs_approval' && prevMuseState !== 'needs_approval') {
            const detail = [next.approval?.file, next.approval?.size, next.approval?.expires].filter(Boolean).join(' · ');
            this.host?.onAttention?.({
              accountId: l.id,
              accountName: l.account,
              kind: 'needs_approval',
              summary: detail ? `请求授权：${detail}` : 'Muse 正在等待你的授权确认',
              taskTitle: task.title,
            });
          } else if (next.state === 'awaiting_decision' && prevMuseState !== 'awaiting_decision') {
            const optPreview = next.replies.at(-1)?.options.slice(0, 2).join(' / ') || '';
            this.host?.onAttention?.({
              accountId: l.id,
              accountName: l.account,
              kind: 'awaiting_decision',
              summary: optPreview ? `给出了选项：${optPreview}` : 'Muse 给出了建议或选项，等待确认',
              taskTitle: task.title,
            });
          }
        }
        if (next?.state==='failed') throw new Error('生成失败，请核对原回复');
        if (next?.state==='reply' && stable && sample.media.length) {
          const kind = outputMediaKind(task.output);
          const media=sample.media.filter(m=>m.kind===kind);
          if (media.length!==1) throw new Error('没有唯一匹配成品，请核对');
          if ((l.downloads ?? 0)>=3) throw new Error('下载成品中断，请核对原任务，勿重发');
          l.downloads=(l.downloads ?? 0)+1;
          this.pool.run(l,async()=>{l.data=await l.worker!.collect(sample);},600000);
          return;
        }
      }
    }
    if (!l.worker) throw new Error('无法连接原账号，请核对原任务');
    this.pool.run(l,async()=>{l.report=await l.worker!.read();});
  }

  private availableBackup(project: ProjectView, task: ProjectTask) {
    return task.fallbackAccounts?.map(name => this.routes.find(r => r.root === project.root &&
      r.portable && !r.hold && r.target.accountName === name)).find(Boolean);
  }

  private async reassign(project: ProjectView, task: ProjectTask, route: Route, job: Job, muse?: ProjectTask['muse']) {
    route.hold = '额度不足';
    route.depleted = true;
    route.active = undefined;
    this.pool.recordQuotaLimit(route.target.accountId, {
      source: 'route',
      errorText: muse?.replies.at(-1)?.text,
      taskKind: outputMediaKind(task.output),
    });
    this.links = this.links.filter(l => l.root !== project.root || l.key !== task.key);
    delete task.sync;
    const account = route.target.accountName;
    const failure = muse ? '额度不足，生成未启动或失败' : '额度不足，未提交';
    const workflow = task.candidate ? stage(project, 'blocked', '已有同名成品，请先核对') :
      !this.availableBackup(project, task) ? stage(project, 'no_account', '额度不足，没有可用的备用账号') :
      stage(project, 'rebuild', failure, task.agent);
    job.ticket = workflow.ticket;
    await this.writeReceipt(project, task, { muse, workflow, updatedAt: workflow.at, submission: {
      state: muse ? 'sent' : 'held', account, attempts: [{ account, reason: failure, at: workflow.at }], reason: workflow.reason,
    } });
  }

  private notifyAgents(project: ProjectView) {
    const live = this.activeJobs.get(project.root);
    if (!live || !project.agents || project.paused) return;
    const errorTask = project.errors.length && project.tasks.find(t => live.has(t.key) && !t.workflow?.next);
    for (const task of project.tasks) {
      if (!live.has(task.key)) continue;
      const event = task === errorTask ? 'project_error' : issue(task);
      if (!event || event === 'moved' || (project.errors.length && event !== 'project_error')) continue;
      for (const agent of Object.keys(project.agents) as AgentName[]) {
        if (event === 'review' && agent !== 'Antigravity') continue;
        if (event === 'archived' && agent !== 'Antigravity') continue;
        if ((event === 'review' || event === 'rebuild') && agent === 'Antigravity' &&
            (task.workflow?.owner !== 'agent' || task.workflow.ticket !== live.get(task.key)?.ticket)) continue;
        this.agents.start(project, task, agent, event);
      }
    }
  }

  private async processWorkflows(project: ProjectView) {
    const live = this.activeJobs.get(project.root);
    const { root, config } = project;
    const stats = summarizeTasks(project.tasks);
    for (const task of project.tasks) {
      const job = live?.get(task.key);
      const flow = task.workflow;
      if (task.pool && flow?.phase==='no_account' && job?.ticket===flow.ticket && job.allowed && !stats.successor(task) && this.pool.available(project,task,job.allowed).length) {
        const workflow=stage(project,'rebuild','已有可用账号，请重建本段上下文',task.agent);
        job.ticket=workflow.ticket;
        await this.writeReceipt(project,task,{workflow,updatedAt:workflow.at});
        continue;
      }
      if (!flow || !['rebuild','review'].includes(flow.phase)) continue;
      const prefix = join(config.groupsDir, task.group);
      try {
        if (!live || !job || job.ticket !== flow.ticket) throw new Error('自动处理已中断，请核对原任务。工作台不会重新发送。');
        if (stats.successor(task)) throw new Error('已有更新版本，已停止自动派单');
        let raw: unknown;
        if (flow.owner === 'agent') {
          const call = this.agents.start(project, task, 'Antigravity', flow.phase);
          if (call?.notice.state === 'running') continue;
          if (!call || call.notice.state === 'error') {
            const detail = call?.error ? `（${call.error}）` : '';
            throw new Error(`反重力 CLI 回调失败${detail}，请核对会话、工具权限和媒体解码环境；使用桌面端请清空「独立会话联动」`);
          }
          raw = call.result;
        } else {
          const name = task.id + '.v' + task.version + '.' + flow.ticket + '.answer.json';
          const response = await readSmall(root, join(prefix, config.resultsDir, name));
          if (response === undefined) continue;
          raw = JSON.parse(response);
        }
        const answer = validateAnswer(task, raw);
        if (answer.action === 'block') throw new Error(answer.reason);
        if (flow.phase === 'review' && (!task.file || await fileHash(join(root, prefix), task.file) !== flow.sha256)) {
          throw new Error('审核期间成品发生变化');
        }
        if (answer.action === 'accept' || answer.action === 'revise' && !task.maxRevisions) {
          const workflow = { ...stage(project, answer.action === 'accept' ? 'archived' : 'revise', answer.reason), sha256: flow.sha256 };
          await this.writeReceipt(project, task, { workflow, updatedAt: workflow.at });
          continue;
        }
        const target = task.pool ? undefined : answer.action === 'rebuild' ? this.availableBackup(project, task) :
          this.routes.find(r => r.root === project.root && r.portable && r.target.accountName === task.account);
        if (!task.pool && (!target || target.hold && !target.depleted)) throw new Error('接单账号不可用，请检查自动提交设置');
        const original = validateTask(JSON.parse(await readSmall(root, join(prefix, task.source)) ?? ''));
        if (digestOf(original) !== basename(task.key)) throw new Error('原任务已变更');
        if (job.references !== await referenceStamp(root, prefix, original.references, task.pool !== 'cli')) throw new Error('参考文件已变更，请核对');
        const next = successor(task, answer, target?.target.accountName ?? '');
        const name = next.id + '.v' + next.version;
        const source = join(prefix, config.tasksDir, name.toLowerCase() + '.json');
        const references = await referenceStamp(root, prefix, next.references, task.pool !== 'cli');
        if (await inspectPath(root, join(prefix, config.resultsDir, name + '.json')) ||
            (next.output && await inspectPath(root, join(prefix, config.downloadsDir, next.output))) || await inspectPath(root, source)) {
          throw new Error('新版本已存在，请先核对');
        }
        if (Buffer.byteLength(json(next)) > 256 * 1024) throw new Error('新任务超过 256 KiB');
        await saveFile(join(root, source), json(next));
        const workflow = { ...stage(project, answer.action === 'rebuild' ? 'moved' : 'revising', answer.reason),
          ticket: flow.ticket, next: next.version, target: next.account, sha256: flow.sha256 };
        await this.writeReceipt(project, task, { workflow, updatedAt: workflow.at });
        // 新任务和原回执都写入成功才能接单。重启或目录中伪造的 parent 不构成发送授权。
        live.set(join(task.group, name, digestOf(next)), {
          references,
          allowed: job.allowed && new Set(job.allowed),
          tabId: target?.target.tabId,
          sourceTab: job.tabId,
          ...(task.pool === 'cli' && task.worker ? {
            cliAuthorized: true,
            cliWorker: task.worker,
            inheritedSessionId: task.session === 'new' ? undefined : task.submission?.workerSessionId,
          } : {}),
        });
      } catch (error) {
        const workflow = { ...stage(project, 'blocked', message(error).slice(0, 1600)), sha256: flow.sha256 };
        await this.writeReceipt(project, task, { workflow, updatedAt: workflow.at });
      }
    }
  }

  async review(action: Extract<DeskAction, {type: 'review'}>) {
    const project = (await this.scan()).projects.find(p => p.root === action.root);
    const task = project?.tasks.find(t => t.key === action.key);
    if (!project || !task || task.status !== 'delivered' || task.workflow?.next || task.workflow?.owner === 'agent' ||
        summarizeTasks(project.tasks).successor(task) || (task.workflow?.phase === 'archived' && !task.fileChanged && !task.fileMissing)) {
      throw new Error('请核对待验收版本');
    }
    const dir = join(project.root, project.config.groupsDir, task.group);
    const reason = action.reason.trim();
    if (!reason || reason.length > 1600 || !['accept','revise'].includes(action.verdict)) throw new Error('请填写验收意见');
    const file = action.file ? relative(dir, action.file) : (!task.fileMissing || action.verdict === 'accept' ? task.file : undefined);
    if (!file && action.verdict === 'accept') throw new Error('请先关联本组内已核对的成品');
    const sha256 = file ? await fileHash(dir, file) : undefined;
    const workflow = { ...stage(project, action.verdict === 'accept' ? 'archived' : 'revise', reason), sha256 };
    await this.writeReceipt(project, task, { file, workflow, updatedAt: workflow.at });
  }

  private async storeResult(project: ProjectView, task: ProjectTask, data: Uint8Array | null) {
    const { root, config } = project;
    const dir = join(config.groupsDir, task.group);
    const file = join(config.downloadsDir, task.output);
    const ext = extname(task.output).toLowerCase().replace('.jpeg', '.jpg');

    if (!data?.length) throw new Error('无法确认成品或格式不符，请检查原对话');
    const original = Buffer.from(data.buffer, data.byteOffset, data.byteLength);
    const result = ext === '.png' ? await asPng(original) : ext === '.jpg' ? await asJpeg(original) : original;
    const detectedExt = detectMediaFromMagicBytes(result)?.ext;
    const extMatches = detectedExt === ext || (ext === '.m4a' && detectedExt === '.mp4');
    if (!extMatches) {
      throw new Error('无法确认成品或格式不符，请检查原对话');
    }
    await folder(root);
    const input = validateTask(JSON.parse(await readSmall(root, join(dir, task.source)) ?? ''));
    if (digestOf(input) !== basename(task.key)) throw new Error('任务信息有变化');
    const sha256 = hash(result);
    const originalHash = original === result ? sha256 : hash(original);
    const afterLower = task.after?.toLowerCase();
    if (project.tasks.some(t => t.group === task.group && (t.workflow?.sha256 === sha256 || t.workflow?.sha256 === originalHash) &&
        (t.id.toLowerCase() === task.id.toLowerCase() || Boolean(afterLower && t.id.toLowerCase() === afterLower)))) {
      throw new Error('本次成品与前一版本或前段完全相同，请核对原对话');
    }
    for (const ref of task.references) {
      const size = (await inspectPath(root, join(dir, ref)))?.size;
      if (size !== original.length && size !== result.length) continue;
      const digest = await fileHash(join(root, dir), ref);
      if (digest === sha256 || digest === originalHash) throw new Error('成品与上传素材完全相同，请核对原对话');
    }
    let parent = join(dir, config.downloadsDir);
    for (const part of task.output.split('/').slice(0, -1)) {
      parent = join(parent, part);
      if (!await inspectPath(root, parent, true)) await mkdir(join(root, parent));
    }
    if (await inspectPath(root, join(dir, file))) throw new Error('已有同名成品，请先核对');
    await saveFile(join(root, dir, file), result);
    const workflow = { ...stage(project, 'review', '成品已保存，等待核对分镜与画面', task.agent), sha256 };
    await this.writeReceipt(project, task, { status: 'delivered', file, note: '已从 Muse 自动交回', workflow, updatedAt: workflow.at });
    return workflow;
  }

  private async collectResult(project: ProjectView, task: ProjectTask, route: Route,
    sample: Extract<DialogueProbe, {text: string}>, collect: Collect) {
    const kind = outputMediaKind(task.output);
    const media = sample.media.filter(m => m.kind === kind);
    if (!media.length) return false;
    try {
      if (media.length !== 1) throw new Error('存在多份候选成品，请核对');
      if (task.candidate) throw new Error('已有同名成品，请先核对');
      const data = await collect(route.target, task.prompt, sample, kind);
      const workflow = await this.storeResult(project,task,data);
      route.active!.job.ticket = workflow.ticket;
      route.preview = sample;
      route.active = undefined;
      return true;
    } catch (error) {
      const reason = message(error);
      route.hold = reason;
      await this.writeReceipt(project, task, { submission: { ...task.submission!, reason } });
      return false;
    }
  }

  private async dispatch(route: Route, project: ProjectView, read?: ReadDialogue, send?: SendPrompt) {
    const { target, root, queue } = route;
    if (route.active) {
      const active = project.tasks.find(t => t.key === route.active!.key);
      const link = this.links.find(l => l.root === root && l.key === route.active!.key);
      if (active?.muse?.state === 'needs_approval') throw new Error('请在原对话决定是否授权');
      if (active?.muse?.state === 'request_limit') throw new Error(limitLabels[active.muse.limitKind ?? 'unknown']);
      if (!active || !link || link.info.stopped) throw new Error('原任务同步已停止，请核对对话');
      if (active.context === 'portable' || active.muse?.state !== 'reply' || !link.recorded || link.recorded !== link.sample) return;
      route.preview = JSON.parse(link.recorded);
      route.active = undefined;
    }
    if (!queue.size || !read || !send) return;
    const entry = [...queue.entries()].find(([key]) => !project.tasks.find(t => t.key === key)?.waitingFor);
    if (!entry) return;
    const [key, job] = entry;
    queue.delete(key);
    const task = project.tasks.find(t => t.key === key);
    if (!task || task.status !== 'pending' || (task.submission && task.submission.state !== 'queued') || task.workflow || task.muse || task.sync) {
      throw new Error('任务已变更，请检查进度');
    }
    const { config } = project;
    const dir = join(config.groupsDir, task.group);
    delete job.sourceTab;
    const portable = task.context === 'portable';
    const details = { account: target.accountName };
    const files: string[] = [];
    let reason: string | undefined;
    try {
      const input = validateTask(JSON.parse(await readSmall(root, join(dir, task.source)) ?? ''));
      if (digestOf(input) !== basename(key)) throw new Error('提示词或任务信息有变化');
      const stamp = await referenceStamp(root, dir, input.references, portable);
      if (job.references && job.references !== stamp) throw new Error('参考文件已变更，请核对');
      job.references = stamp;
      if (portable) files.push(...input.references.map(file => join(root, dir, file)));
      if (task.output && await inspectPath(root, join(dir, config.downloadsDir, task.output))) throw new Error('已有同名成品，请先核对');
      const current = route.depleted ? null : await read(target);
      if (portable && (route.depleted || current && 'limit' in current && current.kind === 'quota')) {
        return this.reassign(project, task, route, job);
      }
      reason = stopReason(current) || (json(current) !== json(route.preview) ? reasons.missing : undefined);
    } catch (error) {
      reason = message(error);
    }
    if (reason) {
      route.hold = reason;
      await this.writeReceipt(project, task, { submission: { ...details, state: 'held', reason } });
      return;
    }
    await this.writeReceipt(project, task, { submission: { ...details, state: 'submitting' } });
    for (const other of project.tasks) {
      if (other.sync?.tabId === target.tabId) delete other.sync;
    }
    this.links = this.links.filter(l => l.target.tabId !== target.tabId);
    let result: SendResult;
    try { result = await send(target, task.prompt, route.preview, files); }
    catch { result = 'uncertain'; }
    if (result === 'quota' && portable) return this.reassign(project, task, route, job);
    if (result === 'quota') {
      this.pool.recordQuotaLimit(route.target.accountId, {
        source: 'route',
        taskKind: outputMediaKind(task.output),
      });
    }
    if (result !== 'sent') {
      route.hold = reasons[result];
      const state = result === 'uncertain' ? 'uncertain' : 'held';
      await this.writeReceipt(project, task, { submission: { ...details, state, reason: route.hold } });
      return;
    }
    await this.writeReceipt(project, task, {
      submission: { ...details, state: 'sent' }, status: 'working', updatedAt: new Date().toISOString(),
    });
    route.active = { key, job };
    task.sync = { tabId: target.tabId, label: target.label, status: '等待回复' };
    this.links.push({ root, key, target, info: task.sync, prompt: task.prompt, recorded: JSON.stringify(route.preview) });
  }

  async sync(root: string, key: string, target?: DialogueTarget) {
    if (target) {
      await this.editable(root, key);
      if (this.pool.occupied(target.accountId) || this.routes.some(r => r.target.tabId === target.tabId || r.root === root && r.queue.has(key))) {
        throw new Error('此对话或任务已开启自动提交，请先关闭自动提交');
      }
      if (this.links.some(l => !l.info.stopped && l.target.accountId === target.accountId &&
          l.target.tabId === target.tabId && (l.root !== root || l.key !== key))) {
        throw new Error('此标签页已关联另一份任务，请先停止原任务的同步');
      }
    }
    this.links = this.links.filter(l => l.root !== root || l.key !== key);
    if (target) this.links.push({ root, key, target, info: { tabId: target.tabId, label: target.label, status: '等待回复' } });
  }

  private async writeReceipt(project: ProjectView, task: ProjectTask, changes: Partial<Pick<Receipt, 'status' | 'submission' | 'updatedAt' | 'muse' | 'file' | 'note' | 'workflow'>>) {
    const { root, config } = project;
    const prefix = join(config.groupsDir, task.group);
    const name = join(prefix, config.resultsDir, task.id + '.v' + task.version + '.json');
    await folder(root);
    const receipt = JSON.parse((await readSmall(root, name)) ?? 'null') as Receipt;
    if (receipt?.digest !== basename(task.key) || receipt.status !== task.status ||
        receipt.updatedAt !== task.updatedAt || receipt.file !== task.file || json(receipt.workflow) !== json(task.workflow) ||
        json(receipt.muse) !== json(task.muse) || json(receipt.submission) !== json(task.submission)) {
      throw new Error('回执已变化，请重新关联');
    }
    const text = json({ ...receipt, ...changes });
    if (Buffer.byteLength(text) > 224 * 1024) throw new Error('对话记录已满，请另开任务版本');
    await saveFile(join(root, name), text, true);
    Object.assign(task, changes);
  }

  async record(action: Extract<DeskAction, { type: 'record' }>) {
    const { project, task, dir } = await this.editable(action.root, action.key);
    const file = action.file ? relative(dir, action.file) : undefined;
    if (file !== undefined && !(await inspectPath(dir, file))?.size) throw new Error('请选择本组内的非空文件');
    const reply = manualReply(action.text, action.options);
    await this.writeReceipt(project, task, { muse: nextDialogue(task.muse, reply, 'manual', file)! });
  }

  private async editable(root: string, key: string) {
    // 交付前重读，避免窗口停留期间文件被改版或出现同编号冲突。
    const project = (await this.scan()).projects.find(p => p.root === root);
    const task = project?.tasks.find(t => t.key === key);
    if (!project || !task) throw new Error('任务已变化或项目已暂停，请刷新');
    if (task.pool && !task.submission?.reason && task.submission) throw new Error('后台正在处理该任务');
    if (task.status === 'delivered' || task.workflow) throw new Error('已交回或已转交的版本不能修改');
    const dir = join(root, project.config.groupsDir, task.group);
    return { project, task, dir };
  }

  async update(root: string, key: string, update: TaskUpdate) {
    const { project, task, dir } = await this.editable(root, key);
    const name = join(project.config.resultsDir, task.id + '.v' + task.version + '.json');
    const receipt = JSON.parse((await readSmall(dir, name))!) as Receipt;
    if (receipt.digest !== basename(key) || receipt.status !== task.status) throw new Error('回执已变化，请刷新');
    if (update.status === 'delivered') {
      const note = update.note?.trim();
      if (!note && !update.file) throw new Error('请选择文件或填写交付说明');
      if (note && note.length > 4000) throw new Error('交付说明最多 4000 字');
      if (update.file) {
        const file = relative(dir, update.file);
        if (!(await inspectPath(dir, file))?.size) throw new Error('请选择本组内已保存的非空文件');
        receipt.file = file;
      }
      if (note) receipt.note = note;
    } else if (update.status !== 'working' && update.status !== 'pending') {
      throw new Error('无法识别任务状态');
    }
    receipt.status = update.status;
    receipt.updatedAt = new Date().toISOString();
    await saveFile(join(dir, name), json(receipt), true);
  }
}
