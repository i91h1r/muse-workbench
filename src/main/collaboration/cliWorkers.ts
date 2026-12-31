import { spawn, execFile, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import {
  CLI_WORKER_COMMANDS,
  CLI_WORKER_KINDS,
  CLI_WORKER_LABELS,
  type CliWorkerBinaryStatus,
  type CliWorkerConfig,
  type CliWorkerKind,
  type CliWorkerMode,
  type CliWorkerRuntimeState,
  type CliWorkersSettings,
  type ProjectTask,
  type ProjectView,
} from '../../shared/collaboration';
import { parseQuotaRetryAtFromText } from '../../shared/museQuota';

const execFileAsync = promisify(execFile);

const BINARY_CACHE_TTL_MS = 30_000;
const AUTH_POLL_INTERVAL_MS = 8_000;
const SWITCH_SETTLE_DELAY_MS = 2_500;
const RESET_TIME_GRACE_MS = 5_000;
const MAX_CHECKPOINT_LEN = 600;
const MAX_STDERR_TAIL = 16_384;
const MAX_ASSISTANT_TEXT = 200_000;
const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif)$/i;

export type CliFailureClass = 'quota' | 'auth' | 'session_rejected' | 'error';

export interface CliStreamEvent {
  sessionId?: string;
  progressStep?: string;
  assistantText?: string;
  isDelta?: boolean;
  errorText?: string;
}

export interface CliRunOutcome {
  status: 'completed' | 'paused_quota' | 'failed';
  worker: CliWorkerKind;
  workerSessionId?: string;
  checkpoint?: string;
  assistantText?: string;
  error?: string;
  failureClass?: CliFailureClass;
  quotaResetAt?: number;
  usedFallback?: boolean;
}

export interface CliSpawnRequest {
  worker: CliWorkerKind;
  binaryPath: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
}

export interface CliChildHandle {
  stdout: NodeJS.ReadableStream | null;
  stderr: NodeJS.ReadableStream | null;
  stdin: NodeJS.WritableStream | null;
  kill(signal?: NodeJS.Signals | number): boolean;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this;
  on(event: 'error', listener: (err: Error) => void): this;
}

export type CliSpawnFn = (req: CliSpawnRequest) => CliChildHandle;
export type CliBinaryDetector = (projectRoot?: string) => Promise<Record<CliWorkerKind, CliWorkerBinaryStatus>>;
export type CliAuthFingerprintFn = (worker: CliWorkerKind, binaryPath?: string) => Promise<string | null>;

interface PersistedWorkerState {
  state: 'idle' | 'paused_quota';
  pausedReason?: string;
  pausedAt?: string;
  quotaResetAt?: number;
  authFingerprintAtPause?: string | null;
  lastAutoResumedFingerprint?: string | null;
  lastResumedAt?: string;
  lastResumeTrigger?: 'auto_switch' | 'auto_reset' | 'manual';
  pausedTaskKey?: string;
  pausedProjectRoot?: string;
}

interface PendingSwitchCandidate {
  fingerprint: string;
  detectedAt: number;
}

export interface ActiveCliRun {
  taskUid: string;
  root: string;
  taskKey: string;
  taskLabel: string;
  worker: CliWorkerKind;
  mode: CliWorkerMode;
  binaryPath: string;
  cwd: string;
  groupDir: string;
  targetRelOutput: string;
  originalPrompt: string;
  taskReferences: string[];
  model?: string;
  sessionBindingKey?: string;
  isResumeAttempt: boolean;
  usedFallback: boolean;
  workerSessionId?: string;
  checkpointSteps: string[];
  checkpointText: string;
  assistantText: string;
  assistantChunks: string[];
  stderrTail: string;
  streamErrors: string[];
  startedAt: number;
  finished: boolean;
  outcome?: CliRunOutcome;
  child?: CliChildHandle;
  cancelled?: boolean;
  killTimer?: ReturnType<typeof setTimeout>;
}

const SAFE_ENV_KEYS = [
  'HOME', 'USER', 'LOGNAME', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TMPDIR',
  'CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'GEMINI_CONFIG_DIR', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME',
  'HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'NO_PROXY',
  'http_proxy', 'https_proxy', 'all_proxy', 'no_proxy',
  'SSL_CERT_FILE', 'NODE_EXTRA_CA_CERTS',
] as const;

export function buildCliEnv(): Record<string, string> {
  const home = homedir();
  const basePaths = [
    join(home, '.local/bin'),
    join(home, '.bun/bin'),
    join(home, '.npm-global/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  const existingPath = process.env.PATH ? process.env.PATH.split(':').filter(Boolean) : [];
  const mergedPath = [...new Set([...basePaths, ...existingPath])].join(':');
  const env: Record<string, string> = {
    HOME: home,
    PATH: mergedPath,
    LANG: process.env.LANG || 'en_US.UTF-8',
    CI: '1',
    NO_COLOR: '1',
  };
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (!val || /[\r\n\0]/.test(val)) continue;
    if (key.toLowerCase().includes('proxy') && key.toLowerCase() !== 'no_proxy') {
      if (val.length > 512 || !/^(?:https?|socks5h?|socks4a?):\/\/[^\s]+$/i.test(val.trim())) continue;
    }
    env[key] = val;
  }
  return env;
}

export function validateCliWorkersSettings(input: CliWorkersSettings): CliWorkersSettings {
  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    throw new Error('CLI 协作配置格式无效');
  }
  const out: CliWorkersSettings = {};
  for (const worker of CLI_WORKER_KINDS) {
    const raw = input[worker];
    if (!raw) continue;
    if (typeof raw !== 'object' || Array.isArray(raw)) throw new Error(`${CLI_WORKER_LABELS[worker]} 配置无效`);
    const mode: CliWorkerMode = raw.mode === 'readonly' ? 'readonly' : 'edit';
    out[worker] = {
      enabled: Boolean(raw.enabled),
      mode,
      autoResumeOnSwitch: raw.autoResumeOnSwitch !== false,
    };
  }
  return out;
}

async function resolveSafeBinary(command: string, projectRoot?: string): Promise<string | null> {
  const home = homedir();
  const candidates = [
    join(home, '.local/bin', command),
    '/opt/homebrew/bin/' + command,
    '/usr/local/bin/' + command,
    join(home, '.bun/bin', command),
    join(home, '.npm-global/bin', command),
    ...(process.env.PATH ? process.env.PATH.split(':').filter(Boolean).map(dir => join(dir, command)) : []),
  ];
  const seen = new Set<string>();
  const normalizedRoot = projectRoot ? await realpath(projectRoot).catch(() => projectRoot) : undefined;
  const uid = process.getuid ? process.getuid() : undefined;

  for (const rawPath of candidates) {
    if (seen.has(rawPath)) continue;
    seen.add(rawPath);
    try {
      const resolved = await realpath(rawPath);
      if (normalizedRoot && (resolved === normalizedRoot || resolved.startsWith(normalizedRoot + sep))) continue;
      const info = await lstat(resolved);
      if (!info.isFile()) continue;
      if (!(info.mode & 0o111)) continue;
      // Reject world-writable binaries; allow root or current user owned
      if (info.mode & 0o002) continue;
      if (uid !== undefined && info.uid !== 0 && info.uid !== uid) continue;
      return resolved;
    } catch {
      // candidate absent or unreadable
    }
  }
  return null;
}

export async function detectCliBinaries(projectRoot?: string): Promise<Record<CliWorkerKind, CliWorkerBinaryStatus>> {
  const env = buildCliEnv();
  const entries = await Promise.all(
    CLI_WORKER_KINDS.map(async (worker): Promise<[CliWorkerKind, CliWorkerBinaryStatus]> => {
      const command = CLI_WORKER_COMMANDS[worker];
      const binPath = await resolveSafeBinary(command, projectRoot);
      if (!binPath) {
        return [worker, { worker, command, installed: false }];
      }
      try {
        const { stdout, stderr } = await execFileAsync(binPath, ['--version'], {
          timeout: 5000,
          maxBuffer: 32 * 1024,
          env,
        });
        const firstLine = (stdout || stderr || '').split(/\r?\n/).map(s => s.trim()).find(Boolean) || '';
        const versionMatch = firstLine.match(/\b\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?\b/);
        return [worker, {
          worker,
          command,
          installed: true,
          path: binPath,
          version: versionMatch ? versionMatch[0] : firstLine.slice(0, 48) || undefined,
        }];
      } catch (err) {
        return [worker, {
          worker,
          command,
          installed: true,
          path: binPath,
          error: err instanceof Error ? err.message.slice(0, 120) : '无法读取版本',
        }];
      }
    }),
  );
  return Object.fromEntries(entries) as Record<CliWorkerKind, CliWorkerBinaryStatus>;
}

async function hashFileIfExists(filePath: string): Promise<string> {
  try {
    const info = await lstat(filePath);
    if (!info.isFile() || info.size > 2 * 1024 * 1024) return 'absent';
    const data = await readFile(filePath);
    return createHash('sha256').update(data).digest('hex');
  } catch {
    return 'absent';
  }
}

async function runSafeStatusCmd(binPath: string | undefined, args: string[]): Promise<string> {
  if (!binPath) return '';
  try {
    const { stdout, stderr } = await execFileAsync(binPath, args, {
      timeout: 5000,
      maxBuffer: 64 * 1024,
      env: buildCliEnv(),
    });
    return (stdout || stderr || '').trim();
  } catch (err) {
    const e = err as { stdout?: string; stderr?: string };
    return (e.stdout || e.stderr || '').trim();
  }
}

/**
 * Capture a non-reversible SHA-256 fingerprint of the active account / auth state for a CLI worker.
 * Never returns, stores, or logs raw credentials, tokens, or file contents.
 */
export async function captureAuthFingerprint(worker: CliWorkerKind, binaryPath?: string): Promise<string | null> {
  const home = homedir();
  const parts: string[] = [worker];
  if (worker === 'codex') {
    const codexHome = process.env.CODEX_HOME || join(home, '.codex');
    parts.push('auth:' + await hashFileIfExists(join(codexHome, 'auth.json')));
    parts.push('cfg:' + await hashFileIfExists(join(codexHome, 'config.toml')));
    const status = await runSafeStatusCmd(binaryPath, ['login', 'status']);
    parts.push('status:' + createHash('sha256').update(status).digest('hex'));
  } else if (worker === 'claude') {
    const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(home, '.claude');
    const status = await runSafeStatusCmd(binaryPath, ['auth', 'status']);
    parts.push('status:' + createHash('sha256').update(status).digest('hex'));
    parts.push('claude_json:' + await hashFileIfExists(join(home, '.claude.json')));
    parts.push('creds:' + await hashFileIfExists(join(claudeDir, '.credentials.json')));
  } else if (worker === 'gemini') {
    const geminiDir = process.env.GEMINI_CONFIG_DIR || join(home, '.gemini');
    parts.push('oauth:' + await hashFileIfExists(join(geminiDir, 'oauth_creds.json')));
    parts.push('accounts:' + await hashFileIfExists(join(geminiDir, 'google_accounts.json')));
    parts.push('settings:' + await hashFileIfExists(join(geminiDir, 'settings.json')));
  } else if (worker === 'antigravity') {
    const usage = await runSafeStatusCmd(binaryPath, ['usage']);
    parts.push('usage:' + createHash('sha256').update(usage).digest('hex'));
    parts.push('oauth:' + await hashFileIfExists(join(home, '.gemini', 'oauth_creds.json')));
    parts.push('accounts:' + await hashFileIfExists(join(home, '.gemini', 'google_accounts.json')));
  }
  return createHash('sha256').update(parts.join('|')).digest('hex');
}

export function extractCliQuotaResetAt(rawText: string, nowMs = Date.now()): number | undefined {
  const fromShared = parseQuotaRetryAtFromText(rawText, nowMs);
  if (fromShared) return fromShared;

  const text = rawText.normalize('NFKC').replace(/\s+/g, ' ');
  // "resets at 5:30 PM" / "resets 5pm" / "try again at 14:00"
  const clock = /(?:resets?|available|try again|retry|unlocks?)\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?\b/i.exec(text);
  if (clock && (clock[2] || clock[3])) {
    let hour = Number(clock[1]);
    const minute = clock[2] ? Number(clock[2]) : 0;
    const ampm = clock[3]?.toLowerCase();
    if (ampm === 'pm' && hour < 12) hour += 12;
    if (ampm === 'am' && hour === 12) hour = 0;
    if (hour >= 0 && hour <= 23 && minute >= 0 && minute <= 59) {
      const target = new Date(nowMs);
      target.setHours(hour, minute, 0, 0);
      if (target.getTime() <= nowMs + 30_000) {
        target.setDate(target.getDate() + 1);
      }
      const ts = target.getTime();
      if (ts > nowMs + 30_000 && ts <= nowMs + 31 * 86_400_000) return ts;
    }
  }
  return undefined;
}

const SESSION_REJECTED_RE =
  /(?:conversation|session|thread)\s+(?:not found|does not exist|invalid|expired|unavailable|cannot be resumed|belongs to another account)|no conversation found with session id|could not find (?:session|thread|conversation)|invalid (?:conversation|session|thread)[_\s-]?id|unauthorized to access (?:conversation|session|thread)/i;

const QUOTA_LIMIT_RE =
  /(?:\b429\b|rate[_\s-]?limit|too many requests|quota[_\s-]?(?:exceeded|exhausted|depleted|limit|reached)|insufficient[_\s_]?quota|resource[_\s-]?exhausted|usage[_\s-]?limit|hit your (?:usage |5-hour |weekly |daily |rate )?limit|out of (?:usage|credits?|quota)|weekly limit|5-hour limit|credit balance is too low|billing hard limit|exceeded your current quota|overload(?:ed)?_error|capacity[_\s-]?exhausted|额度(?:不足|已用完|用尽|耗尽|达上限)|超出(?:限额|配额|额度)|请求过于频繁|达到(?:使用|频率|额度)上限)/i;

const AUTH_EXPIRED_RE =
  /(?:\b401\b|unauthorized|authentication[_\s-]?(?:failed|error|required)|invalid[_\s-]?api[_\s-]?key|token[_\s-]?(?:expired|invalid|revoked)|not logged in|please (?:log ?in|sign ?in|authenticate)|re-?authenticate|credentials? (?:expired|invalid|missing)|login required|登录(?:已过期|失效)|未登录)/i;

export function classifyCliFailure(text: string, exitCode: number | null): CliFailureClass {
  const s = text.normalize('NFKC');
  if (SESSION_REJECTED_RE.test(s)) return 'session_rejected';
  if (QUOTA_LIMIT_RE.test(s)) return 'quota';
  if (AUTH_EXPIRED_RE.test(s)) return 'auth';
  return exitCode === 0 ? 'error' : 'error';
}

function summarizeStep(label: string): string {
  return label.replace(/\s+/g, ' ').trim().slice(0, 96);
}

export function appendCheckpoint(steps: string[], step: string): string {
  const clean = summarizeStep(step);
  if (clean && steps[steps.length - 1] !== clean) {
    steps.push(clean);
    if (steps.length > 8) steps.shift();
  }
  const joined = steps.join(' → ');
  return joined.length > MAX_CHECKPOINT_LEN ? joined.slice(-MAX_CHECKPOINT_LEN) : joined;
}

function extractTextFromContent(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const item of content) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    if (typeof rec.text === 'string') parts.push(rec.text);
    else if (typeof rec.content === 'string') parts.push(rec.content);
  }
  return parts.join('');
}

/**
 * Parse a single NDJSON / stream-json line emitted by Codex, Claude Code, Gemini CLI, or Antigravity CLI.
 */
export function parseCliStreamLine(worker: CliWorkerKind, rawLine: string): CliStreamEvent | null {
  const line = rawLine.trim();
  if (!line || !line.startsWith('{')) return null;
  let obj: Record<string, unknown>;
  try {
    const parsed = JSON.parse(line);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    obj = parsed as Record<string, unknown>;
  } catch {
    return null;
  }

  const out: CliStreamEvent = {};
  // Generic session ID extraction across all 4 CLIs
  const sidCandidates = [
    obj.thread_id,
    obj.session_id,
    obj.sessionId,
    obj.conversation_id,
    obj.conversationId,
    (obj.thread as Record<string, unknown> | undefined)?.id,
    (obj.session as Record<string, unknown> | undefined)?.id,
    (obj.conversation as Record<string, unknown> | undefined)?.id,
  ];
  for (const cand of sidCandidates) {
    if (typeof cand === 'string' && cand.trim() && cand.length <= 160) {
      out.sessionId = cand.trim();
      break;
    }
  }

  const type = typeof obj.type === 'string' ? obj.type : '';

  // Error extraction
  if (type === 'error' || type === 'turn.failed' || obj.is_error === true || typeof obj.error === 'string' || (obj.error && typeof obj.error === 'object')) {
    const errObj = obj.error as Record<string, unknown> | string | undefined;
    const errMsg =
      typeof errObj === 'string'
        ? errObj
        : typeof errObj?.message === 'string'
          ? errObj.message
          : typeof obj.message === 'string'
            ? obj.message
            : typeof obj.result === 'string' && obj.is_error === true
              ? obj.result
              : '';
    if (errMsg) out.errorText = errMsg;
  }

  if (worker === 'codex') {
    if (type === 'item.completed' || type === 'item.started') {
      const item = obj.item as Record<string, unknown> | undefined;
      const itemType = typeof item?.type === 'string' ? item.type : '';
      if (itemType === 'agent_message' || itemType === 'message') {
        const txt = typeof item?.text === 'string' ? item.text : extractTextFromContent(item?.content);
        if (txt) out.assistantText = txt;
      } else if (itemType === 'command_execution' && typeof item?.command === 'string') {
        out.progressStep = `执行命令: ${item.command}`;
      } else if (itemType === 'file_change' && Array.isArray(item?.changes)) {
        const paths = (item.changes as Array<Record<string, unknown>>)
          .map(c => (typeof c.path === 'string' ? c.path.split('/').pop() : ''))
          .filter(Boolean)
          .slice(0, 3);
        if (paths.length) out.progressStep = `修改文件: ${paths.join(', ')}`;
      } else if (itemType === 'mcp_tool_call' && typeof item?.tool === 'string') {
        out.progressStep = `调用工具: ${item.tool}`;
      }
    }
    return Object.keys(out).length ? out : null;
  }

  if (worker === 'claude') {
    if (type === 'assistant') {
      const msg = obj.message as Record<string, unknown> | undefined;
      const content = msg?.content;
      if (Array.isArray(content)) {
        const texts: string[] = [];
        for (const block of content) {
          if (!block || typeof block !== 'object') continue;
          const b = block as Record<string, unknown>;
          if (b.type === 'text' && typeof b.text === 'string') texts.push(b.text);
          if (b.type === 'tool_use' && typeof b.name === 'string') {
            const inp = b.input as Record<string, unknown> | undefined;
            const target = typeof inp?.file_path === 'string'
              ? inp.file_path.split('/').pop()
              : typeof inp?.command === 'string'
                ? inp.command
                : '';
            out.progressStep = target ? `${b.name}: ${target}` : `调用 ${b.name}`;
          }
        }
        if (texts.length) out.assistantText = texts.join('\n');
      }
    } else if (type === 'result' && typeof obj.result === 'string' && !obj.is_error) {
      out.assistantText = obj.result;
    }
    return Object.keys(out).length ? out : null;
  }

  // Gemini CLI & Antigravity CLI stream-json events
  if (type === 'message' || type === 'assistant' || type === 'text' || type === 'content_block_delta') {
    const role = typeof obj.role === 'string' ? obj.role : '';
    if (!role || role === 'assistant' || role === 'model') {
      const txt =
        typeof obj.content === 'string'
          ? obj.content
          : typeof obj.text === 'string'
            ? obj.text
            : typeof (obj.delta as Record<string, unknown> | undefined)?.text === 'string'
              ? String((obj.delta as Record<string, unknown>).text)
              : extractTextFromContent((obj.message as Record<string, unknown> | undefined)?.content ?? obj.content);
      if (txt) {
        out.assistantText = txt;
        if (obj.delta === true || type === 'content_block_delta') out.isDelta = true;
      }
    }
  } else if (type === 'tool_use' || type === 'tool_call') {
    const name = typeof obj.tool_name === 'string' ? obj.tool_name : typeof obj.name === 'string' ? obj.name : '';
    if (name) out.progressStep = `调用 ${name}`;
  } else if (type === 'result' || type === 'final') {
    const txt = typeof obj.result === 'string' ? obj.result : typeof obj.response === 'string' ? obj.response : '';
    if (txt && !obj.is_error) out.assistantText = txt;
  }

  return Object.keys(out).length ? out : null;
}

export function buildCliArgs(opts: {
  worker: CliWorkerKind;
  mode: CliWorkerMode;
  prompt: string;
  projectRoot: string;
  sessionId?: string;
  isResume: boolean;
  model?: string;
  imagePaths?: string[];
}): string[] {
  const { worker, mode, prompt, projectRoot, sessionId, isResume, model, imagePaths = [] } = opts;

  if (worker === 'codex') {
    const sandbox = mode === 'readonly' ? 'read-only' : 'workspace-write';
    const imgArgs = imagePaths.flatMap(p => ['-i', p]);
    if (isResume && sessionId) {
      return [
        'exec',
        '--sandbox', sandbox,
        '--skip-git-repo-check',
        'resume',
        '--json',
        ...(model ? ['-m', model] : []),
        ...imgArgs,
        sessionId,
        prompt,
      ];
    }
    return [
      'exec',
      '--json',
      '--skip-git-repo-check',
      '-C', projectRoot,
      '--sandbox', sandbox,
      ...(model ? ['-m', model] : []),
      ...imgArgs,
      prompt,
    ];
  }

  if (worker === 'claude') {
    const perm = mode === 'readonly' ? 'plan' : 'acceptEdits';
    if (isResume && sessionId) {
      return [
        '--resume', sessionId,
        '--allow-account-switch',
        '-p',
        '--output-format', 'stream-json',
        '--verbose',
        '--permission-mode', perm,
        ...(model ? ['--model', model] : []),
        prompt,
      ];
    }
    return [
      ...(sessionId ? ['--session-id', sessionId] : []),
      '-p',
      '--output-format', 'stream-json',
      '--verbose',
      '--permission-mode', perm,
      ...(model ? ['--model', model] : []),
      prompt,
    ];
  }

  if (worker === 'gemini') {
    const approval = mode === 'readonly' ? 'plan' : 'auto_edit';
    return [
      ...(isResume && sessionId ? ['--resume', sessionId] : []),
      '--output-format', 'stream-json',
      '--approval-mode', approval,
      ...(model ? ['--model', model] : []),
      '-p', prompt,
    ];
  }

  // antigravity (agy)
  const agyMode = mode === 'readonly' ? 'plan' : 'accept-edits';
  return [
    ...(isResume && sessionId ? ['--conversation', sessionId] : []),
    '--print',
    '--output-format', 'stream-json',
    '--print-timeout', '0',
    '--mode', agyMode,
    ...(mode === 'readonly' ? ['--sandbox'] : []),
    ...(model ? ['--model', model] : []),
    prompt,
  ];
}

export function buildTaskExecutionPrompt(opts: {
  project: ProjectView;
  task: ProjectTask;
  groupDir: string;
  targetOutputAbsPath: string;
  isNamedSessionContinuation: boolean;
  isRevisionContinuation: boolean;
}): string {
  const { project, task, groupDir, targetOutputAbsPath, isNamedSessionContinuation, isRevisionContinuation } = opts;
  const header = isRevisionContinuation
    ? `[返修任务 ${task.id} v${task.version}：${task.title}]（延续上一版本会话，请直接基于已有修改继续修订）`
    : isNamedSessionContinuation
      ? `[同会话新任务 ${task.id} v${task.version}：${task.title}]（延续会话标签 "${task.session}"）`
      : `[项目协作任务 ${task.id} v${task.version}：${task.title}]`;
  const lines = [header, `项目根目录：${project.root}`];
  if (groupDir !== project.root) lines.push(`当前分组目录：${groupDir}`);
  if (task.references.length > 0) {
    lines.push('参考文件：');
    for (const ref of task.references) {
      lines.push(`- ${join(groupDir, ref)}`);
    }
  }
  if (task.output) {
    lines.push(`约定交付文件路径：${targetOutputAbsPath}（如直接写入该文件，工作台将自动校验并归档；若仅在回复中输出文本，工作台会自动保存为该文件）`);
  }
  lines.push('', '任务要求：', task.prompt);
  return lines.join('\n');
}

export function buildResumeContinuationPrompt(checkpoint?: string): string {
  const lines = [
    '[续跑指令] 上一轮执行因账号额度不足暂停，现已切号/恢复额度。',
    '请严格基于本会话已有上下文与项目磁盘当前状态，只继续完成尚未做完的部分，严禁重复执行已完成的操作或覆盖已正确保存的文件。',
  ];
  if (checkpoint) {
    lines.push(`暂停前最后记录到的进展：${checkpoint}`);
  }
  lines.push('完成后直接给出最终交付结果摘要。');
  return lines.join('\n');
}

export function buildFallbackBriefPrompt(opts: {
  originalPrompt: string;
  checkpoint?: string;
  projectRoot: string;
  targetOutputAbsPath: string;
}): string {
  const lines = [
    '[跨账号切号接续任务] 上一会话因额度不足暂停，切换新账号后原会话无法直接续接，现开启新会话接力完成剩余工作。',
    `项目根目录：${opts.projectRoot}`,
    `目标交付文件：${opts.targetOutputAbsPath}`,
  ];
  if (opts.checkpoint) {
    lines.push(`上一账号暂停前已记录的步骤：${opts.checkpoint}`);
  }
  lines.push(
    '硬性要求：动手前先检查磁盘上已存在或已修改的文件，严禁重做已经正确完成的部分，只补齐剩余工作并完成最终交付。',
    '',
    '原始任务要求：',
    opts.originalPrompt,
  );
  return lines.join('\n');
}

function defaultSpawn(req: CliSpawnRequest): CliChildHandle {
  const child: ChildProcess = spawn(req.binaryPath, req.args, {
    cwd: req.cwd,
    env: req.env,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin?.end();
  return child as unknown as CliChildHandle;
}

export class CliWorkerManager {
  private runtime = new Map<CliWorkerKind, PersistedWorkerState>();
  private sessionBindings = new Map<string, string>();
  private activeByWorker = new Map<CliWorkerKind, ActiveCliRun>();
  private activeByTask = new Map<string, ActiveCliRun>();
  private completedRuns = new Map<string, ActiveCliRun>();
  private binaryCache?: { at: number; data: Record<CliWorkerKind, CliWorkerBinaryStatus> };
  private lastAuthPollAt = new Map<CliWorkerKind, number>();
  private pendingSwitch = new Map<CliWorkerKind, PendingSwitchCandidate>();
  private authPollInFlight = new Set<CliWorkerKind>();

  private readonly spawnFn: CliSpawnFn;
  private readonly detectBinariesFn: CliBinaryDetector;
  private readonly fingerprintFn: CliAuthFingerprintFn;
  private readonly nowFn: () => number;
  private readonly onWorkerPaused?: (worker: CliWorkerKind, reason: string, resetAt?: number) => void;
  private readonly onWorkerResumed?: (worker: CliWorkerKind, trigger: 'auto_switch' | 'auto_reset' | 'manual') => void;

  constructor(
    private readonly db: DatabaseSync,
    opts?: {
      spawnProcess?: CliSpawnFn;
      detectBinaries?: CliBinaryDetector;
      captureAuthFingerprint?: CliAuthFingerprintFn;
      now?: () => number;
      onWorkerPaused?: (worker: CliWorkerKind, reason: string, resetAt?: number) => void;
      onWorkerResumed?: (worker: CliWorkerKind, trigger: 'auto_switch' | 'auto_reset' | 'manual') => void;
    },
  ) {
    this.spawnFn = opts?.spawnProcess ?? defaultSpawn;
    this.detectBinariesFn = opts?.detectBinaries ?? detectCliBinaries;
    this.fingerprintFn = opts?.captureAuthFingerprint ?? captureAuthFingerprint;
    this.nowFn = opts?.now ?? (() => Date.now());
    this.onWorkerPaused = opts?.onWorkerPaused;
    this.onWorkerResumed = opts?.onWorkerResumed;
    this.loadPersisted();
  }

  private getSetting(key: string): string | undefined {
    return this.db.prepare('SELECT value FROM settings WHERE key = ?').get(key)?.value as string | undefined;
  }

  private putSetting(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)').run(key, value);
  }

  private loadPersisted(): void {
    try {
      const rawRuntime = JSON.parse(this.getSetting('cli-worker-runtime') || '{}') as Record<string, PersistedWorkerState>;
      for (const worker of CLI_WORKER_KINDS) {
        const entry = rawRuntime[worker];
        if (entry && entry.state === 'paused_quota') {
          this.runtime.set(worker, entry);
        } else {
          this.runtime.set(worker, { state: 'idle' });
        }
      }
    } catch {
      for (const worker of CLI_WORKER_KINDS) this.runtime.set(worker, { state: 'idle' });
    }
    try {
      const rawSessions = JSON.parse(this.getSetting('cli-worker-sessions') || '{}') as Record<string, string>;
      for (const [k, v] of Object.entries(rawSessions)) {
        if (typeof v === 'string' && v.trim()) this.sessionBindings.set(k, v.trim());
      }
    } catch {
      // ignore corrupt persisted sessions
    }
  }

  private saveRuntime(): void {
    const obj: Record<string, PersistedWorkerState> = {};
    for (const worker of CLI_WORKER_KINDS) {
      obj[worker] = this.runtime.get(worker) ?? { state: 'idle' };
    }
    this.putSetting('cli-worker-runtime', JSON.stringify(obj));
  }

  private saveSessions(): void {
    const obj: Record<string, string> = {};
    for (const [k, v] of this.sessionBindings) obj[k] = v;
    this.putSetting('cli-worker-sessions', JSON.stringify(obj));
  }

  sessionBindingKey(root: string, group: string, worker: CliWorkerKind, tag: string): string {
    return JSON.stringify([root, group, worker, tag]);
  }

  getNamedSession(root: string, group: string, worker: CliWorkerKind, tag: string): string | undefined {
    return this.sessionBindings.get(this.sessionBindingKey(root, group, worker, tag));
  }

  setNamedSession(key: string, sessionId: string): void {
    if (!sessionId.trim()) return;
    if (this.sessionBindings.get(key) === sessionId.trim()) return;
    this.sessionBindings.set(key, sessionId.trim());
    this.saveSessions();
  }

  async getBinaries(projectRoot?: string, force = false): Promise<Record<CliWorkerKind, CliWorkerBinaryStatus>> {
    const now = this.nowFn();
    if (!force && this.binaryCache && now - this.binaryCache.at < BINARY_CACHE_TTL_MS) {
      return this.binaryCache.data;
    }
    const data = await this.detectBinariesFn(projectRoot);
    this.binaryCache = { at: now, data };
    return data;
  }

  isPaused(worker: CliWorkerKind): boolean {
    return this.runtime.get(worker)?.state === 'paused_quota';
  }

  isWorkerBusy(worker: CliWorkerKind): boolean {
    return this.activeByWorker.has(worker);
  }

  isTaskRunning(taskUid: string): boolean {
    return this.activeByTask.has(taskUid);
  }

  getActiveRun(taskUid: string): ActiveCliRun | undefined {
    return this.activeByTask.get(taskUid);
  }

  takeCompletedRun(taskUid: string): ActiveCliRun | undefined {
    const run = this.completedRuns.get(taskUid);
    if (run) this.completedRuns.delete(taskUid);
    return run;
  }

  getRuntimeSnapshot(
    binaries?: Record<CliWorkerKind, CliWorkerBinaryStatus>,
    autoResumeEnabled?: Partial<Record<CliWorkerKind, boolean>>,
  ): Record<CliWorkerKind, CliWorkerRuntimeState> {
    const out = {} as Record<CliWorkerKind, CliWorkerRuntimeState>;
    for (const worker of CLI_WORKER_KINDS) {
      const persisted = this.runtime.get(worker) ?? { state: 'idle' };
      const active = this.activeByWorker.get(worker);
      const installed = binaries ? binaries[worker]?.installed !== false : true;
      if (active) {
        out[worker] = {
          worker,
          state: 'running',
          activeTaskKey: active.taskKey,
          activeProjectRoot: active.root,
          activeTaskLabel: active.taskLabel,
          ...(persisted.lastResumedAt ? { lastResumedAt: persisted.lastResumedAt } : {}),
          ...(persisted.lastResumeTrigger ? { lastResumeTrigger: persisted.lastResumeTrigger } : {}),
        };
      } else if (persisted.state === 'paused_quota') {
        out[worker] = {
          worker,
          state: 'paused_quota',
          ...(persisted.pausedTaskKey ? { activeTaskKey: persisted.pausedTaskKey } : {}),
          ...(persisted.pausedProjectRoot ? { activeProjectRoot: persisted.pausedProjectRoot } : {}),
          ...(persisted.pausedReason ? { pausedReason: persisted.pausedReason } : {}),
          ...(persisted.pausedAt ? { pausedAt: persisted.pausedAt } : {}),
          ...(persisted.quotaResetAt ? { quotaResetAt: persisted.quotaResetAt } : {}),
          autoResumeWatching: autoResumeEnabled?.[worker] !== false,
          ...(persisted.lastResumedAt ? { lastResumedAt: persisted.lastResumedAt } : {}),
          ...(persisted.lastResumeTrigger ? { lastResumeTrigger: persisted.lastResumeTrigger } : {}),
        };
      } else if (!installed) {
        out[worker] = { worker, state: 'unavailable' };
      } else {
        out[worker] = {
          worker,
          state: 'idle',
          ...(persisted.lastResumedAt ? { lastResumedAt: persisted.lastResumedAt } : {}),
          ...(persisted.lastResumeTrigger ? { lastResumeTrigger: persisted.lastResumeTrigger } : {}),
        };
      }
    }
    return out;
  }

  ensurePausedState(worker: CliWorkerKind, opts: { reason: string; pausedAt?: string; quotaResetAt?: number; taskKey?: string; root?: string }): void {
    const cur = this.runtime.get(worker);
    if (cur?.state === 'paused_quota') return;
    this.runtime.set(worker, {
      state: 'paused_quota',
      pausedReason: opts.reason,
      pausedAt: opts.pausedAt ?? new Date(this.nowFn()).toISOString(),
      quotaResetAt: opts.quotaResetAt,
      pausedTaskKey: opts.taskKey,
      pausedProjectRoot: opts.root,
    });
    this.saveRuntime();
  }

  async pauseWorker(worker: CliWorkerKind, reason: string, opts?: { quotaResetAt?: number; taskKey?: string; root?: string; binaryPath?: string; notify?: boolean }): Promise<void> {
    const binPath = opts?.binaryPath ?? (await this.getBinaries())[worker]?.path;
    const fp = await this.fingerprintFn(worker, binPath).catch(() => null);
    const prev = this.runtime.get(worker);
    this.runtime.set(worker, {
      state: 'paused_quota',
      pausedReason: reason,
      pausedAt: new Date(this.nowFn()).toISOString(),
      quotaResetAt: opts?.quotaResetAt,
      authFingerprintAtPause: fp,
      lastAutoResumedFingerprint: prev?.lastAutoResumedFingerprint,
      lastResumedAt: prev?.lastResumedAt,
      lastResumeTrigger: prev?.lastResumeTrigger,
      pausedTaskKey: opts?.taskKey,
      pausedProjectRoot: opts?.root,
    });
    this.pendingSwitch.delete(worker);
    this.lastAuthPollAt.set(worker, this.nowFn());
    this.saveRuntime();
    if (opts?.notify !== false) {
      this.onWorkerPaused?.(worker, reason, opts?.quotaResetAt);
    }
  }

  resumeWorker(worker: CliWorkerKind, trigger: 'auto_switch' | 'auto_reset' | 'manual' = 'manual', nextFingerprint?: string | null): boolean {
    const cur = this.runtime.get(worker);
    if (!cur || cur.state !== 'paused_quota') return false;
    this.runtime.set(worker, {
      state: 'idle',
      lastResumedAt: new Date(this.nowFn()).toISOString(),
      lastResumeTrigger: trigger,
      lastAutoResumedFingerprint:
        trigger === 'auto_switch'
          ? (nextFingerprint ?? cur.lastAutoResumedFingerprint)
          : undefined,
    });
    this.pendingSwitch.delete(worker);
    this.saveRuntime();
    this.onWorkerResumed?.(worker, trigger);
    return true;
  }

  /**
   * Poll paused CLI workers for:
   * 1. Exact quota reset time reached (+5s grace) -> auto-resume
   * 2. Background external account switch (fingerprint changed + settled 2.5s) -> auto-resume
   * Non-blocking and throttled (every 8s) so scan loops stay fast.
   */
  async tickAutoResume(autoResumeEnabled: Partial<Record<CliWorkerKind, boolean>>, binaries?: Record<CliWorkerKind, CliWorkerBinaryStatus>): Promise<CliWorkerKind[]> {
    const now = this.nowFn();
    const resumed: CliWorkerKind[] = [];

    for (const worker of CLI_WORKER_KINDS) {
      const state = this.runtime.get(worker);
      if (!state || state.state !== 'paused_quota') continue;
      if (this.activeByWorker.has(worker)) continue;

      // 1. Exact reset timestamp auto-resume
      if (state.quotaResetAt && now >= state.quotaResetAt + RESET_TIME_GRACE_MS) {
        if (this.resumeWorker(worker, 'auto_reset')) resumed.push(worker);
        continue;
      }

      // 2. Background account-switch detection
      if (autoResumeEnabled[worker] === false) continue;
      if (this.authPollInFlight.has(worker)) continue;

      const pending = this.pendingSwitch.get(worker);
      const lastPoll = this.lastAuthPollAt.get(worker) ?? 0;
      const pollWait = pending ? SWITCH_SETTLE_DELAY_MS : AUTH_POLL_INTERVAL_MS;
      if (now - lastPoll < pollWait) continue;

      this.authPollInFlight.add(worker);
      this.lastAuthPollAt.set(worker, now);
      try {
        const binPath = binaries?.[worker]?.path ?? this.binaryCache?.data[worker]?.path;
        const currentFp = await this.fingerprintFn(worker, binPath);
        if (!currentFp) continue;

        // If baseline fingerprint wasn't captured yet (e.g. restored from disk), capture baseline now
        if (!state.authFingerprintAtPause) {
          state.authFingerprintAtPause = currentFp;
          this.saveRuntime();
          continue;
        }

        const changedFromPause = currentFp !== state.authFingerprintAtPause;
        const alreadyAutoTried = Boolean(state.lastAutoResumedFingerprint && currentFp === state.lastAutoResumedFingerprint);

        if (!changedFromPause || alreadyAutoTried) {
          this.pendingSwitch.delete(worker);
          continue;
        }

        if (!pending || pending.fingerprint !== currentFp) {
          // Record candidate and wait for settle debounce to ensure external tool finished writing auth files
          this.pendingSwitch.set(worker, { fingerprint: currentFp, detectedAt: now });
          continue;
        }

        if (now - pending.detectedAt >= SWITCH_SETTLE_DELAY_MS) {
          if (this.resumeWorker(worker, 'auto_switch', currentFp)) {
            resumed.push(worker);
          }
        }
      } catch {
        // Ignore transient status probe error; next tick will retry
      } finally {
        this.authPollInFlight.delete(worker);
      }
    }

    return resumed;
  }

  /**
   * Launch a CLI task run with strict single-flight locking (per worker & per task).
   * Returns false if worker is paused, busy, or this task is already running.
   */
  startRun(params: {
    taskUid: string;
    project: ProjectView;
    task: ProjectTask;
    worker: CliWorkerKind;
    mode: CliWorkerMode;
    binaryPath: string;
    groupDir: string;
    targetRelOutput: string;
    targetOutputAbsPath: string;
    existingSessionId?: string;
    isPausedResume: boolean;
    isRevisionContinuation: boolean;
    isNamedSessionContinuation: boolean;
    sessionBindingKey?: string;
    checkpoint?: string;
    onSessionCaptured?: (sessionId: string) => void;
    onProgress?: (checkpoint: string) => void;
  }): ActiveCliRun | null {
    const { worker, taskUid } = params;
    // Strict single-flight guards: NEVER run two processes on the same worker or same task
    if (this.isPaused(worker)) return null;
    if (this.activeByWorker.has(worker)) return null;
    if (this.activeByTask.has(taskUid)) return null;

    const isResume = Boolean(params.existingSessionId);
    let initialSessionId = params.existingSessionId;
    if (!isResume && worker === 'claude') {
      // Pre-generate UUIDv4 for Claude Code so sessionId is guaranteed known even if first turn hits quota
      initialSessionId = randomUUID();
    }

    const prompt = params.isPausedResume && isResume
      ? buildResumeContinuationPrompt(params.checkpoint)
      : buildTaskExecutionPrompt({
          project: params.project,
          task: params.task,
          groupDir: params.groupDir,
          targetOutputAbsPath: params.targetOutputAbsPath,
          isNamedSessionContinuation: params.isNamedSessionContinuation,
          isRevisionContinuation: params.isRevisionContinuation,
        });

    const imagePaths = worker === 'codex'
      ? params.task.references
          .filter(r => IMAGE_EXT_RE.test(r))
          .map(r => join(params.groupDir, r))
      : [];

    const run: ActiveCliRun = {
      taskUid,
      root: params.project.root,
      taskKey: params.task.key,
      taskLabel: `${params.task.id} · v${params.task.version}`,
      worker,
      mode: params.mode,
      binaryPath: params.binaryPath,
      cwd: params.project.root,
      groupDir: params.groupDir,
      targetRelOutput: params.targetRelOutput,
      originalPrompt: params.task.prompt,
      taskReferences: params.task.references,
      model: params.task.model,
      sessionBindingKey: params.sessionBindingKey,
      isResumeAttempt: isResume,
      usedFallback: false,
      workerSessionId: initialSessionId,
      checkpointSteps: params.checkpoint ? [params.checkpoint] : [],
      checkpointText: params.checkpoint ?? '',
      assistantText: '',
      assistantChunks: [],
      stderrTail: '',
      streamErrors: [],
      startedAt: this.nowFn(),
      finished: false,
    };

    if (initialSessionId && params.sessionBindingKey) {
      this.setNamedSession(params.sessionBindingKey, initialSessionId);
    }
    if (initialSessionId) {
      params.onSessionCaptured?.(initialSessionId);
    }

    this.activeByWorker.set(worker, run);
    this.activeByTask.set(taskUid, run);
    this.completedRuns.delete(taskUid);

    this.spawnAttempt(run, prompt, isResume, imagePaths, params.onSessionCaptured, params.onProgress);
    return run;
  }

  private spawnAttempt(
    run: ActiveCliRun,
    prompt: string,
    isResume: boolean,
    imagePaths: string[],
    onSessionCaptured?: (sessionId: string) => void,
    onProgress?: (checkpoint: string) => void,
  ): void {
    const args = buildCliArgs({
      worker: run.worker,
      mode: run.mode,
      prompt,
      projectRoot: run.cwd,
      sessionId: run.workerSessionId,
      isResume,
      model: run.model,
      imagePaths,
    });

    let child: CliChildHandle;
    try {
      child = this.spawnFn({
        worker: run.worker,
        binaryPath: run.binaryPath,
        args,
        cwd: run.cwd,
        env: {
          ...buildCliEnv(),
          // 硬防套娃锁：告诉子 CLI 进程及 muse.mjs 当前为后台执行 Worker，禁止嵌套派单
          MUSE_WORKBENCH_WORKER: '1',
          MUSE_WORKBENCH_WORKER_KIND: run.worker,
        },
      });
    } catch (err) {
      this.finalizeRun(run, {
        status: 'failed',
        worker: run.worker,
        workerSessionId: run.workerSessionId,
        checkpoint: run.checkpointText || undefined,
        error: `无法启动 ${CLI_WORKER_LABELS[run.worker]}：${err instanceof Error ? err.message : String(err)}`,
        failureClass: 'error',
      });
      return;
    }

    run.child = child;
    let stdoutBuf = '';
    const plainStdoutLines: string[] = [];

    const handleLine = (line: string) => {
      const evt = parseCliStreamLine(run.worker, line);
      if (!evt) {
        const trimmed = line.trim();
        if (trimmed && plainStdoutLines.length < 40) plainStdoutLines.push(trimmed);
        return;
      }
      if (evt.sessionId && evt.sessionId !== run.workerSessionId) {
        run.workerSessionId = evt.sessionId;
        if (run.sessionBindingKey) {
          this.setNamedSession(run.sessionBindingKey, evt.sessionId);
        }
        onSessionCaptured?.(evt.sessionId);
      }
      if (evt.progressStep) {
        run.checkpointText = appendCheckpoint(run.checkpointSteps, evt.progressStep);
        onProgress?.(run.checkpointText);
      }
      if (evt.assistantText) {
        if (evt.isDelta) {
          run.assistantChunks.push(evt.assistantText);
          const combined = run.assistantChunks.join('');
          run.assistantText = combined.slice(0, MAX_ASSISTANT_TEXT);
        } else {
          run.assistantChunks = [evt.assistantText];
          run.assistantText = evt.assistantText.slice(0, MAX_ASSISTANT_TEXT);
        }
      }
      if (evt.errorText) {
        run.streamErrors.push(evt.errorText);
      }
    };

    child.stdout?.on('data', (chunk: Buffer | string) => {
      stdoutBuf += String(chunk);
      let idx: number;
      while ((idx = stdoutBuf.indexOf('\n')) !== -1) {
        const line = stdoutBuf.slice(0, idx);
        stdoutBuf = stdoutBuf.slice(idx + 1);
        handleLine(line);
      }
    });

    child.stderr?.on('data', (chunk: Buffer | string) => {
      run.stderrTail = (run.stderrTail + String(chunk)).slice(-MAX_STDERR_TAIL);
    });

    let settled = false;
    const finishChild = (code: number | null, errObj?: Error) => {
      if (settled) return;
      settled = true;
      if (run.killTimer) {
        clearTimeout(run.killTimer);
        run.killTimer = undefined;
      }
      if (stdoutBuf.trim()) {
        handleLine(stdoutBuf);
        stdoutBuf = '';
      }
      if (run.cancelled) {
        this.activeByWorker.delete(run.worker);
        this.activeByTask.delete(run.taskUid);
        return;
      }

      const diagnosticText = [
        errObj?.message || '',
        ...run.streamErrors,
        run.stderrTail,
        !run.assistantText ? plainStdoutLines.join('\n') : '',
      ]
        .filter(Boolean)
        .join('\n')
        .trim();

      const hasError = Boolean(errObj) || code !== 0 || run.streamErrors.length > 0;
      if (!hasError) {
        const finalText = run.assistantText.trim() || plainStdoutLines.join('\n').trim();
        this.finalizeRun(run, {
          status: 'completed',
          worker: run.worker,
          workerSessionId: run.workerSessionId,
          checkpoint: run.checkpointText || undefined,
          assistantText: finalText,
          usedFallback: run.usedFallback,
        });
        return;
      }

      const failureClass = classifyCliFailure(diagnosticText || run.assistantText, code);

      // Cross-account native session resume rejected -> one-shot fallback to fresh session with structured continuation brief
      if (failureClass === 'session_rejected' && isResume && !run.usedFallback) {
        run.usedFallback = true;
        run.isResumeAttempt = false;
        run.workerSessionId = run.worker === 'claude' ? randomUUID() : undefined;
        run.stderrTail = '';
        run.streamErrors = [];
        run.assistantText = '';
        run.assistantChunks = [];
        const fallbackPrompt = buildFallbackBriefPrompt({
          originalPrompt: run.originalPrompt,
          checkpoint: run.checkpointText || undefined,
          projectRoot: run.cwd,
          targetOutputAbsPath: join(run.groupDir, run.targetRelOutput),
        });
        this.spawnAttempt(run, fallbackPrompt, false, imagePaths, onSessionCaptured, onProgress);
        return;
      }

      if (failureClass === 'quota' || failureClass === 'auth') {
        const resetAt = extractCliQuotaResetAt(diagnosticText || run.assistantText, this.nowFn());
        const reason =
          failureClass === 'auth'
            ? `${CLI_WORKER_LABELS[run.worker]} 登录凭证已失效或过期，请在 Cockpit Tools 切号或重新登录`
            : `${CLI_WORKER_LABELS[run.worker]} 额度不足或触发限流，已暂停保护队列`;
        void this.pauseWorker(run.worker, reason, {
          quotaResetAt: resetAt,
          taskKey: run.taskKey,
          root: run.root,
          binaryPath: run.binaryPath,
          notify: true,
        }).finally(() => {
          this.finalizeRun(run, {
            status: 'paused_quota',
            worker: run.worker,
            workerSessionId: run.workerSessionId,
            checkpoint: run.checkpointText || undefined,
            error: reason,
            failureClass,
            quotaResetAt: resetAt,
            usedFallback: run.usedFallback,
          });
        });
        return;
      }

      const conciseErr =
        (diagnosticText.split(/\r?\n/).map(s => s.trim()).filter(Boolean).slice(-3).join(' | ') ||
          `${CLI_WORKER_LABELS[run.worker]} 异常退出（code ${code ?? 'unknown'}）`).slice(0, 400);
      this.finalizeRun(run, {
        status: 'failed',
        worker: run.worker,
        workerSessionId: run.workerSessionId,
        checkpoint: run.checkpointText || undefined,
        error: conciseErr,
        failureClass,
        usedFallback: run.usedFallback,
      });
    };

    child.on('error', (err) => finishChild(null, err));
    child.on('close', (code) => finishChild(code));
  }

  private finalizeRun(run: ActiveCliRun, outcome: CliRunOutcome): void {
    run.finished = true;
    run.outcome = outcome;
    run.child = undefined;
    if (this.activeByWorker.get(run.worker) === run) {
      this.activeByWorker.delete(run.worker);
    }
    if (this.activeByTask.get(run.taskUid) === run) {
      this.activeByTask.delete(run.taskUid);
    }
    this.completedRuns.set(run.taskUid, run);
  }

  stop(root?: string): void {
    for (const run of [...this.activeByTask.values()]) {
      if (root && run.root !== root) continue;
      run.cancelled = true;
      try {
        run.child?.kill('SIGTERM');
        const childRef = run.child;
        run.killTimer = setTimeout(() => {
          try {
            childRef?.kill('SIGKILL');
          } catch {
            // already exited
          }
        }, 2000);
      } catch {
        // ignore
      }
      this.activeByWorker.delete(run.worker);
      this.activeByTask.delete(run.taskUid);
    }
    for (const [uid, run] of [...this.completedRuns]) {
      if (!root || run.root === root) this.completedRuns.delete(uid);
    }
  }
}
