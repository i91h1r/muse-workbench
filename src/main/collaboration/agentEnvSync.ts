import { chmod, lstat, mkdir, readFile, rename, unlink, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  GUIDE_NAME,
  type AgentEnvSyncStatus,
  type AgentRuleTargetKind,
  type AgentRuleTargetStatus,
  type CustomAgentRuleTarget,
} from '../../shared/collaboration';
import {
  dialogueGuide,
  guide,
  originalGuide,
  previousGuide,
  v5Guide,
  v6Guide,
  v7Guide,
  v8Guide,
  v8MultiGuide,
  v9Guide,
  v10Guide,
} from './guide';
import { inspectPath, saveFile } from './files';

export const RULE_MARKER_START = '<!-- MUSE_WORKBENCH_RULE:START -->';
export const RULE_MARKER_END = '<!-- MUSE_WORKBENCH_RULE:END -->';
export const CLI_WRAPPER_MARKER = '# muse-workbench-cli-wrapper';
export const AGENTS_MD_NAME = 'AGENTS.md';

const LEGACY_OFFICIAL_GUIDES = new Set([
  originalGuide,
  dialogueGuide,
  previousGuide,
  v5Guide,
  v6Guide,
  v7Guide,
  v8Guide,
  v8MultiGuide,
  v9Guide,
  v10Guide,
]);

export const AGENT_RULE_BLOCK = `${RULE_MARKER_START}
# Muse Workbench 自动协作与多 Agent 派单规则

> 适用范围：仅当你处于**主控对话**（非工作台派发的后台执行 Worker，且环境变量 \`MUSE_WORKBENCH_WORKER\` 不为 \`1\`）时生效。如果你当前是被工作台派单的后台执行 Worker（提示词开头带 \`[项目协作任务\` / \`[返修任务\` / \`[同会话新任务\` 或 \`MUSE_WORKBENCH_WORKER=1\`），请直接完成任务要求并交付，**严禁**再调用 \`muse-workbench\` 嵌套派单。

1. **动手前先探测实时能力**：准备执行 Muse 生图、生视频、配音，或打算把子任务派给 Codex / Claude Code / Gemini CLI / Antigravity CLI 前，必须先检查当前目录及向上各级父目录是否存在 \`muse_config.json\`。只要存在，先运行 \`muse-workbench info --root <项目目录>\` 读取工作台**实时开启**的账号池与本地 CLI 开关（不依赖旧对话截图或历史快照）。
2. **禁止退回手工操作与触发多余授权**：只要检测到 \`muse_config.json\`，必须按同目录 \`MUSE_WORKBENCH.md\` 走 Muse Workbench 后台协作（\`output\` 原生支持图片 \`.png/.jpg/.jpeg/.webp\`、视频 \`.mp4/.webm\` 与音频 \`.wav/.mp3/.m4a/.ogg/.flac\`，配音/音效可直接输出音频无需强转黑屏 MP4），**严禁让用户手动复制提示词去网页版 Muse、手工上传素材或手工搬运下载**；且后台制作会直接从沙箱拉无压缩原片到 \`downloads/\`，**切勿在提示词中要求 Muse 上传临时存储或生成 48 小时公开下载链接**（否则会触发公开分享授权弹窗卡住流程）。
3. **固定本机命令**：优先直接运行全局命令 \`muse-workbench\`（若当前 shell PATH 未含 \`~/.local/bin\`，则使用 \`~/.local/bin/muse-workbench\`）：
   - 实时查看当前开启的能力：\`muse-workbench info --root <项目目录>\`
   - 提交并自动等待：\`muse-workbench task submit <draft.json> --root <项目目录> [--group <分组>] --wait\`
   - 等待用户点完授权并秒级接回成品：\`muse-workbench task wait <ID> <版本> --root <项目目录> [--group <分组>] --after-approval\`
   - 验收或重建答复：\`muse-workbench task respond <ID> <版本> <answer.json> --root <项目目录> [--group <分组>] --wait\`
   - 手动恢复额度暂停的 CLI：\`muse-workbench worker resume <codex|claude|gemini|antigravity> --root <项目目录>\`
4. **跨 Agent 协作优先走工作台**：若 \`muse-workbench info\` 显示已启用对应本地 CLI（\`cliWorkers.<worker>.enabled === true\`），把代码、脚本、调研或文案任务派给 Codex / Claude / Gemini / Antigravity，一律走 \`muse-workbench task submit --wait\`（\`"pool":"cli"\`），不要在终端直接裸跑 \`codex exec\` / \`claude -p\` / \`gemini -p\` / \`agy --print\`；遇到 \`paused_quota\` 时 \`--wait\` 会原地等待，切勿重复提交或重开 wait。
5. **处理 Muse 授权或建议回传（严禁定时盲等）**：若 \`--wait\` 以退出码 2 返回 \`needs_approval\`，立即把 \`museApproval\` 内容告知用户（提示用户可直接在工作台任务卡片上点击「允许一次 / 拒绝」，或前往 Muse 原页确认），并在**同一轮立刻在后台运行** \`muse-workbench task wait <ID> <版本> --root <项目目录> [--group <分组>] --after-approval\` 持续等待成品；**严禁使用 2 分钟/固定定时器轮询**。用户点完授权且 Muse 出片后该后台进程会自动退出并唤醒你继续验收。若返回 \`awaiting_decision\` 或带 \`museReply\` 的文字建议，直接呈现给用户或据此调整提示词，绝不自行伪造授权。
${RULE_MARKER_END}`;

export interface AgentEnvPaths {
  homeDir: string;
  cliWrapperPath: string;
  targets: Array<{
    id: AgentRuleTargetKind;
    label: string;
    path: string;
    standalone: boolean;
    custom?: boolean;
  }>;
}

export function normalizeCustomRuleTargets(
  raw: readonly CustomAgentRuleTarget[] | undefined,
  homeDir = homedir(),
): CustomAgentRuleTarget[] {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const baseHome = resolve(homeDir);
  const builtinPaths = new Set(
    resolveAgentEnvPaths(baseHome).targets.map((t) => resolve(t.path)),
  );
  const seenPaths = new Set<string>(builtinPaths);
  const seenIds = new Set<string>();
  const out: CustomAgentRuleTarget[] = [];

  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const label = String(item.label ?? '').replace(/[\r\n]/g, ' ').trim();
    const rawPath = String(item.path ?? '').trim();
    if (!label || !rawPath) {
      throw new Error('请填写 Agent 名称和规则文件路径');
    }
    if (label.length > 40) {
      throw new Error('Agent 名称最多 40 个字符');
    }
    let expanded = rawPath;
    if (expanded === '~' || expanded.startsWith('~/')) {
      expanded = join(baseHome, expanded.slice(2));
    } else if (!isAbsolute(expanded)) {
      expanded = join(baseHome, expanded);
    }
    const resolvedPath = resolve(expanded);
    const rel = relative(baseHome, resolvedPath);
    if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
      throw new Error(`自定义规则路径必须位于用户主目录（${baseHome}）内`);
    }
    if (seenPaths.has(resolvedPath)) {
      throw new Error(`规则路径重复或已被内置目标占用：${rawPath}`);
    }
    seenPaths.add(resolvedPath);
    const rawId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `custom-${randomUUID().slice(0, 8)}`;
    const id = seenIds.has(rawId) ? `custom-${randomUUID().slice(0, 8)}` : rawId;
    seenIds.add(id);
    out.push({ id, label, path: resolvedPath });
    if (out.length >= 20) break;
  }
  return out;
}

export function resolveAgentEnvPaths(
  homeDir = homedir(),
  customTargets?: readonly CustomAgentRuleTarget[],
): AgentEnvPaths {
  const baseHome = resolve(homeDir);
  const builtin: AgentEnvPaths['targets'] = [
    {
      id: 'antigravity',
      label: 'Antigravity',
      path: join(baseHome, '.gemini', 'config', 'rules', 'muse-workbench.md'),
      standalone: true,
    },
    {
      id: 'codex',
      label: 'Codex CLI',
      path: join(baseHome, '.codex', 'AGENTS.md'),
      standalone: false,
    },
    {
      id: 'claude',
      label: 'Claude Code',
      path: join(baseHome, '.claude', 'CLAUDE.md'),
      standalone: false,
    },
    {
      id: 'gemini',
      label: 'Gemini CLI',
      path: join(baseHome, '.gemini', 'GEMINI.md'),
      standalone: false,
    },
  ];
  const extras: AgentEnvPaths['targets'] = (customTargets ?? []).map((t) => ({
    id: t.id,
    label: t.label,
    path: t.path,
    standalone: false,
    custom: true,
  }));
  return {
    homeDir: baseHome,
    cliWrapperPath: join(baseHome, '.local', 'bin', 'muse-workbench'),
    targets: [...builtin, ...extras],
  };
}

function shellQuote(value: string): string {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

export function buildCliWrapperContent(primaryCliPath: string): string {
  const packagedFallback = '/Applications/Muse Workbench.app/Contents/Resources/bin/muse.mjs';
  return [
    '#!/bin/sh',
    CLI_WRAPPER_MARKER,
    'set -eu',
    `PRIMARY=${shellQuote(primaryCliPath)}`,
    `FALLBACK=${shellQuote(packagedFallback)}`,
    'if [ -f "$PRIMARY" ]; then',
    '  TARGET="$PRIMARY"',
    'elif [ -f "$FALLBACK" ]; then',
    '  TARGET="$FALLBACK"',
    'else',
    '  echo "{\\"state\\":\\"error\\",\\"error\\":\\"找不到 Muse Workbench 的 muse.mjs，请先打开 Muse Workbench 并重新同步本机环境\\"}"',
    '  exit 1',
    'fi',
    'NODE_BIN="$(command -v node 2>/dev/null || true)"',
    'if [ -z "$NODE_BIN" ]; then',
    '  for cand in /opt/homebrew/bin/node /usr/local/bin/node "$HOME/.local/bin/node"; do',
    '    if [ -x "$cand" ]; then NODE_BIN="$cand"; break; fi',
    '  done',
    'fi',
    'if [ -z "$NODE_BIN" ]; then',
    '  echo "{\\"state\\":\\"error\\",\\"error\\":\\"本机未找到 node 运行环境\\"}"',
    '  exit 1',
    'fi',
    'exec "$NODE_BIN" "$TARGET" "$@"',
    '',
  ].join('\n');
}

async function atomicWriteText(filePath: string, content: string, mode = 0o644): Promise<void> {
  await mkdir(dirname(filePath), { recursive: true });
  const temp = `${filePath}.${randomUUID()}.tmp`;
  await writeFile(temp, content, { flag: 'wx', mode });
  try {
    await chmod(temp, mode);
    await rename(temp, filePath);
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    throw err;
  }
}

export function upsertMarkedRuleBlock(existing: string | null, block = AGENT_RULE_BLOCK): string {
  if (!existing || !existing.trim()) {
    return block + '\n';
  }
  const startIdx = existing.indexOf(RULE_MARKER_START);
  const endIdx = existing.indexOf(RULE_MARKER_END);
  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = existing.slice(0, startIdx);
    const after = existing.slice(endIdx + RULE_MARKER_END.length);
    return before + block + after;
  }
  const sep = existing.endsWith('\n\n') ? '' : existing.endsWith('\n') ? '\n' : '\n\n';
  return existing + sep + block + '\n';
}

export function removeMarkedRuleBlock(existing: string): string | null {
  const startIdx = existing.indexOf(RULE_MARKER_START);
  const endIdx = existing.indexOf(RULE_MARKER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) {
    return existing;
  }
  const before = existing.slice(0, startIdx).replace(/\n+$/, '');
  const after = existing.slice(endIdx + RULE_MARKER_END.length).replace(/^\n+/, '');
  if (!before && !after) return null;
  if (!before) return after + (after.endsWith('\n') ? '' : '\n');
  if (!after) return before + '\n';
  return `${before}\n\n${after}${after.endsWith('\n') ? '' : '\n'}`;
}

function classifyRuleContent(content: string | null): 'synced' | 'outdated' | 'missing' {
  if (!content) return 'missing';
  const startIdx = content.indexOf(RULE_MARKER_START);
  const endIdx = content.indexOf(RULE_MARKER_END);
  if (startIdx === -1 || endIdx === -1 || endIdx <= startIdx) return 'missing';
  const slice = content.slice(startIdx, endIdx + RULE_MARKER_END.length);
  return slice === AGENT_RULE_BLOCK ? 'synced' : 'outdated';
}

async function readRegularFileSafe(filePath: string): Promise<{ exists: boolean; content: string | null; isForeign?: boolean }> {
  const info = await lstat(filePath).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    throw e;
  });
  if (!info) return { exists: false, content: null };
  if (info.isSymbolicLink() || !info.isFile()) return { exists: true, content: null, isForeign: true };
  if (info.size > 1024 * 1024) return { exists: true, content: null, isForeign: true };
  return { exists: true, content: await readFile(filePath, 'utf8') };
}

export async function inspectProjectGuideStatus(root: string): Promise<'latest' | 'upgradeable' | 'missing' | 'custom'> {
  const info = await inspectPath(root, GUIDE_NAME).catch(() => undefined);
  if (!info) return 'missing';
  if (info.size > 256 * 1024) return 'custom';
  const text = await readFile(join(root, GUIDE_NAME), 'utf8').catch(() => '');
  if (text === guide) return 'latest';
  if (LEGACY_OFFICIAL_GUIDES.has(text)) return 'upgradeable';
  return 'custom';
}

export async function upgradeProjectGuideIfOfficial(root: string): Promise<'upgraded' | 'latest' | 'custom'> {
  const status = await inspectProjectGuideStatus(root);
  if (status === 'latest') return 'latest';
  if (status === 'custom') return 'custom';
  await saveFile(join(root, GUIDE_NAME), guide, status === 'upgradeable');
  return 'upgraded';
}

export async function inspectProjectAgentsMdStatus(root: string): Promise<'synced' | 'outdated' | 'missing'> {
  const file = await readRegularFileSafe(join(root, AGENTS_MD_NAME)).catch(() => ({
    exists: false,
    content: null,
    isForeign: false,
  }));
  if (file.isForeign) return 'outdated';
  return classifyRuleContent(file.content);
}

export async function syncProjectAgentsMd(root: string): Promise<void> {
  const targetPath = join(root, AGENTS_MD_NAME);
  const existing = await readRegularFileSafe(targetPath);
  if (existing.isForeign) {
    throw new Error(`项目 ${AGENTS_MD_NAME} 不可写或是符号链接，已跳过覆盖`);
  }
  const nextContent = upsertMarkedRuleBlock(existing.content);
  if (existing.content !== nextContent) {
    await atomicWriteText(targetPath, nextContent, 0o644);
  }
}

export async function unsyncProjectAgentsMd(root: string): Promise<void> {
  const targetPath = join(root, AGENTS_MD_NAME);
  const existing = await readRegularFileSafe(targetPath).catch(() => ({
    exists: false,
    content: null,
    isForeign: false,
  }));
  if (!existing.exists || existing.isForeign || !existing.content) return;
  const cleaned = removeMarkedRuleBlock(existing.content);
  if (cleaned === null) {
    await unlink(targetPath).catch(() => undefined);
  } else if (cleaned !== existing.content) {
    await atomicWriteText(targetPath, cleaned, 0o644);
  }
}

export async function inspectAgentEnvSync(opts: {
  cliPath?: string;
  projectRoots?: string[];
  homeDir?: string;
  customTargets?: readonly CustomAgentRuleTarget[];
}): Promise<AgentEnvSyncStatus> {
  const safeCustom = normalizeCustomRuleTargets(opts.customTargets, opts.homeDir);
  const envPaths = resolveAgentEnvPaths(opts.homeDir, safeCustom);
  let cliWrapperState: AgentEnvSyncStatus['cliWrapperState'] = 'missing';

  const wrapperFile = await readRegularFileSafe(envPaths.cliWrapperPath).catch(() => ({
    exists: false,
    content: null,
    isForeign: false,
  }));
  if (wrapperFile.exists) {
    if (wrapperFile.isForeign || !wrapperFile.content?.includes(CLI_WRAPPER_MARKER)) {
      cliWrapperState = 'conflict';
    } else if (!opts.cliPath || wrapperFile.content === buildCliWrapperContent(opts.cliPath)) {
      cliWrapperState = 'synced';
    } else {
      cliWrapperState = 'outdated';
    }
  }

  const targets: AgentRuleTargetStatus[] = await Promise.all(
    envPaths.targets.map(async (t): Promise<AgentRuleTargetStatus> => {
      const file = await readRegularFileSafe(t.path).catch(() => ({
        exists: false,
        content: null,
        isForeign: false,
      }));
      const state = file.isForeign ? 'outdated' : classifyRuleContent(file.content);
      return { id: t.id, label: t.label, path: t.path, state, ...(t.custom ? { custom: true } : {}) };
    }),
  );

  const projectGuides: Record<string, 'latest' | 'upgradeable' | 'missing' | 'custom'> = {};
  const projectAgentsMd: Record<string, 'synced' | 'outdated' | 'missing'> = {};
  for (const root of opts.projectRoots ?? []) {
    projectGuides[root] = await inspectProjectGuideStatus(root);
    projectAgentsMd[root] = await inspectProjectAgentsMdStatus(root);
  }

  return {
    cliWrapperPath: envPaths.cliWrapperPath,
    cliWrapperState,
    targets,
    customTargets: safeCustom,
    projectGuides,
    projectAgentsMd,
  };
}

export async function syncAgentEnvironment(opts: {
  cliPath: string;
  projectRoots?: string[];
  homeDir?: string;
  customTargets?: readonly CustomAgentRuleTarget[];
}): Promise<AgentEnvSyncStatus> {
  const safeCustom = normalizeCustomRuleTargets(opts.customTargets, opts.homeDir);
  const envPaths = resolveAgentEnvPaths(opts.homeDir, safeCustom);

  // 1. Install or update ~/.local/bin/muse-workbench safely (never overwrite unrelated binary)
  const existingWrapper = await readRegularFileSafe(envPaths.cliWrapperPath);
  if (existingWrapper.exists && (existingWrapper.isForeign || !existingWrapper.content?.includes(CLI_WRAPPER_MARKER))) {
    throw new Error(`检测到 ${envPaths.cliWrapperPath} 已被其他程序占用，未覆盖`);
  }
  const desiredWrapper = buildCliWrapperContent(opts.cliPath);
  if (existingWrapper.content !== desiredWrapper) {
    await atomicWriteText(envPaths.cliWrapperPath, desiredWrapper, 0o755);
  } else {
    await chmod(envPaths.cliWrapperPath, 0o755).catch(() => undefined);
  }

  // 2. Idempotently upsert marked rule block into all built-in + custom Agent global instruction files
  for (const target of envPaths.targets) {
    const existing = await readRegularFileSafe(target.path);
    if (existing.isForeign) {
      throw new Error(`${target.label} 规则路径 ${target.path} 不可写或是符号链接，已跳过覆盖`);
    }
    const nextContent = upsertMarkedRuleBlock(existing.content);
    if (existing.content !== nextContent) {
      await atomicWriteText(target.path, nextContent, 0o644);
    }
  }

  // 3. Upgrade untouched legacy MUSE_WORKBENCH.md & upsert universal AGENTS.md marked block in connected projects
  for (const root of opts.projectRoots ?? []) {
    await upgradeProjectGuideIfOfficial(root).catch(() => undefined);
    await syncProjectAgentsMd(root).catch(() => undefined);
  }

  return inspectAgentEnvSync({ ...opts, customTargets: safeCustom });
}

export async function removeCustomRuleTargetBlock(targetPath: string): Promise<void> {
  const existing = await readRegularFileSafe(targetPath).catch(() => ({
    exists: false,
    content: null,
    isForeign: false,
  }));
  if (!existing.exists || existing.isForeign || !existing.content) return;
  const cleaned = removeMarkedRuleBlock(existing.content);
  if (cleaned === null) {
    await unlink(targetPath).catch(() => undefined);
  } else if (cleaned !== existing.content) {
    await atomicWriteText(targetPath, cleaned, 0o644);
  }
}

export async function unsyncAgentEnvironment(opts?: {
  cliPath?: string;
  projectRoots?: string[];
  homeDir?: string;
  customTargets?: readonly CustomAgentRuleTarget[];
}): Promise<AgentEnvSyncStatus> {
  const safeCustom = normalizeCustomRuleTargets(opts?.customTargets, opts?.homeDir);
  const envPaths = resolveAgentEnvPaths(opts?.homeDir, safeCustom);

  // 1. Remove our CLI wrapper only if it contains our marker
  const existingWrapper = await readRegularFileSafe(envPaths.cliWrapperPath).catch(() => ({
    exists: false,
    content: null,
    isForeign: false,
  }));
  if (existingWrapper.exists && !existingWrapper.isForeign && existingWrapper.content?.includes(CLI_WRAPPER_MARKER)) {
    await unlink(envPaths.cliWrapperPath).catch(() => undefined);
  }

  // 2. Remove ONLY our marked block from each Agent rule file; delete standalone file if empty
  for (const target of envPaths.targets) {
    const existing = await readRegularFileSafe(target.path).catch(() => ({
      exists: false,
      content: null,
      isForeign: false,
    }));
    if (!existing.exists || existing.isForeign || !existing.content) continue;
    const cleaned = removeMarkedRuleBlock(existing.content);
    if (cleaned === null && (target.standalone || target.custom)) {
      await unlink(target.path).catch(() => undefined);
    } else if (cleaned !== null && cleaned !== existing.content) {
      await atomicWriteText(target.path, cleaned, 0o644);
    }
  }

  // 3. Remove ONLY our marked block from connected projects' universal AGENTS.md
  for (const root of opts?.projectRoots ?? []) {
    await unsyncProjectAgentsMd(root).catch(() => undefined);
  }

  return inspectAgentEnvSync({ ...(opts ?? {}), customTargets: safeCustom });
}
