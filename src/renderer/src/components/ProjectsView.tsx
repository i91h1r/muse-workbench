import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle, ArrowUpRight, Check, CheckCheck, ChevronDown, Clock,
  Copy, FolderOpen, Inbox, Play, Plus, RefreshCw, Search,
  MessagesSquare, Send, Sparkles, Terminal, Users, X,
} from 'lucide-react';
import {
  CLI_WORKER_KINDS, CLI_WORKER_LABELS, CLI_WORKERS_GUIDE,
  CONFIG_NAME, GUIDE_NAME, DISPATCH_GUIDE, POOL_GUIDE, GENERATION_GUIDE,
  type CliWorkerKind, type DeskAction, type DeskState, type DialogueTarget, type ProjectChoice, type ProjectTask, type ProjectView,
} from '../../../shared/collaboration';
import type { WorkbenchBootstrapState } from '../../../shared/types';
import { formatTaskFullTime, formatTaskShortTime } from '../utils/formatTime';
import { useAutoDismiss } from '../utils/useAutoDismiss';
import { ElasticTabStrip } from './ElasticTabStrip';
import { DialogueSheet } from './DialogueSheet';
import { DialoguePanel, dialogueBadge } from './DialoguePanel';
import { FrameDeck } from './FrameDeck';
import { MagneticButton } from './MagneticButton';
import { ProjectConfigView } from './ProjectConfigView';
import {
  detectPreviewMediaKind,
  fileBaseName,
  joinProjectPath,
  ProjectFileChip,
  ProjectMediaCard,
  ProjectMediaLightbox,
  type ProjectPreviewItem,
} from './ProjectMediaPreview';
import { DeliverySheet, groupPath, projectError, SetupSheet } from './ProjectSheets';
import './projects.css';

import { generationPrompt, referenceLabels } from '../../../shared/generation';
import { describeTask, phaseNames as phases, summarizeTasks } from '../../../shared/taskProgress';
import { ReviewSheet, TaskBadge, WorkflowPanel } from './WorkflowPanels';

type Phase = keyof typeof phases | 'all';
type ProjectTab = 'tasks' | 'config';

const filters = [
  { id: 'all', label: '全部' },
  ...Object.entries(phases).map(([id, label]) => ({ id: id as Phase, label })),
] as const;

const accountOf = (task: ProjectTask) => task.submission?.account || task.account;
const queued = (task: ProjectTask) => task.status !== 'delivered' && (task.queued || task.submission?.state === 'queued');

function submissionStatus(task: ProjectTask) {
  const { submission } = task;
  if (submission?.reason) return submission.reason;
  if (submission?.state === 'paused_quota') {
    return submission.waiting || `${accountOf(task)} 额度不足已暂停，切号后将原会话续跑`;
  }
  if (task.pool === 'cli' && submission) {
    if (submission.state === 'sent') {
      const base = accountOf(task) + (submission.resumeCount ? ` · 第 ${submission.resumeCount} 次续跑中` : ' · 后台执行中');
      return submission.checkpoint ? `${base}（${submission.checkpoint}）` : base;
    }
    if (submission.state === 'queued') {
      return submission.waiting || `等待 ${accountOf(task)} 接单`;
    }
  }
  if (task.pool && submission) {
    if (submission.state === 'submitting') return '正在提交给 ' + accountOf(task);
    if (submission.state === 'sent') return accountOf(task) + (task.pool === 'api' && submission.remoteId ? ' · 任务 ' + submission.remoteId : ' · 正在跟踪回复') +
      (submission.progress !== undefined ? ' · ' + submission.progress + '%' : '');
    if (submission.state === 'queued') return task.sync ? task.sync.label + ' · ' + task.sync.status :
      submission.waiting || (task.pool === 'api' ? '等待生成服务接单' : '等待后台账号接单');
  }
  if (queued(task)) return '已排队 · 等待 ' + accountOf(task) + ' 接单';
  if (submission?.state === 'sent') {
    const automatic = task.context === 'portable' && task.output && task.sync && task.status !== 'delivered' && !dialogueBadge(task);
    return '已发送至 ' + accountOf(task) + (automatic ? ' · 等待自动交回' : ' · 已核对消息原文');
  }
  return submission ? '提交结果待核实，请查看原对话，勿重发' : '未自动提交 · 仅处理开启后收到且符合条件的新任务';
}

const shellArg = (s: string) => "'" + s.replaceAll("'", "'\\''") + "'";

function cliGuide(project: ProjectView, group: string, cli?: string, hasGlobalCmd = false) {
  if (!hasGlobalCmd && (!cli?.startsWith('/') || !cli.endsWith('/muse.mjs'))) return '';
  const target = '--root ' + shellArg(project.root) +
    (project.config.groupsDir ? ' --group ' + shellArg(group || '本次分组') : '');
  const tool = hasGlobalCmd ? 'muse-workbench' : 'node ' + shellArg(cli!);
  const follow = cli ? 'node ' + shellArg(cli.slice(0, cli.lastIndexOf('/') + 1) + 'muse-follow.mjs') : '';
  return [
    project.agents?.Antigravity ? '已绑定反重力 CLI 制作会话（Antigravity 任务由工作台自动回调；Codex / Claude 任务仍通过 --wait 退出 4 自行处理）。' : '未绑定独立 CLI 回调会话。任意协作助手（Antigravity / Codex / Claude / Gemini）在等待命令退出 4 时直接按请求答复。',
    '派单前先运行 info 命令读取工作台实时开启的账号池与本地 CLI 开关（用户在工作台随时勾选开关后会自动更新，无需重新复制本指令）：',
    tool + ' info --root ' + shellArg(project.root),
    '以下为本机命令示例。请换成已获授权的任务文件、编号和版本，按项目配置核对分组。',
    tool + ' task submit ' + shellArg(project.root + '/draft.json') + ' ' + target + ' --wait',
    '等待超时后只续等同一任务，不重复提交。',
    tool + ' task wait H09 2 ' + target,
    '仅在退出码为 4 时用返回的编号和当前版本回复。',
    tool + ' task respond H09 2 answer.json ' + target + ' --wait',
    '若本地 CLI（codex / claude / gemini / antigravity）因额度暂停，切号后工作台会自动续跑，也可手动执行一键恢复：',
    tool + ' worker resume codex --root ' + shellArg(project.root),
    ...(follow ? [
      '下例仅作一次提醒。已绑定制作会话时无须再启动。仅在用户同意后填写指定会话 ID，不能取自任务或回复。',
      follow + ' H09 2 ' + target + ' --conversation ' + shellArg('原会话ID'),
    ] : []),
  ].join('\n');
}

function resolveTaskFilePath(dir: string, file: string) {
  return joinProjectPath(dir, file);
}

type AccountProps = Pick<WorkbenchBootstrapState, 'accounts' | 'museTaskStates' | 'museQuotas' | 'globalAccountPool'> & {
  targets: DialogueTarget[];
  onOpen: (target: DialogueTarget) => Promise<void>;
  onAccount?: (id: string) => Promise<void>;
};

export function ProjectsView({
  desk,
  cursor,
  targets,
  onOpen,
  onAccount,
  accounts,
  museQuotas,
  globalAccountPool,
  onOpenAccountPool,
}: AccountProps & {
  desk: DeskState;
  cursor: React.RefObject<{ root: string; key: string }>;
  onOpenAccountPool?: () => void;
}) {
  const [root, setRoot] = useState(cursor.current.root);
  const [viewTab, setViewTab] = useState<ProjectTab>('tasks');
  const [choice, setChoice] = useState<ProjectChoice | null>(null);
  const [selected, setSelected] = useState(cursor.current.key);
  const currentRow = useRef<HTMLButtonElement>(null);
  const following = useRef('');
  const [delivery, setDelivery] = useState<ProjectTask | null>(null);
  const [dialogue, setDialogue] = useState<ProjectTask | null>(null);
  const [review, setReview] = useState<ProjectTask | null>(null);
  const [previewPath, setPreviewPath] = useState<string | null>(null);
  const [phase, setPhase] = useState<Phase>('all');
  const [agent, setAgent] = useState('');
  const [group, setGroup] = useState('');
  const [query, setQuery] = useState('');
  const [notice, setNotice] = useState({ text: '', error: false });
  const [refreshing, setRefreshing] = useState(false);

  const clear = () => setNotice({ text: '', error: false });
  const hover = useAutoDismiss(!!notice.text, clear, notice.error ? 7000 : 3200, notice.text);
  const project = desk.projects.find((p) => p.root === root) || desk.projects[0];
  const tasks = project?.tasks ?? [];
  const routes = project?.routes ?? [];
  const activePoolMembers = project?.pool?.members.filter((id) => accounts.some((a) => a.id === id)) ?? [];
  const enabledCliWorkers = CLI_WORKER_KINDS.filter((w) => project?.cliWorkers?.[w]?.enabled);
  const pausedCliWorkers = CLI_WORKER_KINDS.filter(
    (w) =>
      desk.cliRuntime?.[w]?.state === 'paused_quota' &&
      (project?.cliWorkers?.[w]?.enabled ||
        tasks.some((t) => t.pool === 'cli' && t.worker === w && t.submission?.state === 'paused_quota')),
  );
  const [resumingCliWorker, setResumingCliWorker] = useState<CliWorkerKind | null>(null);
  const poolParallel = project?.pool?.parallel ?? globalAccountPool?.defaultParallel ?? 2;
  const held = routes.find((r) => r.hold);
  const stats = summarizeTasks(tasks);
  const visible = tasks.filter(
    (t) =>
      (phase === 'all' || describeTask(t, stats.successor(t)).phase === phase) &&
      (!agent || t.agent === agent) &&
      (!group || t.group === group) &&
      [t.id, t.title, t.agent, accountOf(t), t.group].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  );
  const index = Math.max(0, visible.findIndex((t) => t.key === selected));
  const task = visible[index];
  const specs = task && [task.duration && task.duration + ' 秒', task.aspect_ratio, task.resolution].filter(Boolean).join(' · ');
  const labels = specs && referenceLabels(task.references);
  const fullPrompt = task && generationPrompt(task);
  const previewItems = useMemo<ProjectPreviewItem[]>(() => {
    if (!project || !task) return [];
    const dir = groupPath(project, task);
    const items: ProjectPreviewItem[] = [];
    const seen = new Set<string>();
    const pushItem = (rawPath: string, badge: string, versionKey?: string | number) => {
      const fullPath = resolveTaskFilePath(dir, rawPath);
      if (seen.has(fullPath)) return;
      const kind = detectPreviewMediaKind(fullPath);
      if (!kind) return;
      seen.add(fullPath);
      items.push({
        path: fullPath,
        name: fileBaseName(fullPath),
        kind,
        badge,
        versionKey,
      });
    };
    if (task.status === 'delivered' && task.file && !task.fileMissing) {
      pushItem(task.file, '已交回成品', task.updatedAt);
    }
    if (task.candidate) {
      pushItem(task.candidate, '待确认成品', task.updatedAt);
    }
    task.references.forEach((file, i) => {
      if (task.missing.includes(file)) return;
      const label = labels?.[i];
      pushItem(file, label ? `参考文件 · ${label}` : '参考文件', task.updatedAt);
    });
    for (const reply of task.muse?.replies ?? []) {
      if (reply.file) {
        pushItem(reply.file, '对话本地文件', reply.at);
      }
    }
    return items;
  }, [project, task, labels]);

  useEffect(() => {
    setPreviewPath(null);
  }, [project?.root, task?.key]);
  const linkedTab =
    task &&
    !task.sync?.stopped &&
    targets.find((t) => t.tabId === task.sync?.tabId && (!task.submission?.account || t.accountName === accountOf(task)));
  const namedTabs = targets.filter((t) => task && t.accountName === accountOf(task));
  const matchedPoolAccount = task?.pool === 'accounts' ? accounts.find((a) => a.name === accountOf(task)) : undefined;
  const destination = linkedTab || (!task?.sync && namedTabs.length === 1 ? namedTabs[0] : undefined);
  const completed = stats.current.length ? stats.archived / stats.current.length : 0;
  const versions = task
    ? tasks
        .filter((t) => t.group === task.group && t.id.toLowerCase() === task.id.toLowerCase())
        .sort((a, b) => a.version - b.version)
    : [];
  const agents = [...new Set(tasks.map((t) => t.agent))];
  const groups = [...new Set(tasks.map((t) => t.group))].filter(Boolean);
  const notify = (text: string) => setNotice({ text, error: false });
  const fail = (e: unknown) => setNotice({ text: projectError(e), error: true });
  const run = async (action: DeskAction, feedback = '') => {
    await window.museApi.projectAction(action);
    if (feedback) notify(feedback);
  };
  const resumeCli = async (worker: CliWorkerKind) => {
    setResumingCliWorker(worker);
    try {
      await run(
        { type: 'cli_resume', worker, root: project?.root },
        `${CLI_WORKER_LABELS[worker]} 已恢复，正在原会话续跑`,
      );
    } catch (e) {
      fail(e);
    } finally {
      setResumingCliWorker(null);
    }
  };

  useLayoutEffect(() => {
    const next = task?.workflow?.next;
    if (task && following.current === task.key && next) {
      const linked = visible.find(
        (t) =>
          t.group === task.group &&
          t.id === task.id &&
          t.version === next &&
          t.parent?.ticket === task.workflow?.ticket,
      );
      if (linked) {
        setSelected(linked.key);
        return;
      }
    }
    if (!next) following.current = task?.key ?? '';
    else if (following.current !== task?.key) following.current = '';
    cursor.current = { root: project?.root ?? '', key: task?.key ?? '' };
    if (task) setSelected(task.key);
    currentRow.current?.scrollIntoView({ block: 'nearest' });
  }, [project?.root, task?.key, task?.workflow?.next, index, visible.length]);

  const reset = (next: string, nextTab: ProjectTab = 'tasks') => {
    setRoot(next);
    setViewTab(nextTab);
    setGroup('');
    setAgent('');
    setPhase('all');
    setQuery('');
    setSelected('');
  };

  const add = async () => {
    try {
      const picked = await window.museApi.pickProject();
      if (picked) setChoice(picked);
    } catch (e) {
      fail(e);
    }
  };

  const copy = (text: string, feedback: string) =>
    window.museApi.copyAssetPath(text).then(() => notify(feedback)).catch(fail);

  const flip = (step: number) => {
    setSelected(visible[(index + step + visible.length) % visible.length].key);
  };

  const guidePath = project && project.root + '/' + GUIDE_NAME;
  const copyGuide = () =>
    copy(
      '首次接入请阅读项目协作说明「' +
        guidePath +
        '」及同目录的 muse_config.json，保留项目原有审核规则。工作台支持可选的自动提交。\n' +
        '\n' +
        (project.pool?.protocolOnly
          ? '本项目的以下规则替代旧版网页接单说明。允许已获用户批准的协作助手（Antigravity、Codex、Claude 等）提交独立任务。仅纯协议生成。只用 "pool":"api","agent":"你的助手名","context":"portable","dispatch":"send"，不指定账号，图片交付用 .png。写完整 prompt、已批准的 references、唯一 output 和获批的 maxRevisions。依赖前段时写 after。使用 task submit 加 --wait，按项目说明处理验收与重建。不要打开网页或改投本机账号。服务模式未确认时，报告原任务回执，不要重发。'
          : DISPATCH_GUIDE + '\n' + POOL_GUIDE) +
        '\n' +
        GENERATION_GUIDE +
        '\n' +
        CLI_WORKERS_GUIDE +
        '\n此项目允许的后台制作方式 ' +
        JSON.stringify([activePoolMembers.length && 'accounts', project.pool?.services?.length && 'api', enabledCliWorkers.length && 'cli'].filter(Boolean)) +
        '\n此项目已启用的本地 CLI 协作 Agent ' +
        JSON.stringify(enabledCliWorkers) +
        '\n若 muse.state 为 request_limit，查看 muse.limitKind。request 表示单次请求上限，quota 表示额度不足，rate 表示请求频繁，unknown 表示原因待核对。保留当前片段，先核实是否已经启动。' +
        '\n项目目录为 ' +
        JSON.stringify(project.root) +
        '。以下账号列表以复制时为准，不代表已授权生成。' +
        '\n可自动提交的账号 ' +
        JSON.stringify(routes.filter((r) => !r.hold).map((r) => r.accountName)) +
        '\n其中允许自动上传和接单的账号 ' +
        JSON.stringify(routes.filter((r) => r.portable && !r.hold).map((r) => r.accountName)) +
        '\n' +
        cliGuide(project, group, desk.cliPath, desk.envSync?.cliWrapperState === 'synced'),
      '接入指令已复制，粘贴给 Antigravity、Codex 或 Claude 即可开始协作',
    );

  const refresh = async () => {
    setRefreshing(true);
    try {
      await run({ type: 'refresh' }, '已重新读取项目');
    } catch (e) {
      fail(e);
    } finally {
      setRefreshing(false);
    }
  };

  return (
    <div className="project-desk app-no-drag">
      {notice.text && (
        <div {...hover} role="status" className="project-notice modal-spring-enter" data-error={notice.error}>
          {notice.error ? <AlertTriangle size={15} /> : <CheckCheck size={16} />}
          <span className="min-w-0 break-words">{notice.text}</span>
          <button type="button" aria-label="关闭提示" onClick={clear}>
            <X size={14} />
          </button>
        </div>
      )}

      {!project ? (
        <section className="project-intro turntable-hero-shell">
          <div className="project-orbit" aria-hidden="true">
            <i />
            <i />
            <i />
          </div>
          <FrameDeck code="" onClick={add} label="选择项目文件夹" />
          <h2 className="font-display text-[25px] font-extrabold mt-6">把任务放进同一个文件夹</h2>
          <p className="text-[13px] text-[#5D627E] mt-2 leading-6">
            选择项目目录，开启后台自动制片并复制接入指令给助手。
            <br />
            之后所有生成、换号、下载与审核进度都会自动同步到这里。
          </p>
          <div className="flex items-center gap-2.5 flex-wrap justify-center mt-6">
            <MagneticButton className="btn-iris-pill project-pill" onClick={add}>
              <Plus size={16} />
              添加项目
            </MagneticButton>
            {onOpenAccountPool && (
              <button type="button" className="project-pill" onClick={onOpenAccountPool}>
                <Users size={15} />
                查看全局账号池
              </button>
            )}
          </div>
          <p className="mt-5 text-[11.5px] text-[#6C7290]">本机项目协作 · 支持 Codex、Claude 和 Antigravity</p>
        </section>
      ) : (
        <>
          {/* Streamlined Single-Row Architectural Header */}
          <section className="turntable-hero-shell flex items-center gap-3 shrink-0 pl-1.5 pr-5 py-1.5">
            <FrameDeck
              code={task ? task.id + ' · v' + task.version : ''}
              delivered={task?.workflow?.phase === 'archived'}
              onFlip={viewTab === 'tasks' && visible.length > 1 ? flip : undefined}
              onClick={() =>
                void window.museApi.revealAssetInFinder(
                  task ? groupPath(project, task) + '/' + task.source : guidePath,
                )
              }
              label={
                viewTab === 'tasks' && visible.length > 1
                  ? '点击翻到下一项，也可左右拖动或使用方向键'
                  : task
                    ? '在 Finder 查看任务文件'
                    : '在 Finder 查看协作指南'
              }
            />

            <div className="flex-1 min-w-0 space-y-1.5">
              <div className="flex items-center gap-2 min-w-0">
                <div className="project-picker relative min-w-0 inline-flex items-center gap-1.5" title={project.root}>
                  <h2 className="truncate font-display text-[18.5px] font-extrabold">
                    {project.config.name}
                  </h2>
                  <ChevronDown className="shrink-0 text-[#6E5FF2]" size={15} />
                  <select
                    aria-label="切换项目"
                    className="absolute inset-0 w-full opacity-0 cursor-pointer"
                    value={project.root}
                    onChange={(e) => reset(e.target.value)}
                  >
                    {desk.projects.map((p) => (
                      <option key={p.root} value={p.root}>
                        {p.config.name}
                        {p.paused ? '（已暂停）' : ''}
                      </option>
                    ))}
                  </select>
                </div>
                <button
                  type="button"
                  className="project-icon !w-7 !h-7"
                  aria-label="添加新项目"
                  title="添加新项目"
                  onClick={add}
                >
                  <Plus size={14} />
                </button>
              </div>

              <div className="flex items-center gap-2.5 text-[11.5px] text-[#626883] font-semibold flex-wrap">
                <span className="flex items-center gap-1.5 shrink-0">
                  <i
                    className={
                      'rounded-full w-2 h-2 ' +
                      (project.paused || project.errors.length ? 'bg-[#E5932A]' : 'bg-[#2BBFA3]')
                    }
                  />
                  {project.paused ? '已暂停收件' : project.errors.length ? '有文件需检查' : '正在收件'}
                </span>

                <button
                  type="button"
                  onClick={() => setViewTab('config')}
                  className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold transition ${
                    activePoolMembers.length > 0
                      ? 'bg-[#E3F8F1] text-[#0E735F] hover:bg-[#D2F4E9]'
                      : 'bg-[#FFF4DF] text-[#9A5B0B] hover:bg-[#FDE8C2]'
                  }`}
                >
                  <Sparkles size={11} />
                  {activePoolMembers.length > 0
                    ? `后台制片 · ${activePoolMembers.length} 号 · ${poolParallel} 并发`
                    : '未开启后台制片 · 去配置'}
                </button>

                {enabledCliWorkers.length > 0 && (
                  <button
                    type="button"
                    onClick={() => setViewTab('config')}
                    className={`inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[11px] font-bold transition ${
                      pausedCliWorkers.length > 0
                        ? 'bg-[#FFE4DA] text-[#B83B1A] hover:bg-[#FFD6C7]'
                        : 'bg-[#EFEBFD] text-[#594AE0] hover:bg-[#E4DEFB]'
                    }`}
                  >
                    <Terminal size={11} />
                    {pausedCliWorkers.length > 0
                      ? `CLI 额度暂停 · ${pausedCliWorkers.length} 项`
                      : `本地 CLI · ${enabledCliWorkers.length} 项`}
                  </button>
                )}

                {!!tasks.length && (
                  <span className="inline-flex items-center gap-2 min-w-0">
                    <div className="project-progress !w-24">
                      <i style={{ transform: 'scaleX(' + completed + ')' }} />
                    </div>
                    <span className="shrink-0 tabular-nums">
                      已归档 {stats.archived} / {stats.current.length}
                    </span>
                  </span>
                )}
              </div>

              <button
                type="button"
                title={project.root}
                className="flex gap-1.5 items-center text-[11px] text-[#7A809C] hover:text-[#594AE0] max-w-full"
                onClick={() => void window.museApi.revealAssetInFinder(project.root + '/' + CONFIG_NAME)}
              >
                <FolderOpen size={12} className="shrink-0" />
                <span className="truncate">{project.root}</span>
              </button>
            </div>

            <div className="ml-2 flex items-center gap-2.5 shrink-0">
              <ElasticTabStrip<ProjectTab>
                activeId={viewTab}
                onChange={setViewTab}
                className="bg-white/85 border border-[#6E5FF2]/12 shadow-2xs"
                items={[
                  { id: 'tasks', label: tasks.length > 0 ? `任务看板 · ${tasks.length}` : '任务看板' },
                  { id: 'config', label: '协作配置' },
                ]}
              />
              <MagneticButton className="project-pill btn-iris-pill shrink-0" onClick={copyGuide}>
                <Copy size={13} />
                复制接入指令
              </MagneticButton>
            </div>
          </section>

          {pausedCliWorkers.length > 0 && viewTab === 'tasks' && (
            <div className="space-y-1.5 shrink-0">
              {pausedCliWorkers.map((worker) => {
                const rt = desk.cliRuntime?.[worker];
                return (
                  <div
                    key={worker}
                    role="alert"
                    className="rounded-[18px] bg-[#FFF2E8] border border-[#E78B48]/35 px-4 py-2.5 flex items-center justify-between gap-3 flex-wrap"
                  >
                    <div className="flex items-center gap-2.5 min-w-0 flex-1">
                      <AlertTriangle size={16} className="text-[#C74A1B] shrink-0" />
                      <div className="min-w-0 text-[12px] leading-5">
                        <strong className="text-[#942F0D]">
                          {CLI_WORKER_LABELS[worker]} 额度不足已暂停
                        </strong>
                        <span className="text-[#7E431F] ml-1.5">
                          请在 Cockpit Tools 切号{rt?.autoResumeWatching ? '（后台已开启自动感知续跑）' : ''}；主 Agent 的 <code>--wait</code> 正原地等待，无需重跑。
                        </span>
                        {rt?.quotaResetAt && (
                          <span className="text-[#A55828] ml-1.5 font-semibold">
                            预计 {new Date(rt.quotaResetAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 恢复
                          </span>
                        )}
                      </div>
                    </div>
                    <MagneticButton
                      type="button"
                      disabled={resumingCliWorker === worker}
                      onClick={() => void resumeCli(worker)}
                      className="project-pill btn-iris-pill !h-8 !px-3.5 !text-[12px] shrink-0 disabled:opacity-50"
                    >
                      <Play size={12} />
                      {resumingCliWorker === worker ? '恢复中...' : '已切号 · 恢复继续'}
                    </MagneticButton>
                  </div>
                );
              })}
            </div>
          )}

          {held && viewTab === 'tasks' && (
            <button
              type="button"
              className="rounded-[16px] bg-[#FFF1CA] py-2 px-4 text-left text-[#7A4D04] text-[12px] shrink-0"
              onClick={() => setViewTab('config')}
            >
              旧版前台绑定（{held.accountName}）已暂停 · {held.hold}　前往协作配置关闭 ↗
            </button>
          )}

          {!!project.errors.length && (
            <details className="rounded-[18px] bg-[#FFF1CA] py-2.5 px-4 shrink-0 text-[#7A4D04] max-h-28 overflow-y-auto">
              <summary className="cursor-pointer font-bold">
                {project.errors.length} 处需检查 · {project.errors[0]}
              </summary>
              {project.errors.slice(1).map((text, i) => (
                <div key={i} className="pt-1 select-text break-all">
                  {text}
                </div>
              ))}
            </details>
          )}

          {viewTab === 'config' ? (
            <ProjectConfigView
              project={project}
              desk={desk}
              accounts={accounts}
              museQuotas={museQuotas}
              globalAccountPool={globalAccountPool}
              onOpenAccountPool={onOpenAccountPool}
              onProjectRemoved={() => reset('')}
              run={run}
              fail={fail}
            />
          ) : !tasks.length ? (
            /* Clean 2-Step Onboarding Empty State */
            <div className="project-empty flex-1 px-6 py-8">
              <div className="w-12 h-12 rounded-2xl bg-[#EFEBFD] text-[#6E5FF2] grid place-items-center mb-1">
                <Inbox size={24} strokeWidth={1.8} />
              </div>
              <h3>{project.paused ? '此项目已暂停收件' : '等待 Agent 投递第一份任务'}</h3>
              <p className="text-[12.5px] text-[#626883] max-w-md leading-6">
                {project.paused
                  ? '在「协作配置」恢复收件后，会自动读取并处理新增任务。'
                  : '无网页全自动制作只需两步，配好后直接在 Antigravity、Codex 或 Claude 里指挥出片。'}
              </p>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-3 w-full max-w-[620px] mt-3 text-left">
                <div className="rounded-[20px] bg-white/85 border border-white p-4 shadow-2xs flex flex-col justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-[#6E5FF2] uppercase tracking-wide">
                        第 1 步
                      </span>
                      <span
                        className="project-status"
                        data-phase={activePoolMembers.length > 0 ? 'delivered' : 'pending'}
                      >
                        {activePoolMembers.length > 0 ? '已就绪' : '待开启'}
                      </span>
                    </div>
                    <h4 className="font-bold text-[13.5px] text-[#1A1B2E]">开启后台自动制片</h4>
                    <p className="text-[11.5px] text-[#646A87] leading-5">
                      {activePoolMembers.length > 0
                        ? `已接入 ${activePoolMembers.length} 个本机账号（并发 ${poolParallel} 段），免开网页自动生成与换号。`
                        : '勾选参与本项目的本机 Muse 账号并授权后，即可免开网页静默出片。'}
                    </p>
                  </div>
                  <button
                    type="button"
                    className="project-link self-start"
                    onClick={() => setViewTab('config')}
                  >
                    {activePoolMembers.length > 0 ? '调整账号池与配置' : '前往协作配置'}
                    <ArrowUpRight size={13} />
                  </button>
                </div>

                <div className="rounded-[20px] bg-white/85 border border-white p-4 shadow-2xs flex flex-col justify-between gap-3">
                  <div className="space-y-1">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] font-extrabold text-[#6E5FF2] uppercase tracking-wide">
                        第 2 步
                      </span>
                      <span className="text-[11px] font-semibold text-[#7A809C]">一次性贴给助手</span>
                    </div>
                    <h4 className="font-bold text-[13.5px] text-[#1A1B2E]">复制接入指令给协作助手</h4>
                    <p className="text-[11.5px] text-[#646A87] leading-5">
                      粘贴给 Antigravity、Codex 或 Claude 一次，即可通过本机命令全自动提交、等片、审核、返修并归档。
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={project.paused}
                    className="project-pill btn-iris-pill !h-8 !px-3.5 !text-[12px] self-start disabled:opacity-45"
                    onClick={copyGuide}
                  >
                    <Copy size={12} />
                    复制接入指令
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <>
              <div className="project-toolbar flex items-center gap-2 flex-wrap shrink-0">
                <ElasticTabStrip<Phase>
                  activeId={phase}
                  onChange={setPhase}
                  items={filters}
                  className="bg-[#F0EFFB] border border-[#6E5FF2]/10"
                  buttonClassName="!px-2.5"
                />
                <div className="relative flex-1 min-w-28">
                  <Search className="absolute left-3 top-2.5 text-[#8A8FA9]" size={13} />
                  <input
                    aria-label="搜索任务"
                    className="project-field !rounded-full !pl-8 h-8"
                    placeholder="搜索编号、任务或账号"
                    value={query}
                    onChange={(e) => setQuery(e.target.value)}
                  />
                </div>
                {!!groups.length && (
                  <select
                    aria-label="按分组筛选"
                    className="project-filter"
                    value={group}
                    onChange={(e) => setGroup(e.target.value)}
                  >
                    <option value="">全部分组</option>
                    {groups.map((g) => (
                      <option key={g}>{g}</option>
                    ))}
                  </select>
                )}
                <select
                  aria-label="按助手筛选"
                  className="project-filter"
                  value={agent}
                  onChange={(e) => setAgent(e.target.value)}
                >
                  <option value="">全部助手</option>
                  {agents.map((a) => (
                    <option key={a}>{a}</option>
                  ))}
                </select>
                <button
                  type="button"
                  className="project-icon"
                  onClick={refresh}
                  title="重新收件"
                  aria-label="重新收件"
                >
                  <RefreshCw size={14} className={refreshing ? 'animate-spin' : ''} />
                </button>
              </div>

              {!task ? (
                <div className="project-empty flex-1">
                  <h3>没找到这样的任务</h3>
                  <button type="button" className="project-pill" onClick={() => reset(project.root)}>
                    清空筛选
                  </button>
                </div>
              ) : (
                <div className="project-columns min-h-0 flex-1">
                  <div className="project-panel overflow-auto p-2" aria-label="任务列表">
                    {visible.map((t) => (
                      <button
                        key={t.key}
                        type="button"
                        className="project-row"
                        aria-pressed={task.key === t.key}
                        ref={task.key === t.key ? currentRow : undefined}
                        onClick={() => setSelected(t.key)}
                      >
                        <span className="flex items-center justify-between gap-2 w-full">
                          <span className="truncate text-[11.5px] font-bold text-[#7164CC]">
                            {t.id} · v{t.version}
                          </span>
                          <TaskBadge task={t} newer={stats.successor(t)} />
                        </span>
                        <strong className="truncate text-[14px]">{t.title}</strong>
                        <span className="flex gap-2 items-center justify-between text-[11.5px] text-[#696E89] w-full">
                          <span className="flex gap-1.5 items-center min-w-0">
                            <span className="truncate">
                              {[t.agent, t.group, accountOf(t)].filter(Boolean).join(' · ')}
                            </span>
                            {(!!t.missing.length || t.fileMissing) && (
                              <AlertTriangle size={12} color="#BC730E" className="shrink-0" />
                            )}
                          </span>
                          {t.updatedAt && (
                            <time
                              dateTime={t.updatedAt}
                              title={`更新时间：${formatTaskFullTime(t.updatedAt)}`}
                              className="shrink-0 text-[10.5px] font-semibold text-[#858BA6] tabular-nums"
                            >
                              {formatTaskShortTime(t.updatedAt)}
                            </time>
                          )}
                        </span>
                      </button>
                    ))}
                  </div>

                  <section key={task.key} className="project-panel project-sheet min-h-0 flex flex-col">
                    <div className="project-body overflow-auto flex-1 min-h-0 px-5 pt-5 pb-4 space-y-4">
                      <div>
                        <div className="flex gap-2 items-center text-[11.5px] font-semibold text-[#6C7290] flex-wrap">
                          <TaskBadge task={task} newer={stats.successor(task)} />
                          <span className="truncate">
                            {[task.id + ' v' + task.version, task.agent, accountOf(task), task.group]
                              .filter(Boolean)
                              .join(' · ')}
                          </span>
                          {task.updatedAt && (
                            <time
                              dateTime={task.updatedAt}
                              title={`最后更新：${formatTaskFullTime(task.updatedAt)}`}
                              className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#8086A2] tabular-nums shrink-0"
                            >
                              <Clock size={11} className="shrink-0 opacity-80" />
                              {formatTaskFullTime(task.updatedAt)}
                            </time>
                          )}
                          {task.pool === 'accounts' &&
                            task.submission?.state === 'sent' &&
                            (task.sync?.revealable || matchedPoolAccount) && (
                              <button
                                type="button"
                                className={`ml-auto shrink-0 ${
                                  task.muse?.state === 'needs_approval' || task.muse?.state === 'awaiting_decision'
                                    ? 'project-pill btn-iris-pill !h-7 !px-3 !text-[11.5px]'
                                    : 'project-link'
                                }`}
                                onClick={() => {
                                  if (task.sync?.revealable) {
                                    void run({ type: 'reveal', root: project.root, key: task.key }).catch(fail);
                                  } else if (matchedPoolAccount && onAccount) {
                                    void onAccount(matchedPoolAccount.id).catch(fail);
                                  }
                                }}
                              >
                                {task.muse?.state === 'needs_approval'
                                  ? `前往 ${accountOf(task)} 授权`
                                  : task.muse?.state === 'awaiting_decision'
                                    ? `前往 ${accountOf(task)} 选择`
                                    : `打开 ${accountOf(task)} 页面`}
                                <ArrowUpRight size={13} />
                              </button>
                            )}
                          {!task.pool &&
                            task.status !== 'delivered' &&
                            !task.workflow &&
                            !stats.successor(task) && (
                              <button
                                type="button"
                                className="project-link ml-auto shrink-0"
                                onClick={() => setDialogue(task)}
                              >
                                <MessagesSquare size={14} />
                                {task.sync && !task.sync.stopped ? '同步设置' : '同步 Muse'}
                              </button>
                            )}
                        </div>
                        <h2 className="font-display text-[19px] font-extrabold mt-2 select-text break-words">
                          {task.title}
                        </h2>
                        {task.pool === 'cli' && task.worker && (
                          <div className="flex items-center gap-1.5 flex-wrap mt-2 text-[11px] font-semibold">
                            <span className="px-2 py-0.5 rounded-full bg-[#EFEBFD] text-[#594AE0] inline-flex items-center gap-1">
                              <Terminal size={11} />
                              {CLI_WORKER_LABELS[task.worker]}
                            </span>
                            <span className="px-2 py-0.5 rounded-full bg-[#F3F4FA] text-[#595F7D]">
                              {task.session && task.session !== 'new'
                                ? `共享会话 · ${task.session}`
                                : task.parent?.kind === 'revise' && task.session !== 'new'
                                  ? `延续 v${task.parent.version} 会话`
                                  : '独立新会话'}
                            </span>
                            {task.model && (
                              <span className="px-2 py-0.5 rounded-full bg-[#F3F4FA] text-[#595F7D]">
                                {task.model}
                              </span>
                            )}
                            {task.submission?.workerSessionId && (
                              <span
                                className="px-2 py-0.5 rounded-full bg-[#EEF7F4] text-[#0E735F] font-mono text-[10.5px]"
                                title={`原生会话 ID: ${task.submission.workerSessionId}`}
                              >
                                会话 {task.submission.workerSessionId.slice(0, 12)}
                                {task.submission.workerSessionId.length > 12 ? '…' : ''}
                              </span>
                            )}
                          </div>
                        )}
                        {task.submission?.attempts?.map((attempt, i, all) => {
                          const next =
                            all[i + 1]?.account ||
                            versions.find((v) => v.version === task.workflow?.next)?.submission?.account ||
                            task.workflow?.target ||
                            accountOf(task);
                          return (
                            <p key={i} className="mt-1.5 break-words text-[11.5px] text-[#845208]">
                              {attempt.at && (
                                <time
                                  dateTime={attempt.at}
                                  title={formatTaskFullTime(attempt.at)}
                                  className="mr-1.5 text-[10.5px] opacity-80 tabular-nums"
                                >
                                  {formatTaskShortTime(attempt.at)}
                                </time>
                              )}
                              {attempt.account}
                              {next !== attempt.account && ' → ' + next} · {attempt.reason}
                            </p>
                          );
                        })}
                        {task.status !== 'delivered' &&
                          !task.workflow &&
                          !stats.successor(task) &&
                          !task.waitingFor &&
                          task.submission?.state !== 'paused_quota' &&
                          (task.submission || task.queued || task.dispatch === 'send') && (
                            <p
                              className="text-[12px] mt-1.5 font-semibold break-words"
                              role="status"
                              style={{
                                color:
                                  task.submission?.state === 'sent' && !task.submission.reason
                                    ? '#117561'
                                    : '#845208',
                              }}
                            >
                              {submissionStatus(task)}
                            </p>
                          )}
                      </div>

                      {task.pool === 'cli' && task.worker && task.submission?.state === 'paused_quota' && (
                        <div className="rounded-[18px] bg-[#FFF2E8] border border-[#E78B48]/35 p-4 space-y-2.5 text-[12px] text-[#7E3C16]">
                          <div className="flex items-center justify-between gap-2 flex-wrap">
                            <strong className="text-[13px] text-[#942F0D] inline-flex items-center gap-1.5">
                              <AlertTriangle size={15} />
                              {CLI_WORKER_LABELS[task.worker]} 额度不足 · 已保断点暂停
                            </strong>
                            <MagneticButton
                              type="button"
                              disabled={resumingCliWorker === task.worker}
                              onClick={() => void resumeCli(task.worker!)}
                              className="project-pill btn-iris-pill !h-7 !px-3 !text-[11.5px] shrink-0 disabled:opacity-50"
                            >
                              <Play size={11} />
                              {resumingCliWorker === task.worker ? '恢复中...' : '已切号 · 恢复继续'}
                            </MagneticButton>
                          </div>
                          <p className="leading-5">
                            请在 Cockpit Tools 切换 {CLI_WORKER_LABELS[task.worker]} 账号。工作台已保存原会话 ID 与执行断点，切号后会自动感知续跑（或点右上角立即恢复），主 Agent 的 <code>--wait</code> 无需重启。
                          </p>
                          {task.submission.checkpoint && (
                            <p className="rounded-xl bg-white/75 px-3 py-2 text-[11.5px] text-[#5B473B] break-words">
                              <strong>暂停前进度：</strong>
                              {task.submission.checkpoint}
                            </p>
                          )}
                          {task.submission.quotaResetAt && (
                            <p className="text-[11.5px] font-semibold text-[#A55828]">
                              预计自动恢复时间：{new Date(task.submission.quotaResetAt).toLocaleString('zh-CN')}
                            </p>
                          )}
                        </div>
                      )}

                      <WorkflowPanel
                        task={task}
                        versions={versions}
                        select={(key) => {
                          reset(project.root);
                          setSelected(key);
                        }}
                      />

                      {task.status === 'delivered' && (
                        <div className="project-receipt rounded-[18px] bg-[#DEF6F0] text-[#0E735F] p-3.5 space-y-2.5">
                          <h3 className="font-bold flex items-center gap-1.5">
                            <Check size={15} />
                            已写入回执
                          </h3>
                          {task.file && (
                            <ProjectMediaCard
                              path={resolveTaskFilePath(groupPath(project, task), task.file)}
                              missing={task.fileMissing}
                              versionKey={task.updatedAt}
                              onPreview={(p) => setPreviewPath(p)}
                              onCopyPath={(p) => void copy(p, '已复制文件路径')}
                            />
                          )}
                          {task.note && <p className="whitespace-pre-wrap break-words select-text">{task.note}</p>}
                        </div>
                      )}

                      {((task.sync && !task.pool) || task.muse) && (
                        <DialoguePanel
                          task={task}
                          baseDir={groupPath(project, task)}
                          onPreviewFile={(p) => setPreviewPath(p)}
                          open={
                            linkedTab
                              ? () => void onOpen(linkedTab).catch(fail)
                              : task.pool === 'accounts' && task.sync?.revealable
                                ? () => void run({ type: 'reveal', root: project.root, key: task.key }).catch(fail)
                                : matchedPoolAccount && onAccount
                                  ? () => void onAccount(matchedPoolAccount.id).catch(fail)
                                  : undefined
                          }
                          onDecideApproval={
                            task.pool === 'accounts'
                              ? async (decision, approvalId) => {
                                  try {
                                    await run(
                                      {
                                        type: 'decide_approval',
                                        root: project.root,
                                        key: task.key,
                                        decision,
                                        approvalId,
                                      },
                                      decision === 'allow_once'
                                        ? '已通过纯协议批准授权，正在继续跟踪成品'
                                        : '已通过纯协议拒绝该授权请求',
                                    );
                                  } catch (err) {
                                    fail(err);
                                  }
                                }
                              : undefined
                          }
                          onReplyOption={
                            task.pool === 'accounts'
                              ? async (option) => {
                                  try {
                                    await run(
                                      {
                                        type: 'reply_option',
                                        root: project.root,
                                        key: task.key,
                                        option,
                                      },
                                      '已通过纯协议回复 Muse，正在继续等待成品',
                                    );
                                  } catch (err) {
                                    fail(err);
                                  }
                                }
                              : undefined
                          }
                          stop={() =>
                            void run(
                              { type: 'sync', root: project.root, key: task.key },
                              '已停止同步，回执记录保留',
                            ).catch(fail)
                          }
                        />
                      )}

                      <div className="rounded-[18px] bg-[#F5F4FD] px-4 pt-3 pb-3.5">
                        <div className="flex items-center justify-between gap-2 text-[11.5px] font-bold text-[#656988]">
                          <span>
                            提示词
                            {specs && <span className="ml-2 text-[#6255BF]">{specs}</span>}
                          </span>
                          <button
                            type="button"
                            className="project-link"
                            onClick={() => void copy(task.prompt, '已复制完整提示词')}
                          >
                            <Copy size={13} />
                            复制原文
                          </button>
                        </div>
                        <div className="whitespace-pre-wrap break-words select-text leading-[1.85] mt-2 text-[13px] text-[#303450]">
                          {task.prompt}
                        </div>
                        {fullPrompt !== task.prompt && (
                          <details className="mt-2.5 text-[12px] text-[#595F7D]">
                            <summary className="cursor-pointer font-semibold text-[#6255BF]">
                              查看完整提交内容
                            </summary>
                            <p className="mt-2 leading-5 whitespace-pre-wrap break-words select-text">
                              {fullPrompt}
                            </p>
                          </details>
                        )}
                      </div>

                      {!!task.references.length && (
                        <div className="space-y-2">
                          <h3 className="text-[11.5px] font-bold text-[#656988]">
                            参考文件 · {task.references.length}
                          </h3>
                          <div className="flex flex-wrap gap-2">
                            {task.references.map((file, i) => (
                              <span key={i} className="inline-flex items-center gap-1 min-w-0">
                                {labels && <span className="text-[#6255BF] text-[11.5px] shrink-0">{labels[i]}</span>}
                                <ProjectFileChip
                                  path={resolveTaskFilePath(groupPath(project, task), file)}
                                  missing={task.missing.includes(file)}
                                  versionKey={task.updatedAt}
                                  onPreview={(p) => setPreviewPath(p)}
                                />
                              </span>
                            ))}
                          </div>
                        </div>
                      )}

                      {task.status !== 'delivered' &&
                        !task.workflow &&
                        !stats.successor(task) &&
                        task.output && (
                          <div className="space-y-2">
                            <h3 className="shrink-0 text-[11.5px] font-bold text-[#656988]">
                              {task.candidate ? '待确认成品' : '等待成品'}
                            </h3>
                            {task.candidate ? (
                              <ProjectMediaCard
                                path={resolveTaskFilePath(groupPath(project, task), task.candidate)}
                                versionKey={task.updatedAt}
                                onPreview={(p) => setPreviewPath(p)}
                                onCopyPath={(p) => void copy(p, '已复制文件路径')}
                              />
                            ) : (
                              <span className="select-text break-all">
                                {project.config.downloadsDir}/{task.output}
                              </span>
                            )}
                          </div>
                        )}
                    </div>

                    <footer data-phase={task.status} className="flex items-center px-5 py-3.5 gap-2 border-t border-white/95">
                      <button
                        type="button"
                        className="project-link mr-auto"
                        title={task.source}
                        onClick={() =>
                          void window.museApi.revealAssetInFinder(groupPath(project, task) + '/' + task.source)
                        }
                      >
                        <FolderOpen size={14} />
                        任务文件
                      </button>

                      {stats.successor(task) ? (
                        <button
                          type="button"
                          className="project-link"
                          onClick={() => {
                            reset(project.root);
                            setSelected(stats.successor(task)!.key);
                          }}
                        >
                          查看最新版本 v{stats.successor(task)!.version}
                          <ArrowUpRight size={13} />
                        </button>
                      ) : task.status === 'delivered' ? (
                        <>
                          <span className="text-[11.5px] inline-flex items-center gap-1.5 tabular-nums">
                            <CheckCheck size={15} />
                            {task.workflow?.phase === 'archived' && !task.fileChanged && !task.fileMissing
                              ? '已归档'
                              : '已交回'}{' '}
                            · {formatTaskFullTime(task.updatedAt)}
                          </span>
                          {(task.workflow?.phase !== 'archived' || task.fileChanged || task.fileMissing) &&
                            task.workflow?.owner !== 'agent' && (
                              <button
                                type="button"
                                className="project-pill btn-iris-pill"
                                onClick={() => setReview(task)}
                              >
                                验收与归档
                              </button>
                            )}
                        </>
                      ) : task.pool === 'cli' && task.worker && task.submission?.state === 'paused_quota' ? (
                        <span className="text-[11.5px] font-semibold text-[#942F0D]">
                          原会话与断点已保存 · --wait 正原地等待
                        </span>
                      ) : task.workflow || (task.pool && !task.submission?.reason) ? (
                        <TaskBadge task={task} />
                      ) : (
                        <>
                          {!task.submission && !task.queued && (
                            <>
                              <button
                                type="button"
                                className="project-link min-w-0"
                                title="只复制提示词，请在原对话核对参考文件后按 ⌘V 粘贴并发送"
                                onClick={() => {
                                  if (destination)
                                    void window.museApi
                                      .copyAssetPath(task.prompt)
                                      .then(() => onOpen(destination))
                                      .catch(fail);
                                  else
                                    void copy(
                                      task.prompt,
                                      '提示词已复制，请在对应的 Muse 原对话中粘贴并发送',
                                    );
                                }}
                              >
                                <Copy size={13} className="shrink-0" />
                                <span className="truncate max-w-36">
                                  {destination ? '复制并前往 ' + destination.accountName : '复制提示词'}
                                </span>
                              </button>
                              <button
                                type="button"
                                className="project-pill shrink-0"
                                title="只登记进度，不会向 Muse 发送消息"
                                onClick={() =>
                                  void run(
                                    {
                                      type: 'update',
                                      root: project.root,
                                      key: task.key,
                                      update: { status: task.status === 'pending' ? 'working' : 'pending' },
                                    },
                                    task.status === 'pending'
                                      ? '已标为处理中，提示词尚未从工作台发送'
                                      : '已放回待处理',
                                  ).catch(fail)
                                }
                              >
                                {task.status === 'pending' ? '标为处理中' : '放回待处理'}
                              </button>
                            </>
                          )}
                          <MagneticButton className="project-pill btn-iris-pill" onClick={() => setDelivery(task)}>
                            <Send size={13} />
                            交回结果
                          </MagneticButton>
                        </>
                      )}
                    </footer>
                  </section>
                </div>
              )}
            </>
          )}
        </>
      )}

      {choice && (
        <SetupSheet
          choice={choice}
          project={desk.projects.find((p) => p.root === choice.root)}
          run={run}
          onSave={() => reset(choice.root, 'config')}
          onClose={() => setChoice(null)}
        />
      )}
      {review && project && (
        <ReviewSheet task={review} project={project} run={run} onClose={() => setReview(null)} />
      )}
      {delivery && project && (
        <DeliverySheet task={delivery} project={project} run={run} onClose={() => setDelivery(null)} />
      )}
      {dialogue && project && (
        <DialogueSheet task={dialogue} targets={targets} root={project.root} run={run} onClose={() => setDialogue(null)} />
      )}
      {previewPath && previewItems.length > 0 && (
        <ProjectMediaLightbox
          items={previewItems}
          activePath={previewPath}
          onSelect={(p) => setPreviewPath(p)}
          onClose={() => setPreviewPath(null)}
          onCopyPath={(p) => void copy(p, '已复制文件路径')}
        />
      )}
    </div>
  );
}
