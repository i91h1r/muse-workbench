import { useEffect, useMemo, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpRight,
  Check,
  ChevronDown,
  FileText,
  FolderOpen,
  Link2,
  Play,
  Plus,
  Power,
  RefreshCw,
  Search,
  ShieldCheck,
  Sparkles,
  Terminal,
  Trash2,
  X,
} from 'lucide-react';
import {
  CLI_WORKER_COMMANDS,
  CLI_WORKER_KINDS,
  CLI_WORKER_LABELS,
  GUIDE_NAME,
  type AgentName,
  type AgentSettings,
  type CliWorkerKind,
  type CliWorkerMode,
  type CliWorkersSettings,
  type CustomAgentRuleTarget,
  type DeskAction,
  type DeskState,
  type MemberInfo,
  type ProjectConfig,
  type ProjectView,
} from '../../../shared/collaboration';
import {
  describeMuseQuotaError,
  formatQuotaLimitBadge,
  formatQuotaResetCountdown,
  formatRegionBlockBadge,
  isAccountInGlobalPool,
  summarizeMuseQuota,
  type GlobalAccountPoolConfig,
  type MuseQuotaSnapshot,
} from '../../../shared/museQuota';
import type { WorkbenchBootstrapState } from '../../../shared/types';
import { MagneticButton } from './MagneticButton';
import { projectError } from './ProjectSheets';

const MEMBER_STATE_LABELS: Record<MemberInfo['state'], string> = {
  ready: '可接单',
  loading: '检查中',
  busy: '制作中',
  login: '需重新登录',
  quota: '额度不足',
  offline: '连接中断',
  blocked: '需要核对',
  rate: '请求频繁',
};

export function formatMemberStatus(info?: MemberInfo, quota?: MuseQuotaSnapshot): string {
  const parts: string[] = [];
  if (quota) {
    const summary = summarizeMuseQuota(quota);
    if (summary.signedOut) {
      parts.push('未登录 Muse');
    } else if (summary.level === 'unlimited') {
      parts.push(summary.stale ? '无限额度(缓存)' : '无限额度');
    } else if (summary.remainingPercent !== undefined) {
      const reset = formatQuotaResetCountdown(summary.resetAtMs);
      const staleTag = summary.stale ? '(缓存)' : '';
      parts.push(`余 ${summary.remainingPercent}%${staleTag}${reset ? ` · ${reset}` : ''}`);
    } else if (!quota.success) {
      const err = describeMuseQuotaError(quota);
      if (err) parts.push(err);
    }
  }
  if (info && (info.checked || info.state !== 'ready')) {
    const now = Date.now();
    const expired = info.state !== 'ready' && info.retryAt !== undefined && info.retryAt <= now;
    const effectiveState = expired ? 'ready' : info.state;
    const regionBadge = formatRegionBlockBadge(info, now);
    const quotaBadge = formatQuotaLimitBadge(info, now);
    if (regionBadge) {
      parts.push(regionBadge);
    } else if (quotaBadge) {
      parts.push(quotaBadge);
    } else if (effectiveState !== 'ready' || info.task || (!expired && info.remaining !== undefined)) {
      const time = (t: number) =>
        new Date(t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const retry = info.retryAt && info.retryAt > now ? time(info.retryAt) + ' 后复查' : undefined;
      const prod = [
        MEMBER_STATE_LABELS[effectiveState],
        info.task,
        !expired && info.remaining !== undefined && info.checked && time(info.checked) + ' 余额 ' + info.remaining,
        retry,
      ]
        .filter(Boolean)
        .join(' · ');
      if (prod) parts.push(prod);
    }
  }
  return parts.length > 0 ? parts.join(' · ') : '接单时自动检查';
}

function sameIdSet(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const setA = new Set(a);
  return b.every((id) => setA.has(id));
}

function normalizeCliDraft(saved?: CliWorkersSettings): Record<CliWorkerKind, { enabled: boolean; mode: CliWorkerMode; autoResumeOnSwitch: boolean }> {
  const out = {} as Record<CliWorkerKind, { enabled: boolean; mode: CliWorkerMode; autoResumeOnSwitch: boolean }>;
  for (const worker of CLI_WORKER_KINDS) {
    const cfg = saved?.[worker];
    out[worker] = {
      enabled: Boolean(cfg?.enabled),
      mode: cfg?.mode === 'readonly' ? 'readonly' : 'edit',
      autoResumeOnSwitch: cfg?.autoResumeOnSwitch !== false,
    };
  }
  return out;
}

export function ProjectConfigView({
  project,
  desk,
  accounts,
  museQuotas,
  globalAccountPool,
  onOpenAccountPool,
  onProjectRemoved,
  run,
  fail,
}: {
  project: ProjectView;
  desk: DeskState;
  accounts: WorkbenchBootstrapState['accounts'];
  museQuotas?: Record<string, MuseQuotaSnapshot>;
  globalAccountPool?: GlobalAccountPoolConfig;
  onOpenAccountPool?: () => void;
  onProjectRemoved: () => void;
  run: (action: DeskAction, feedback: string) => Promise<void>;
  fail: (error: unknown) => void;
}) {
  const validAccountIds = useMemo(() => new Set(accounts.map((a) => a.id)), [accounts]);
  const globalMemberIds = useMemo(
    () => accounts.filter((a) => isAccountInGlobalPool(globalAccountPool, a.id)).map((a) => a.id),
    [accounts, globalAccountPool],
  );
  const savedMembers = useMemo(
    () => (project.pool?.members ?? []).filter((id) => validAccountIds.has(id)),
    [project.pool?.members, validAccountIds],
  );
  const savedParallel = project.pool?.parallel ?? globalAccountPool?.defaultParallel ?? 2;
  const legacyServices = project.pool?.services ?? [];
  const legacyRoutes = project.routes ?? [];

  // 1. Background Production Pool state
  const [members, setMembers] = useState<string[]>(() =>
    project.pool ? savedMembers : globalMemberIds,
  );
  const [parallel, setParallel] = useState<number>(savedParallel);
  const [agree, setAgree] = useState(false);
  const [filter, setFilter] = useState('');
  const [savingPool, setSavingPool] = useState(false);

  // Sync draft when switching projects or when accounts list changes externally
  useEffect(() => {
    setMembers(project.pool ? savedMembers : globalMemberIds);
    setParallel(savedParallel);
    setAgree(false);
    setFilter('');
  }, [project.root]);

  const cleanMembers = useMemo(
    () => members.filter((id) => validAccountIds.has(id)),
    [members, validAccountIds],
  );
  const isPoolSavedActive = savedMembers.length > 0 && !project.pool?.protocolOnly;
  const poolDirty =
    !project.pool ||
    Boolean(project.pool.protocolOnly) ||
    !sameIdSet(cleanMembers, savedMembers) ||
    parallel !== savedParallel;
  const shownAccounts = useMemo(() => {
    const q = filter.trim().toLowerCase();
    if (!q) return accounts;
    return accounts.filter(
      (a) =>
        a.name.toLowerCase().includes(q) ||
        (a.boundNodeName || '').toLowerCase().includes(q),
    );
  }, [accounts, filter]);

  // 1B. Local CLI Workers state
  const savedCliWorkers = useMemo(() => normalizeCliDraft(project.cliWorkers), [project.cliWorkers]);
  const [cliDraft, setCliDraft] = useState(() => normalizeCliDraft(project.cliWorkers));
  const [cliAgree, setCliAgree] = useState(false);
  const [savingCli, setSavingCli] = useState(false);
  const [resumingWorker, setResumingWorker] = useState<CliWorkerKind | null>(null);
  const [syncingEnv, setSyncingEnv] = useState(false);
  const [addingCustomRule, setAddingCustomRule] = useState(false);
  const [customRuleLabel, setCustomRuleLabel] = useState('');
  const [customRulePath, setCustomRulePath] = useState('');

  useEffect(() => {
    setCliDraft(normalizeCliDraft(project.cliWorkers));
    setCliAgree(false);
  }, [project.root, project.cliWorkers]);

  const savedEnabledCli = CLI_WORKER_KINDS.filter((w) => savedCliWorkers[w].enabled);
  const draftEnabledCli = CLI_WORKER_KINDS.filter((w) => cliDraft[w].enabled);
  const cliDirty = CLI_WORKER_KINDS.some(
    (w) =>
      cliDraft[w].enabled !== savedCliWorkers[w].enabled ||
      cliDraft[w].mode !== savedCliWorkers[w].mode ||
      cliDraft[w].autoResumeOnSwitch !== savedCliWorkers[w].autoResumeOnSwitch,
  );

  // 2. Directory & Project Config state
  const hasReceipts = project.tasks.length > 0;
  const [config, setConfig] = useState<ProjectConfig>(project.config);
  const [savingConfig, setSavingConfig] = useState(false);
  const [confirmUnlink, setConfirmUnlink] = useState(false);
  const [unlinking, setUnlinking] = useState(false);

  useEffect(() => {
    setConfig(project.config);
    setConfirmUnlink(false);
  }, [project.root, project.config]);

  const configDirty =
    config.name !== project.config.name ||
    config.groupsDir !== project.config.groupsDir ||
    config.tasksDir !== project.config.tasksDir ||
    config.resultsDir !== project.config.resultsDir ||
    config.downloadsDir !== project.config.downloadsDir;

  // 3. Optional Agent Session Link state (collapsed by default unless already bound)
  const savedAgents = project.agents ?? {};
  const linkedAgentCount = Object.values(savedAgents).filter(Boolean).length;
  const [agents, setAgents] = useState<AgentSettings>(savedAgents);
  const [savingAgents, setSavingAgents] = useState(false);

  useEffect(() => {
    setAgents(project.agents ?? {});
  }, [project.root, project.agents]);

  const agentsDirty =
    (agents.Antigravity ?? '') !== (savedAgents.Antigravity ?? '') ||
    (agents.Codex ?? '') !== (savedAgents.Codex ?? '') ||
    (agents.Claude ?? '') !== (savedAgents.Claude ?? '');

  // Actions
  const savePool = async (nextMembers = cleanMembers, clearServices = false) => {
    setSavingPool(true);
    try {
      const nextServices = clearServices ? [] : legacyServices;
      await run(
        {
          type: 'pool',
          root: project.root,
          settings: {
            members: nextMembers,
            services: nextServices,
            parallel,
            protocolOnly: false,
          },
        },
        nextMembers.length > 0
          ? `后台自动制片已保存（${nextMembers.length} 个账号 · ${parallel} 并发）`
          : '已停用本项目的后台自动制片',
      );
      setMembers(nextMembers);
      setAgree(false);
    } catch (e) {
      fail(e);
    } finally {
      setSavingPool(false);
    }
  };

  const saveCliWorkers = async (nextDraft = cliDraft) => {
    setSavingCli(true);
    try {
      const enabledNames = CLI_WORKER_KINDS.filter((w) => nextDraft[w].enabled).map(
        (w) => CLI_WORKER_LABELS[w],
      );
      await run(
        { type: 'cli_workers', root: project.root, workers: nextDraft },
        enabledNames.length > 0
          ? `本地 CLI 协作已保存（${enabledNames.join('、')}）`
          : '已停用本项目的本地 CLI 协作',
      );
      setCliDraft(nextDraft);
      setCliAgree(false);
    } catch (e) {
      fail(e);
    } finally {
      setSavingCli(false);
    }
  };

  const handleResumeCliWorker = async (worker: CliWorkerKind) => {
    setResumingWorker(worker);
    try {
      await run(
        { type: 'cli_resume', worker, root: project.root },
        `${CLI_WORKER_LABELS[worker]} 已恢复，正在原会话续跑`,
      );
    } catch (e) {
      fail(e);
    } finally {
      setResumingWorker(null);
    }
  };

  const envSync = desk.envSync;
  const projectGuideState = envSync?.projectGuides[project.root];
  const projectAgentsMdState = envSync?.projectAgentsMd?.[project.root];
  const allTargetsSynced =
    envSync?.cliWrapperState === 'synced' &&
    envSync.targets.every((t) => t.state === 'synced') &&
    projectGuideState !== 'upgradeable' &&
    projectGuideState !== 'missing' &&
    projectAgentsMdState !== 'outdated' &&
    projectAgentsMdState !== 'missing';
  const anyEnvSynced =
    envSync?.cliWrapperState === 'synced' ||
    envSync?.cliWrapperState === 'outdated' ||
    Boolean(envSync?.targets.some((t) => t.state !== 'missing')) ||
    projectAgentsMdState === 'synced' ||
    projectAgentsMdState === 'outdated';

  const handleSyncEnv = async () => {
    setSyncingEnv(true);
    try {
      await run(
        { type: 'sync_env', root: project.root },
        '已同步全局命令 muse-workbench、项目通用 AGENTS.md 与全部已配置 Agent 规则',
      );
    } catch (e) {
      fail(e);
    } finally {
      setSyncingEnv(false);
    }
  };

  const handleUnsyncEnv = async () => {
    setSyncingEnv(true);
    try {
      await run(
        { type: 'unsync_env' },
        '已移除全局命令、项目 AGENTS.md 标记块与所有 Agent 规则块（你原有的其他规则保持不变）',
      );
    } catch (e) {
      fail(e);
    } finally {
      setSyncingEnv(false);
    }
  };

  const handleAddCustomRuleTarget = async (e: React.FormEvent) => {
    e.preventDefault();
    const label = customRuleLabel.trim();
    const path = customRulePath.trim();
    if (!label || !path) return;
    setSyncingEnv(true);
    try {
      const existing: CustomAgentRuleTarget[] = envSync?.customTargets ?? [];
      await run(
        {
          type: 'save_custom_rule_targets',
          root: project.root,
          targets: [...existing, { id: `custom-${Date.now()}`, label, path }],
        },
        `已添加并同步 ${label} 规则路径`,
      );
      setCustomRuleLabel('');
      setCustomRulePath('');
      setAddingCustomRule(false);
    } catch (err) {
      fail(err);
    } finally {
      setSyncingEnv(false);
    }
  };

  const handleRemoveCustomRuleTarget = async (targetId: string, label: string) => {
    setSyncingEnv(true);
    try {
      const next = (envSync?.customTargets ?? []).filter((t) => t.id !== targetId);
      await run(
        { type: 'save_custom_rule_targets', root: project.root, targets: next },
        `已移除 ${label} 规则路径并清理标记块`,
      );
    } catch (err) {
      fail(err);
    } finally {
      setSyncingEnv(false);
    }
  };

  const saveConfig = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!configDirty || savingConfig) return;
    setSavingConfig(true);
    try {
      await run({ type: 'connect', root: project.root, config }, '项目目录设置已保存');
    } catch (err) {
      fail(err);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleUnlink = async () => {
    setUnlinking(true);
    try {
      await run({ type: 'unlink', root: project.root }, '已解除本机关联，项目文件全部保留');
      onProjectRemoved();
    } catch (err) {
      fail(err);
      setUnlinking(false);
    }
  };

  const saveAgents = async (next: AgentSettings, message: string) => {
    setSavingAgents(true);
    try {
      await run({ type: 'agents', root: project.root, agents: next }, message);
      setAgents(next);
    } catch (err) {
      fail(err);
    } finally {
      setSavingAgents(false);
    }
  };

  const closeLegacyRoute = async (tabId: string) => {
    try {
      await run({ type: 'unroute', root: project.root, tabId }, '已关闭旧版前台对话绑定');
    } catch (err) {
      fail(err);
    }
  };

  const dirField = (key: keyof ProjectConfig, label: string, hint?: string) => (
    <label className="block min-w-0 space-y-1">
      <span className="text-[11.5px] font-bold text-[#494E69]">{label}</span>
      <input
        className="project-field"
        value={config[key]}
        placeholder={hint}
        readOnly={hasReceipts && key !== 'name' && key !== 'downloadsDir'}
        required={key !== 'groupsDir'}
        onChange={(e) => setConfig({ ...config, [key]: e.target.value })}
      />
    </label>
  );

  return (
    <div className="flex-1 min-h-0 overflow-y-auto pr-0.5 pb-4">
      <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,1.45fr)_minmax(310px,1fr)] gap-3.5 items-start">
        {/* Left Column: Background Production + Local CLI Workers */}
        <div className="space-y-3.5 min-w-0">
        {/* Card 1: Background Auto Production (Primary Business Feature) */}
        <section className="project-panel p-5 space-y-4">
          <div className="flex items-start gap-3">
            <span className="w-9 h-9 rounded-2xl bg-gradient-to-br from-[#6E5FF2] to-[#2EC9A7] text-white grid place-items-center shrink-0 shadow-xs mt-0.5">
              <Sparkles size={17} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <h3 className="font-display text-[15.5px] font-extrabold text-[#1A1B2E]">
                    后台自动制片
                  </h3>
                  <span
                    className="project-status"
                    data-phase={isPoolSavedActive ? 'delivered' : 'pending'}
                  >
                    {isPoolSavedActive
                      ? `已生效 · ${savedMembers.length} 号`
                      : '未启用'}
                  </span>
                </div>
                <label className="flex items-center gap-1.5 text-[11.5px] font-bold text-[#494E69] shrink-0">
                  同时制作
                  <select
                    aria-label="同时制作并发数"
                    className="project-filter !h-7 !text-[11.5px]"
                    value={parallel}
                    onChange={(e) => setParallel(Number(e.target.value))}
                  >
                    {[1, 2, 3, 4].map((n) => (
                      <option key={n} value={n}>
                        {n} 段
                      </option>
                    ))}
                  </select>
                </label>
              </div>
              <p className="text-[11.5px] text-[#646A87] mt-1 leading-5">
                全程免开 Muse 网页，自动优先派给周余量最高的号；遇视频限额自动通知 Agent 重建并换备用号。
              </p>
            </div>
          </div>

          {legacyServices.length > 0 && (
            <div className="rounded-[15px] bg-[#FFF4DF] px-3.5 py-2.5 flex items-center justify-between gap-2 text-[11.5px] text-[#7A4D04]">
              <span className="min-w-0 break-words">
                当前项目仍保留 {legacyServices.length} 个旧版外部生成服务配置
                {project.pool?.protocolOnly ? '（原仅纯协议模式）' : ''}。
              </span>
              <button
                type="button"
                disabled={savingPool}
                onClick={() => void savePool(cleanMembers, true)}
                className="project-link shrink-0 !text-[#9E1C44]"
              >
                清除旧服务
              </button>
            </div>
          )}

          {/* Account Picker Toolbar */}
          <div className="flex items-center gap-2.5 flex-wrap">
            <div className="relative flex-1 min-w-[160px]">
              <Search
                size={13}
                className="absolute left-3 top-1/2 -translate-y-1/2 text-[#8A8FA9] pointer-events-none"
              />
              <input
                aria-label="搜索本项目后台账号"
                className="project-field !rounded-full !pl-8 !py-1.5"
                placeholder="搜账号名或节点..."
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="project-link shrink-0"
              disabled={!globalMemberIds.length}
              onClick={() => setMembers(globalMemberIds)}
            >
              同步全局池 ({globalMemberIds.length})
            </button>
            <button
              type="button"
              className="project-link shrink-0"
              disabled={!shownAccounts.length}
              onClick={() =>
                setMembers([...new Set([...cleanMembers, ...shownAccounts.map((a) => a.id)])])
              }
            >
              {filter ? '选中匹配' : '全选'}
            </button>
            <button
              type="button"
              className="project-link shrink-0"
              disabled={!cleanMembers.length}
              onClick={() => setMembers([])}
            >
              清空
            </button>
            {onOpenAccountPool && (
              <button
                type="button"
                className="project-link shrink-0"
                onClick={onOpenAccountPool}
              >
                去账号池管理
                <ArrowUpRight size={12} />
              </button>
            )}
          </div>

          {/* Account Checklist */}
          <div className="max-h-[340px] overflow-y-auto pr-1 space-y-1.5">
            {shownAccounts.map((account) => {
              const selected = cleanMembers.includes(account.id);
              const statusText = formatMemberStatus(
                project.members?.[account.id],
                museQuotas?.[account.id],
              );
              const summary = summarizeMuseQuota(museQuotas?.[account.id]);
              return (
                <label key={account.id} className="pool-member" data-selected={selected}>
                  <input
                    type="checkbox"
                    aria-label={account.name}
                    className="sr-only"
                    checked={selected}
                    onChange={() =>
                      setMembers(
                        selected
                          ? cleanMembers.filter((id) => id !== account.id)
                          : [...cleanMembers, account.id],
                      )
                    }
                  />
                  <i
                    style={{ background: account.colorTag }}
                    className="w-2.5 h-2.5 rounded-full shrink-0"
                  />
                  <strong className="truncate text-[12.5px] text-[#1A1B2E] shrink-0">
                    {account.name}
                  </strong>
                  <span
                    className={`ml-auto text-[11px] truncate text-right ${
                      summary.signedOut ? 'text-[#C93352] font-semibold' : 'text-[#626883]'
                    }`}
                    title={statusText}
                  >
                    {statusText}
                  </span>
                  <span className="pool-tick">
                    {selected && <Check size={12} strokeWidth={3} />}
                  </span>
                </label>
              );
            })}
            {!shownAccounts.length && (
              <div className="rounded-[16px] bg-[#F5F4FD] px-4 py-6 text-center text-[12px] text-[#646A87]">
                {accounts.length
                  ? '没有匹配的账号'
                  : '还没有 Muse 账号，请先在左侧「账号池」导入或新建账号。'}
              </div>
            )}
          </div>

          {/* Save / Status Footer */}
          {!poolDirty && isPoolSavedActive ? (
            <div className="rounded-[16px] bg-[#E3F8F1] px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
              <span className="text-[12px] font-bold text-[#0E735F] inline-flex items-center gap-1.5">
                <Check size={15} />
                后台自动制片运行中 · 已选 {savedMembers.length} 个账号 · 并发 {savedParallel} 段
              </span>
              <button
                type="button"
                disabled={savingPool}
                onClick={() => void savePool([])}
                className="text-[11.5px] font-bold text-[#9E1C44] hover:underline shrink-0"
              >
                停用后台制片
              </button>
            </div>
          ) : (
            <div className="space-y-3 pt-1 border-t border-[#7060CA]/10">
              {cleanMembers.length > 0 && (
                <label className="flex gap-2.5 rounded-[15px] p-3 bg-[#EFEBFD] leading-5 cursor-pointer text-[12px] text-[#4A4370]">
                  <input
                    className="mt-0.5 self-start accent-[#6E5FF2]"
                    type="checkbox"
                    checked={agree}
                    onChange={(e) => setAgree(e.target.checked)}
                  />
                  <span>
                    我信任本项目目录的所有写入者，允许标记为可发送的新任务自动上传素材、后台生成并按授权返修（可能消耗对应账号额度）。
                  </span>
                </label>
              )}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11.5px] text-[#656988]">
                  已选 {cleanMembers.length} 个账号 · 同时制作 {parallel} 段
                </span>
                <div className="flex items-center gap-2">
                  {project.pool && poolDirty && (
                    <button
                      type="button"
                      disabled={savingPool}
                      onClick={() => {
                        setMembers(savedMembers);
                        setParallel(savedParallel);
                        setAgree(false);
                      }}
                      className="project-pill"
                    >
                      还原
                    </button>
                  )}
                  <MagneticButton
                    type="button"
                    disabled={savingPool || (cleanMembers.length > 0 && !agree)}
                    onClick={() => void savePool()}
                    className="project-pill btn-iris-pill disabled:opacity-45"
                  >
                    <Check size={14} />
                    {cleanMembers.length > 0 ? '保存并启用后台制片' : '停用后台制片'}
                  </MagneticButton>
                </div>
              </div>
            </div>
          )}
        </section>

        {/* Card 1B: Local CLI Collaborative Agents */}
        <section className="project-panel p-5 space-y-4">
          <div className="flex items-start gap-3">
            <span className="w-9 h-9 rounded-2xl bg-gradient-to-br from-[#3C6BF2] to-[#7D5FF2] text-white grid place-items-center shrink-0 shadow-xs mt-0.5">
              <Terminal size={17} />
            </span>
            <div className="flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <div className="flex items-center gap-2 min-w-0 flex-wrap">
                  <h3 className="font-display text-[15.5px] font-extrabold text-[#1A1B2E]">
                    本地 CLI 协作 Agent
                  </h3>
                  <span
                    className="project-status"
                    data-phase={savedEnabledCli.length > 0 ? 'delivered' : 'pending'}
                  >
                    {savedEnabledCli.length > 0
                      ? `已启用 · ${savedEnabledCli.length} 项`
                      : '未启用'}
                  </span>
                </div>
                <span className="text-[11px] font-semibold text-[#7A809C]">
                  账号由 Cockpit Tools 等外部工具管理
                </span>
              </div>
              <p className="text-[11.5px] text-[#646A87] mt-1 leading-5">
                主 Agent 可在同项目内向 Codex / Claude Code / Gemini CLI / Antigravity CLI 派发代码、脚本与调研任务；额度不足时自动冻结并保断点，切号后自动感知续跑或一键恢复。
              </p>
            </div>
          </div>

          <div className="space-y-2">
            {CLI_WORKER_KINDS.map((worker) => {
              const cfg = cliDraft[worker];
              const bin = desk.cliBinaries?.[worker];
              const rt = desk.cliRuntime?.[worker];
              const installed = bin ? bin.installed : true;
              const isPausedQuota = rt?.state === 'paused_quota';
              const isRunning = rt?.state === 'running';
              return (
                <div
                  key={worker}
                  className={`rounded-[16px] border px-3.5 py-3 transition ${
                    isPausedQuota
                      ? 'bg-[#FFF5EE] border-[#E78B48]/35'
                      : cfg.enabled
                        ? 'bg-[#F6F5FE] border-[#6E5FF2]/22'
                        : 'bg-white/75 border-[#7060CA]/10'
                  }`}
                >
                  <div className="flex items-center justify-between gap-2.5 flex-wrap">
                    <div className="min-w-0 flex items-center gap-2 flex-wrap">
                      <strong className="text-[13px] font-extrabold text-[#1A1B2E]">
                        {CLI_WORKER_LABELS[worker]}
                      </strong>
                      <code className="px-1.5 py-0.5 rounded-md bg-white/90 border border-[#7060CA]/12 text-[10.5px] font-semibold text-[#5E54A8]">
                        {CLI_WORKER_COMMANDS[worker]}
                      </code>
                      {bin ? (
                        bin.installed ? (
                          <span className="text-[11px] font-semibold text-[#0E735F]">
                            已就绪{bin.version ? ` v${bin.version}` : ''}
                          </span>
                        ) : (
                          <span className="text-[11px] font-semibold text-[#9E1C44]">
                            未检测到命令
                          </span>
                        )
                      ) : (
                        <span className="text-[11px] text-[#7A809C]">待检测</span>
                      )}
                      {isRunning && (
                        <span className="px-2 py-0.5 rounded-full bg-[#ECE8FF] text-[#594AE0] text-[10.5px] font-bold">
                          执行中{rt.activeTaskLabel ? ` · ${rt.activeTaskLabel}` : ''}
                        </span>
                      )}
                      {isPausedQuota && (
                        <span className="px-2 py-0.5 rounded-full bg-[#FFE4DA] text-[#B83B1A] text-[10.5px] font-bold">
                          额度暂停 · 待切号
                        </span>
                      )}
                    </div>

                    <div className="flex items-center gap-2.5 shrink-0 flex-wrap">
                      <select
                        aria-label={`${CLI_WORKER_LABELS[worker]} 执行权限`}
                        className="project-filter !h-7 !text-[11px]"
                        value={cfg.mode}
                        disabled={!installed}
                        onChange={(e) =>
                          setCliDraft({
                            ...cliDraft,
                            [worker]: { ...cfg, mode: e.target.value as CliWorkerMode },
                          })
                        }
                      >
                        <option value="edit">项目内读写</option>
                        <option value="readonly">仅只读调研</option>
                      </select>

                      <label
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-[#555B76] cursor-pointer select-none"
                        title="在 Cockpit Tools 切号后自动监听凭证指纹变化并在稳定后原会话续跑"
                      >
                        <input
                          type="checkbox"
                          className="accent-[#6E5FF2]"
                          disabled={!installed}
                          checked={cfg.autoResumeOnSwitch}
                          onChange={(e) =>
                            setCliDraft({
                              ...cliDraft,
                              [worker]: { ...cfg, autoResumeOnSwitch: e.target.checked },
                            })
                          }
                        />
                        切号自动续跑
                      </label>

                      <input
                        type="checkbox"
                        className="project-switch shrink-0"
                        aria-label={`启用 ${CLI_WORKER_LABELS[worker]}`}
                        disabled={!installed && !cfg.enabled}
                        checked={cfg.enabled}
                        onChange={(e) =>
                          setCliDraft({
                            ...cliDraft,
                            [worker]: { ...cfg, enabled: e.target.checked },
                          })
                        }
                      />
                    </div>
                  </div>

                  {isPausedQuota && (
                    <div className="mt-2.5 pt-2.5 border-t border-[#E78B48]/20 flex items-center justify-between gap-2 flex-wrap text-[11.5px]">
                      <div className="min-w-0 text-[#8F3D14]">
                        <span className="font-bold">{rt.pausedReason || '额度不足已暂停'}</span>
                        {rt.quotaResetAt && (
                          <span className="ml-1.5 text-[#A55828]">
                            · 预计 {new Date(rt.quotaResetAt).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit', hour12: false })} 恢复
                          </span>
                        )}
                        {rt.autoResumeWatching && (
                          <span className="ml-1.5 text-[#6D5A9E] font-semibold">
                            · 后台监听切号中
                          </span>
                        )}
                      </div>
                      <button
                        type="button"
                        disabled={resumingWorker === worker}
                        onClick={() => void handleResumeCliWorker(worker)}
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-[#6E5FF2] hover:bg-[#594AE0] text-white text-[11px] font-bold transition shrink-0 disabled:opacity-50"
                      >
                        <Play size={11} />
                        {resumingWorker === worker ? '恢复中...' : '已切号 · 立即恢复'}
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>

          {!cliDirty && savedEnabledCli.length > 0 ? (
            <div className="rounded-[16px] bg-[#E3F8F1] px-4 py-3 flex items-center justify-between gap-3 flex-wrap">
              <span className="text-[12px] font-bold text-[#0E735F] inline-flex items-center gap-1.5">
                <Check size={15} />
                本地 CLI 协作运行中 · 已启用 {savedEnabledCli.map((w) => CLI_WORKER_LABELS[w]).join('、')}
              </span>
              <button
                type="button"
                disabled={savingCli}
                onClick={() => {
                  const disabledAll = normalizeCliDraft({});
                  void saveCliWorkers(disabledAll);
                }}
                className="text-[11.5px] font-bold text-[#9E1C44] hover:underline shrink-0"
              >
                全部停用
              </button>
            </div>
          ) : (
            <div className="space-y-3 pt-1 border-t border-[#7060CA]/10">
              {draftEnabledCli.length > 0 && (
                <label className="flex gap-2.5 rounded-[15px] p-3 bg-[#EFEBFD] leading-5 cursor-pointer text-[12px] text-[#4A4370]">
                  <input
                    className="mt-0.5 self-start accent-[#6E5FF2]"
                    type="checkbox"
                    checked={cliAgree}
                    onChange={(e) => setCliAgree(e.target.checked)}
                  />
                  <span>
                    我信任本项目目录的所有写入者，允许标记为 <code>cli</code> 的新任务按所选权限调用上述本地 CLI（可能消耗当前登录账号额度，工作台不保存 CLI 登录凭证）。
                  </span>
                </label>
              )}
              <div className="flex items-center justify-between gap-2 flex-wrap">
                <span className="text-[11.5px] text-[#656988]">
                  已启用 {draftEnabledCli.length} 项本地 CLI
                </span>
                <div className="flex items-center gap-2">
                  {cliDirty && (
                    <button
                      type="button"
                      disabled={savingCli}
                      onClick={() => {
                        setCliDraft(savedCliWorkers);
                        setCliAgree(false);
                      }}
                      className="project-pill"
                    >
                      还原
                    </button>
                  )}
                  <MagneticButton
                    type="button"
                    disabled={savingCli || !cliDirty || (draftEnabledCli.length > 0 && !cliAgree)}
                    onClick={() => void saveCliWorkers()}
                    className="project-pill btn-iris-pill disabled:opacity-45"
                  >
                    <Check size={14} />
                    {draftEnabledCli.length > 0 ? '保存并启用本地 CLI' : '停用本地 CLI'}
                  </MagneticButton>
                </div>
              </div>
            </div>
          )}
        </section>
        </div>

        {/* Right Column: Project Runtime, Directory & Optional Session Link */}
        <div className="space-y-3.5 min-w-0">
          {/* Card 2: Runtime Switches */}
          <section className="project-panel p-5 space-y-3.5">
            <div className="flex items-center gap-2">
              <Power size={15} className="text-[#6E5FF2]" />
              <h3 className="font-display text-[14.5px] font-extrabold text-[#1A1B2E]">
                收件与运行
              </h3>
            </div>

            <label className="flex items-center justify-between gap-3 rounded-[15px] bg-[#F5F4FD] px-3.5 py-3 cursor-pointer">
              <div className="min-w-0">
                <p className="text-[12.5px] font-bold text-[#1A1B2E]">接收项目新任务</p>
                <p className="text-[11px] text-[#646A87] mt-0.5">
                  {project.paused ? '已暂停，恢复后会补读新增任务' : '正在监听任务目录并自动派单'}
                </p>
              </div>
              <input
                type="checkbox"
                className="project-switch shrink-0"
                aria-label="接收项目新任务"
                checked={!project.paused}
                onChange={(e) =>
                  void run(
                    { type: 'pause', root: project.root, paused: !e.target.checked },
                    e.target.checked ? '已恢复项目收件' : '已暂停项目收件',
                  ).catch(fail)
                }
              />
            </label>

            <label className="flex items-center justify-between gap-3 rounded-[15px] bg-[#F5F4FD] px-3.5 py-3 cursor-pointer">
              <div className="min-w-0">
                <p className="text-[12.5px] font-bold text-[#1A1B2E]">关窗后继续后台收件</p>
                <p className="text-[11px] text-[#646A87] mt-0.5">
                  关闭主窗口仍保留后台制作，按 ⌘Q 完全退出
                </p>
              </div>
              <input
                type="checkbox"
                className="project-switch shrink-0"
                aria-label="关窗后继续后台收件"
                checked={desk.background}
                onChange={(e) =>
                  void run(
                    { type: 'background', enabled: e.target.checked },
                    e.target.checked
                      ? '有项目收件时关窗仍后台运行，按 ⌘Q 退出'
                      : '关闭主窗口时退出工作台',
                  ).catch(fail)
                }
              />
            </label>

            <button
              type="button"
              onClick={() =>
                void window.museApi
                  .revealAssetInFinder(project.root + '/' + GUIDE_NAME)
                  .catch((err) => fail(new Error(projectError(err))))
              }
              className="w-full rounded-[14px] bg-white/85 hover:bg-white border border-[#6E5FF2]/12 px-3.5 py-2.5 flex items-center justify-between gap-2 text-[12px] font-bold text-[#494E69] hover:text-[#594AE0] transition"
            >
              <span className="inline-flex items-center gap-2 min-w-0">
                <FileText size={14} className="text-[#6E5FF2] shrink-0" />
                <span className="truncate">协作说明（{GUIDE_NAME}）</span>
              </span>
              <ArrowUpRight size={13} className="shrink-0" />
            </button>

            {legacyRoutes.length > 0 && (
              <div className="rounded-[15px] bg-[#FFF4DF] p-3 space-y-2 text-[11.5px] text-[#7A4D04]">
                <div className="flex items-center gap-1.5 font-bold">
                  <AlertTriangle size={13} className="shrink-0" />
                  存在 {legacyRoutes.length} 条旧版前台对话绑定
                </div>
                {legacyRoutes.map((r) => (
                  <div
                    key={r.tabId}
                    className="flex items-center justify-between gap-2 bg-white/75 rounded-xl px-2.5 py-1.5"
                  >
                    <span className="truncate font-semibold text-[#494E69]" title={r.label}>
                      {r.accountName}
                      {r.hold ? ` · ${r.hold}` : ''}
                    </span>
                    <button
                      type="button"
                      onClick={() => void closeLegacyRoute(r.tabId)}
                      className="text-[#9E1C44] font-bold hover:underline inline-flex items-center gap-0.5 shrink-0"
                    >
                      <X size={12} />
                      关闭
                    </button>
                  </div>
                ))}
              </div>
            )}
          </section>

          {/* Card 2B: Multi-Agent Auto-Discovery & Global CLI Sync */}
          <section className="project-panel p-5 space-y-3.5">
            <div className="flex items-start justify-between gap-2">
              <div className="flex items-center gap-2 min-w-0">
                <ShieldCheck size={15} className="text-[#6E5FF2] shrink-0" />
                <h3 className="font-display text-[14.5px] font-extrabold text-[#1A1B2E] truncate">
                  多 Agent 防失忆同步
                </h3>
              </div>
              <span
                className="project-status shrink-0"
                data-phase={allTargetsSynced ? 'delivered' : 'pending'}
              >
                {allTargetsSynced ? '已全同步' : '待同步'}
              </span>
            </div>

            <p className="text-[11.5px] leading-5 text-[#646A87]">
              安装固定命令 <code>muse-workbench</code>，自动维护项目通用 <code>AGENTS.md</code> 与本机各 Agent 全局规则（支持自由增删任意新 Agent 规则路径，内置防套娃锁且不覆盖原有内容）。
            </p>

            <div className="space-y-1.5 text-[11.5px]">
              <div className="rounded-[12px] bg-[#F5F4FD] px-3 py-2 flex items-center justify-between gap-2">
                <span className="font-bold text-[#353953] truncate">
                  全局命令 <code className="text-[#594AE0]">muse-workbench</code>
                </span>
                <span
                  className={`font-semibold shrink-0 ${
                    envSync?.cliWrapperState === 'synced'
                      ? 'text-[#0E735F]'
                      : envSync?.cliWrapperState === 'conflict'
                        ? 'text-[#B8204B]'
                        : 'text-[#8C5B10]'
                  }`}
                >
                  {envSync?.cliWrapperState === 'synced'
                    ? '已就绪'
                    : envSync?.cliWrapperState === 'outdated'
                      ? '待更新'
                      : envSync?.cliWrapperState === 'conflict'
                        ? '路径被占用'
                        : '未安装'}
                </span>
              </div>

              <div className="grid grid-cols-2 gap-1.5">
                {(envSync?.targets ?? [
                  { id: 'antigravity', label: 'Antigravity', path: '', state: 'missing' as const },
                  { id: 'codex', label: 'Codex CLI', path: '', state: 'missing' as const },
                  { id: 'claude', label: 'Claude Code', path: '', state: 'missing' as const },
                  { id: 'gemini', label: 'Gemini CLI', path: '', state: 'missing' as const },
                ]).map((t) => (
                  <div
                    key={t.id}
                    title={t.path}
                    className="rounded-[12px] bg-white/85 border border-[#7060CA]/10 px-2.5 py-1.5 flex items-center justify-between gap-1.5"
                  >
                    <span className="font-semibold text-[#3B405D] truncate">{t.label}</span>
                    <div className="flex items-center gap-1 shrink-0">
                      <span
                        className={`text-[10.5px] font-bold ${
                          t.state === 'synced' ? 'text-[#0E735F]' : 'text-[#8C5B10]'
                        }`}
                      >
                        {t.state === 'synced' ? '已同步' : t.state === 'outdated' ? '待更新' : '未同步'}
                      </span>
                      {t.custom && (
                        <button
                          type="button"
                          disabled={syncingEnv}
                          title={`移除 ${t.label}`}
                          onClick={() => void handleRemoveCustomRuleTarget(t.id, t.label)}
                          className="text-[#858BA7] hover:text-[#B8204B] p-0.5 rounded"
                        >
                          <X size={11} />
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>

              {addingCustomRule ? (
                <form
                  onSubmit={(e) => void handleAddCustomRuleTarget(e)}
                  className="rounded-[12px] bg-[#F5F4FD] p-2.5 space-y-2 border border-[#7060CA]/15"
                >
                  <div className="grid grid-cols-1 gap-1.5">
                    <input
                      type="text"
                      value={customRuleLabel}
                      onChange={(e) => setCustomRuleLabel(e.target.value)}
                      placeholder="Agent 名称（如 Cursor / OpenCode / Windsurf）"
                      className="w-full rounded-[9px] bg-white px-2.5 py-1.5 text-[11.5px] text-[#1A1B2E] border border-[#7060CA]/15 outline-none focus:border-[#6E5FF2]"
                    />
                    <input
                      type="text"
                      value={customRulePath}
                      onChange={(e) => setCustomRulePath(e.target.value)}
                      placeholder="规则文件路径（如 ~/.config/opencode/AGENTS.md）"
                      className="w-full rounded-[9px] bg-white px-2.5 py-1.5 text-[11.5px] font-mono text-[#1A1B2E] border border-[#7060CA]/15 outline-none focus:border-[#6E5FF2]"
                    />
                  </div>
                  <div className="flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => {
                        setAddingCustomRule(false);
                        setCustomRuleLabel('');
                        setCustomRulePath('');
                      }}
                      className="text-[11px] font-semibold text-[#6C7290] hover:text-[#1A1B2E] px-2 py-1"
                    >
                      取消
                    </button>
                    <button
                      type="submit"
                      disabled={syncingEnv || !customRuleLabel.trim() || !customRulePath.trim()}
                      className="project-pill btn-iris-pill !h-7 !px-3 !text-[11px] disabled:opacity-50"
                    >
                      保存并同步
                    </button>
                  </div>
                </form>
              ) : (
                <button
                  type="button"
                  disabled={syncingEnv}
                  onClick={() => setAddingCustomRule(true)}
                  className="w-full rounded-[11px] border border-dashed border-[#7060CA]/25 px-2.5 py-1.5 text-[11px] font-semibold text-[#5E52C7] hover:bg-[#F5F4FD] transition flex items-center justify-center gap-1"
                >
                  <Plus size={12} />
                  添加其他 Agent 全局规则路径
                </button>
              )}

              {projectAgentsMdState && (
                <div className="rounded-[12px] bg-[#F5F4FD] px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-[#595F7D] truncate">本项目通用 AGENTS.md（适配任意 Agent）</span>
                  <span
                    className={`font-bold shrink-0 ${
                      projectAgentsMdState === 'synced' ? 'text-[#0E735F]' : 'text-[#8C5B10]'
                    }`}
                  >
                    {projectAgentsMdState === 'synced'
                      ? '已同步'
                      : projectAgentsMdState === 'outdated'
                        ? '待更新'
                        : '待写入'}
                  </span>
                </div>
              )}

              {projectGuideState && (
                <div className="rounded-[12px] bg-[#F5F4FD] px-3 py-1.5 flex items-center justify-between gap-2 text-[11px]">
                  <span className="text-[#595F7D] truncate">本项目 {GUIDE_NAME}</span>
                  <span
                    className={`font-bold shrink-0 ${
                      projectGuideState === 'latest'
                        ? 'text-[#0E735F]'
                        : projectGuideState === 'custom'
                          ? 'text-[#594AE0]'
                          : 'text-[#8C5B10]'
                    }`}
                  >
                    {projectGuideState === 'latest'
                      ? '最新协议'
                      : projectGuideState === 'upgradeable'
                        ? '旧版 · 点同步自动升级'
                        : projectGuideState === 'custom'
                          ? '已保留你的自定义版'
                          : '缺失 · 点同步补全'}
                  </span>
                </div>
              )}
            </div>

            <div className="flex items-center justify-between gap-2 pt-0.5 flex-wrap">
              <MagneticButton
                type="button"
                disabled={syncingEnv}
                onClick={() => void handleSyncEnv()}
                className="project-pill btn-iris-pill !h-8 !px-3.5 !text-[11.5px] disabled:opacity-50"
              >
                <RefreshCw size={12} className={syncingEnv ? 'animate-spin' : ''} />
                {allTargetsSynced ? '重新核验同步' : '一键同步本机环境'}
              </MagneticButton>
              {anyEnvSynced && (
                <button
                  type="button"
                  disabled={syncingEnv}
                  onClick={() => void handleUnsyncEnv()}
                  className="text-[11px] font-semibold text-[#9E1C44]/85 hover:text-[#9E1C44] hover:underline"
                >
                  移除同步规则
                </button>
              )}
            </div>
          </section>

          {/* Card 3: Project Folder & Unlink */}
          <form onSubmit={(e) => void saveConfig(e)} className="project-panel p-5 space-y-3.5">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FolderOpen size={15} className="text-[#6E5FF2]" />
                <h3 className="font-display text-[14.5px] font-extrabold text-[#1A1B2E]">
                  项目目录
                </h3>
              </div>
              {configDirty && (
                <MagneticButton
                  type="submit"
                  disabled={savingConfig}
                  className="project-pill btn-iris-pill !h-7 !px-3 !text-[11.5px]"
                >
                  <Check size={12} />
                  保存目录
                </MagneticButton>
              )}
            </div>

            <div className="grid grid-cols-2 gap-2.5">
              {dirField('name', '项目名称')}
              {dirField('groupsDir', '分组父目录（可选）', '留空即项目目录')}
            </div>
            <div className="grid grid-cols-3 gap-2">
              {dirField('tasksDir', '任务目录')}
              {dirField('resultsDir', '回执目录')}
              {dirField('downloadsDir', '成品目录')}
            </div>
            <p className="text-[11px] leading-relaxed text-[#6C7290]">
              {hasReceipts
                ? '已有回执记录，分组、任务和回执目录已锁定。修改仅更新配置，不会搬移原文件。'
                : '修改仅更新 muse_config.json，不会搬移已有文件。'}
            </p>

            <div className="pt-2 border-t border-[#7060CA]/10 flex items-center justify-between gap-2">
              {confirmUnlink ? (
                <div className="flex items-center justify-between gap-2 w-full">
                  <span className="text-[11.5px] font-semibold text-[#9E1C44]">
                    仅解除关联，不删原文件
                  </span>
                  <div className="flex items-center gap-2 shrink-0">
                    <button
                      type="button"
                      disabled={unlinking}
                      onClick={() => setConfirmUnlink(false)}
                      className="text-[11.5px] font-bold text-[#646A87] hover:text-[#1A1B2E]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={unlinking}
                      onClick={() => void handleUnlink()}
                      className="px-2.5 py-1 rounded-full bg-[#FFE6EE] text-[#B8204B] text-[11.5px] font-extrabold hover:bg-[#EC5278] hover:text-white transition"
                    >
                      确认解除
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmUnlink(true)}
                  className="text-[11.5px] font-semibold text-[#9E1C44]/85 hover:text-[#9E1C44] inline-flex items-center gap-1"
                >
                  <Trash2 size={12} />
                  解除本项目关联
                </button>
              )}
            </div>
          </form>

          {/* Optional Advanced Collapsible: Independent Agent Session IDs */}
          <details
            className="project-panel px-5 py-3.5 group"
            open={linkedAgentCount > 0}
          >
            <summary className="list-none flex items-center justify-between gap-2 cursor-pointer select-none">
              <span className="inline-flex items-center gap-2 text-[13px] font-extrabold text-[#1A1B2E]">
                <Link2 size={14} className="text-[#6E5FF2]" />
                独立会话联动
                <span className="text-[11px] font-semibold text-[#7A809C]">
                  {linkedAgentCount > 0 ? `已填 ${linkedAgentCount} 项` : '仅限终端 CLI · 桌面端留空'}
                </span>
              </span>
              <ChevronDown
                size={15}
                className="text-[#7A809C] transition-transform group-open:rotate-180"
              />
            </summary>

            <div className="pt-3 mt-3 border-t border-[#7060CA]/10 space-y-3">
              <p className="text-[11.5px] leading-5 text-[#626883]">
                <strong>桌面客户端（Antigravity / Codex / Claude）全部留空即可</strong>，通过「复制接入指令」直接全自动协作。此处仅用于终端命令行版（<code>agy</code> / <code>codex</code> / <code>claude</code> CLI）后台回调，勿填桌面端会话 ID。
              </p>

              {(['Antigravity', 'Codex', 'Claude'] as AgentName[]).map((name) => (
                <label key={name} className="block space-y-1">
                  <span className="flex items-center justify-between text-[11.5px] font-bold text-[#494E69]">
                    <span>{name}</span>
                    <span className="font-medium text-[#7A809C]">
                      {name === 'Antigravity' ? '独立审片与换号重建' : '仅接收异常/返修提醒'}
                    </span>
                  </span>
                  <input
                    className="project-field"
                    aria-label={name + ' 会话 ID'}
                    value={agents[name] ?? ''}
                    autoComplete="off"
                    placeholder={name === 'Antigravity' ? '留空则由当前会话直接处理' : '留空关闭（可选 UUID）'}
                    onChange={(e) => setAgents({ ...agents, [name]: e.target.value.trim() })}
                  />
                </label>
              ))}

              <div className="flex items-center justify-between gap-2 pt-1">
                {linkedAgentCount > 0 ? (
                  <button
                    type="button"
                    disabled={savingAgents}
                    onClick={() => void saveAgents({}, '已清空独立会话联动，改由当前对话直接协作')}
                    className="text-[11.5px] font-bold text-[#9E1C44] hover:underline"
                  >
                    清空全部联动
                  </button>
                ) : (
                  <span />
                )}
                {agentsDirty && (
                  <MagneticButton
                    type="button"
                    disabled={savingAgents}
                    onClick={() => void saveAgents(agents, '独立会话联动设置已保存')}
                    className="project-pill btn-iris-pill !h-8 !px-3.5 !text-[11.5px]"
                  >
                    <Check size={13} />
                    保存会话设置
                  </MagneticButton>
                )}
              </div>
            </div>
          </details>
        </div>
      </div>
    </div>
  );
}
