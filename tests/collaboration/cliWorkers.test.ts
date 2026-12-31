import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { CliWorkerBinaryStatus, CliWorkerKind, ProjectConfig } from '../../src/shared/collaboration';
import {
  buildCliArgs,
  classifyCliFailure,
  extractCliQuotaResetAt,
  parseCliStreamLine,
  type CliChildHandle,
  type CliSpawnRequest,
} from '../../src/main/collaboration/cliWorkers';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { describeTask } from '../../src/shared/taskProgress';

const cliScript = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));

class FakeChild extends EventEmitter implements CliChildHandle {
  stdout = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stderr = new EventEmitter() as unknown as NodeJS.ReadableStream;
  stdin = null;
  killed = false;

  emitStdout(line: string) {
    (this.stdout as unknown as EventEmitter).emit('data', Buffer.from(line + '\n'));
  }

  emitStderr(text: string) {
    (this.stderr as unknown as EventEmitter).emit('data', Buffer.from(text));
  }

  finish(code = 0) {
    this.emit('close', code, null);
  }

  kill() {
    this.killed = true;
    return true;
  }
}

const allInstalledBinaries: Record<CliWorkerKind, CliWorkerBinaryStatus> = {
  codex: { worker: 'codex', command: 'codex', installed: true, path: '/fake/bin/codex', version: '0.180.0' },
  claude: { worker: 'claude', command: 'claude', installed: true, path: '/fake/bin/claude', version: '2.1.354' },
  gemini: { worker: 'gemini', command: 'gemini', installed: true, path: '/fake/bin/gemini', version: '0.22.0' },
  antigravity: { worker: 'antigravity', command: 'agy', installed: true, path: '/fake/bin/agy', version: '1.6.5' },
};

const baseConfig: ProjectConfig = {
  name: '多Agent测试项目',
  groupsDir: '',
  tasksDir: 'tasks',
  resultsDir: 'results',
  downloadsDir: 'downloads',
};

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  return db;
}

const flush = () => new Promise<void>(r => setTimeout(r, 25));

describe('CLI worker unit builders & parsers', () => {
  it('builds verified new and resume argv for all 4 CLIs', () => {
    const codexNew = buildCliArgs({
      worker: 'codex', mode: 'edit', prompt: 'fix bug', projectRoot: '/proj', isResume: false, model: 'gpt-5.4', imagePaths: ['/proj/a.png'],
    });
    expect(codexNew).toEqual(['exec', '--json', '--skip-git-repo-check', '-C', '/proj', '--sandbox', 'workspace-write', '-m', 'gpt-5.4', '-i', '/proj/a.png', 'fix bug']);

    const codexResume = buildCliArgs({
      worker: 'codex', mode: 'readonly', prompt: 'continue', projectRoot: '/proj', sessionId: 'thr-123', isResume: true,
    });
    expect(codexResume).toEqual(['exec', '--sandbox', 'read-only', '--skip-git-repo-check', 'resume', '--json', 'thr-123', 'continue']);
    expect(codexResume).not.toContain('-C');

    const claudeNew = buildCliArgs({
      worker: 'claude', mode: 'edit', prompt: 'write test', projectRoot: '/proj', sessionId: 'uuid-1', isResume: false,
    });
    expect(claudeNew).toEqual(['--session-id', 'uuid-1', '-p', '--output-format', 'stream-json', '--verbose', '--permission-mode', 'acceptEdits', 'write test']);

    const claudeResume = buildCliArgs({
      worker: 'claude', mode: 'readonly', prompt: 'resume', projectRoot: '/proj', sessionId: 'uuid-1', isResume: true,
    });
    expect(claudeResume).toContain('--resume');
    expect(claudeResume).toContain('--allow-account-switch');
    expect(claudeResume).toContain('plan');

    const geminiResume = buildCliArgs({
      worker: 'gemini', mode: 'edit', prompt: 'continue', projectRoot: '/proj', sessionId: 'gem-9', isResume: true, model: 'gemini-2.5-pro',
    });
    expect(geminiResume).toEqual(['--resume', 'gem-9', '--output-format', 'stream-json', '--approval-mode', 'auto_edit', '--model', 'gemini-2.5-pro', '-p', 'continue']);

    const agyNew = buildCliArgs({
      worker: 'antigravity', mode: 'readonly', prompt: 'audit', projectRoot: '/proj', isResume: false,
    });
    expect(agyNew).toEqual(['--print', '--output-format', 'stream-json', '--print-timeout', '0', '--mode', 'plan', '--sandbox', 'audit']);

    const agyResume = buildCliArgs({
      worker: 'antigravity', mode: 'edit', prompt: 'go on', projectRoot: '/proj', sessionId: 'conv-42', isResume: true,
    });
    expect(agyResume).toEqual(['--conversation', 'conv-42', '--print', '--output-format', 'stream-json', '--print-timeout', '0', '--mode', 'accept-edits', 'go on']);
  });

  it('parses stream-json lines across Codex, Claude, Gemini, and Antigravity', () => {
    expect(parseCliStreamLine('codex', '{"type":"thread.started","thread_id":"019a-codex"}')).toEqual({ sessionId: '019a-codex' });
    expect(parseCliStreamLine('codex', '{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/app.ts"}]}}')).toEqual({
      progressStep: '修改文件: app.ts',
    });
    expect(parseCliStreamLine('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"Done!"}}')).toEqual({
      assistantText: 'Done!',
    });

    expect(parseCliStreamLine('claude', '{"type":"system","subtype":"init","session_id":"c-uuid-1"}')).toEqual({ sessionId: 'c-uuid-1' });
    expect(parseCliStreamLine('claude', '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Edit","input":{"file_path":"/p/foo.ts"}}]}}')).toEqual({
      progressStep: 'Edit: foo.ts',
    });
    expect(parseCliStreamLine('claude', '{"type":"result","result":"Final Claude output","is_error":false}')).toEqual({
      assistantText: 'Final Claude output',
    });

    expect(parseCliStreamLine('gemini', '{"type":"init","session_id":"g-sess-1"}')).toEqual({ sessionId: 'g-sess-1' });
    expect(parseCliStreamLine('gemini', '{"type":"message","role":"assistant","content":"chunk ","delta":true}')).toEqual({
      assistantText: 'chunk ',
      isDelta: true,
    });
    expect(parseCliStreamLine('antigravity', '{"type":"init","conversation_id":"agy-conv-7"}')).toEqual({ sessionId: 'agy-conv-7' });
  });

  it('classifies quota, auth, and session rejection errors and parses reset timestamps', () => {
    expect(classifyCliFailure('HTTP 429: You hit your 5-hour usage limit', 1)).toBe('quota');
    expect(classifyCliFailure('RESOURCE_EXHAUSTED: quota exceeded', 1)).toBe('quota');
    expect(classifyCliFailure('401 Unauthorized: token expired, please login', 1)).toBe('auth');
    expect(classifyCliFailure('Error: No conversation found with session id abc-123', 1)).toBe('session_rejected');
    expect(classifyCliFailure('SyntaxError: unexpected token', 1)).toBe('error');

    const baseNow = Date.parse('2026-12-31T10:00:00Z');
    expect(extractCliQuotaResetAt('Rate limit reached. Resets at 2026-12-31T15:30:00Z', baseNow)).toBe(Date.parse('2026-12-31T15:30:00Z'));
    expect(extractCliQuotaResetAt('Usage limit reached. Try again in 2 hours 30 minutes.', baseNow)).toBe(baseNow + 2.5 * 3_600_000);
    const clockTs = extractCliQuotaResetAt('Limit hit, resets at 5:30 PM', baseNow);
    expect(clockTs).toBeGreaterThan(baseNow);
  });
});

describe('ProjectDesk multi-CLI orchestration & exact recovery', () => {
  let root: string;
  let db: DatabaseSync;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'muse-cli-desk-'));
    db = makeDb();
  });

  afterEach(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  function writeTask(name: string, payload: Record<string, unknown>) {
    writeFileSync(join(root, 'tasks', name), JSON.stringify(payload, null, 2) + '\n');
  }

  function readReceipt(id: string, version: number) {
    return JSON.parse(readFileSync(join(root, 'results', `${id}.v${version}.json`), 'utf8'));
  }

  it('freezes only the exhausted CLI channel, isolates other CLIs, auto-resumes on account switch with settle debounce & anti-loop', async () => {
    let clock = Date.parse('2026-12-31T12:00:00Z');
    let codexFp = 'fp-account-1';
    const pausedEvents: Array<{ worker: CliWorkerKind; reason: string }> = [];
    const spawned: Array<{ req: CliSpawnRequest; child: FakeChild }> = [];

    const desk = new ProjectDesk(db, undefined, undefined, {
      now: () => clock,
      detectBinaries: async () => allInstalledBinaries,
      captureAuthFingerprint: async (w) => (w === 'codex' ? codexFp : `fp-${w}`),
      onWorkerPaused: (worker, reason) => pausedEvents.push({ worker, reason }),
      spawnProcess: (req) => {
        const child = new FakeChild();
        spawned.push({ req, child });
        return child;
      },
    });

    await desk.connect(root, baseConfig);
    await desk.setCliWorkers(root, {
      codex: { enabled: true, mode: 'edit', autoResumeOnSwitch: true },
      claude: { enabled: true, mode: 'readonly', autoResumeOnSwitch: true },
    });

    // Submit 2 Codex tasks + 1 Claude task simultaneously
    writeTask('t01.v1.json', {
      id: 'T01', version: 1, agent: 'Antigravity', title: '写字幕解析脚本',
      prompt: '实现字幕解析并输出报告', pool: 'cli', worker: 'codex', context: 'portable', dispatch: 'send', output: 't01.md',
    });
    writeTask('t02.v1.json', {
      id: 'T02', version: 1, agent: 'Antigravity', title: '补全单测',
      prompt: '为字幕解析补全单测', pool: 'cli', worker: 'codex', context: 'portable', dispatch: 'send', output: 't02.md',
    });
    writeTask('c01.v1.json', {
      id: 'C01', version: 1, agent: 'Antigravity', title: 'Claude 审稿',
      prompt: '通读分镜稿给出修改建议', pool: 'cli', worker: 'claude', context: 'portable', dispatch: 'send', output: 'c01.md',
    });

    // First runCli tick spawns T01 on codex and C01 on claude; T02 waits behind T01 (single-flight!)
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);
    const codexRun1 = spawned.find(s => s.req.worker === 'codex')!;
    const claudeRun1 = spawned.find(s => s.req.worker === 'claude')!;
    expect(codexRun1.req.args).toContain('exec');
    expect(codexRun1.req.args).not.toContain('resume');
    expect(codexRun1.req.env.MUSE_WORKBENCH_WORKER).toBe('1');
    expect(codexRun1.req.env.MUSE_WORKBENCH_WORKER_KIND).toBe('codex');
    expect(claudeRun1.req.env.MUSE_WORKBENCH_WORKER).toBe('1');
    expect(claudeRun1.req.env.MUSE_WORKBENCH_WORKER_KIND).toBe('claude');

    // Codex emits thread_id and 1 checkpoint step, then hits quota 429!
    codexRun1.child.emitStdout('{"type":"thread.started","thread_id":"codex-thread-aaa"}');
    codexRun1.child.emitStdout('{"type":"item.completed","item":{"type":"file_change","changes":[{"path":"src/sub.ts"}]}}');
    codexRun1.child.emitStderr('Error 429: You hit your 5-hour usage limit');
    codexRun1.child.finish(1);

    // Meanwhile Claude finishes normally (isolated!)
    claudeRun1.child.emitStdout('{"type":"result","result":"Claude 审稿通过，无硬伤。","is_error":false}');
    claudeRun1.child.finish(0);
    await flush();

    const stateAfterPause = await desk.scan(undefined, undefined, undefined, true);
    expect(pausedEvents).toHaveLength(1);
    expect(pausedEvents[0].worker).toBe('codex');
    expect(stateAfterPause.cliRuntime?.codex.state).toBe('paused_quota');
    expect(stateAfterPause.cliRuntime?.claude.state).toBe('idle');

    // C01 already delivered & waiting for review!
    const c01Receipt = readReceipt('C01', 1);
    expect(c01Receipt.status).toBe('delivered');
    expect(c01Receipt.workflow.phase).toBe('review');
    expect(readFileSync(join(root, 'downloads/c01.md'), 'utf8')).toContain('Claude 审稿通过');

    // T01 is paused_quota with exact session ID & checkpoint; T02 NEVER spawned!
    const t01Paused = readReceipt('T01', 1);
    expect(t01Paused.submission.state).toBe('paused_quota');
    expect(t01Paused.submission.workerSessionId).toBe('codex-thread-aaa');
    expect(t01Paused.submission.checkpoint).toContain('sub.ts');
    const t01TaskView = stateAfterPause.projects[0].tasks.find(t => t.id === 'T01')!;
    expect(describeTask(t01TaskView)).toEqual({ phase: 'attention', label: '额度暂停 · 待切号' });
    expect(spawned).toHaveLength(2); // T02 was NOT spawned while codex is frozen

    // Advance 9s with SAME fingerprint -> must remain paused
    clock += 9_000;
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);

    // User switches Codex account in Cockpit Tools -> fingerprint changes to fp-account-2
    codexFp = 'fp-account-2';
    clock += 9_000;
    // First poll detects change and starts 2.5s settle debounce (does NOT resume prematurely)
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);

    // After settle delay (3s) -> confirms stable fp-account-2 -> auto-resumes T01 in exact thread_id!
    clock += 3_000;
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(3);
    const codexResume = spawned[2];
    expect(codexResume.req.worker).toBe('codex');
    expect(codexResume.req.args).toContain('resume');
    expect(codexResume.req.args).toContain('codex-thread-aaa');
    expect(codexResume.req.args.at(-1)).toContain('续跑指令');
    expect(codexResume.req.args.at(-1)).toContain('sub.ts');

    // Simulate anti-loop: what if account-2 ALSO immediately hits quota?
    codexResume.child.emitStderr('HTTP 429 usage limit exceeded on account 2');
    codexResume.child.finish(1);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);
    expect(readReceipt('T01', 1).submission.state).toBe('paused_quota');

    // Advancing 15s with STILL fp-account-2 must NOT auto-resume loop!
    clock += 10_000;
    await desk.scan(undefined, undefined, undefined, true);
    clock += 5_000;
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(3);

    // Switch to account-3 -> settles -> auto-resumes T01 and completes!
    codexFp = 'fp-account-3';
    clock += 9_000;
    await desk.scan(undefined, undefined, undefined, true);
    clock += 3_000;
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(4);
    expect(spawned[3].req.args).toContain('codex-thread-aaa');
    spawned[3].child.emitStdout('{"type":"item.completed","item":{"type":"agent_message","text":"字幕解析已完成交付"}}');
    spawned[3].child.finish(0);
    await flush();

    // Tick collects T01 completion AND unblocks T02 in a brand-new isolated session!
    await desk.scan(undefined, undefined, undefined, true);
    expect(readReceipt('T01', 1).status).toBe('delivered');
    expect(readReceipt('T01', 1).submission.resumeCount).toBe(2);
    expect(readFileSync(join(root, 'downloads/t01.md'), 'utf8')).toContain('字幕解析已完成交付');

    // Next tick launches T02 (since T01 just finished on previous loop pass or same pass)
    if (spawned.length < 5) await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(5);
    expect(spawned[4].req.worker).toBe('codex');
    expect(spawned[4].req.args).not.toContain('resume');
    expect(spawned[4].req.args).not.toContain('codex-thread-aaa');
    desk.dispose();
  });

  it('auto-resumes when exact quotaResetAt arrives and supports cross-account session_rejected fallback brief', async () => {
    let clock = Date.parse('2026-12-31T10:00:00Z');
    const spawned: Array<{ req: CliSpawnRequest; child: FakeChild }> = [];

    const desk = new ProjectDesk(db, undefined, undefined, {
      now: () => clock,
      detectBinaries: async () => allInstalledBinaries,
      captureAuthFingerprint: async () => 'fp-static',
      spawnProcess: (req) => {
        const child = new FakeChild();
        spawned.push({ req, child });
        return child;
      },
    });

    await desk.connect(root, baseConfig);
    await desk.setCliWorkers(root, {
      antigravity: { enabled: true, mode: 'edit', autoResumeOnSwitch: false },
    });

    writeTask('a01.v1.json', {
      id: 'A01', version: 1, agent: 'Antigravity', title: '跨账号续跑降级测试',
      prompt: '整理三幕大纲并保存', pool: 'cli', worker: 'antigravity', context: 'portable', dispatch: 'send', output: 'a01.md',
    });

    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(1);
    spawned[0].child.emitStdout('{"type":"init","conversation_id":"agy-conv-old"}');
    spawned[0].child.emitStdout('{"type":"tool_use","tool_name":"write_file"}');
    spawned[0].child.emitStderr('Quota exceeded. Resets at 2026-12-31T11:00:00Z');
    spawned[0].child.finish(1);
    await flush();

    await desk.scan(undefined, undefined, undefined, true);
    const paused = readReceipt('A01', 1);
    expect(paused.submission.state).toBe('paused_quota');
    expect(paused.submission.workerSessionId).toBe('agy-conv-old');
    expect(paused.submission.quotaResetAt).toBe(Date.parse('2026-12-31T11:00:00Z'));

    // Before reset time -> does NOT resume
    clock = Date.parse('2026-12-31T10:59:50Z');
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(1);

    // Past reset time + 5s grace -> auto-resumes with --conversation agy-conv-old
    clock = Date.parse('2026-12-31T11:00:06Z');
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);
    expect(spawned[1].req.args).toContain('--conversation');
    expect(spawned[1].req.args).toContain('agy-conv-old');

    // Cross-account backend rejects old conversation -> automatically spawns ONE fresh fallback session with brief!
    spawned[1].child.emitStderr('Error: Conversation not found or belongs to another account');
    spawned[1].child.finish(1);
    await flush();

    expect(spawned).toHaveLength(3);
    expect(spawned[2].req.args).not.toContain('--conversation');
    expect(spawned[2].req.args.at(-1)).toContain('跨账号切号接续任务');
    expect(spawned[2].req.args.at(-1)).toContain('整理三幕大纲并保存');
    expect(spawned[2].req.args.at(-1)).toContain('write_file');

    spawned[2].child.emitStdout('{"type":"init","conversation_id":"agy-conv-new"}');
    spawned[2].child.emitStdout('{"type":"result","result":"三幕大纲已完成"}');
    spawned[2].child.finish(0);
    await flush();

    await desk.scan(undefined, undefined, undefined, true);
    const done = readReceipt('A01', 1);
    expect(done.status).toBe('delivered');
    expect(done.submission.workerSessionId).toBe('agy-conv-new');
    expect(readFileSync(join(root, 'downloads/a01.md'), 'utf8')).toContain('三幕大纲已完成');
    desk.dispose();
  });

  it('implements 3-tier session policy: revision inheritance, named session sharing, and session:new isolation', async () => {
    const spawned: Array<{ req: CliSpawnRequest; child: FakeChild }> = [];
    const desk = new ProjectDesk(db, undefined, undefined, {
      detectBinaries: async () => allInstalledBinaries,
      captureAuthFingerprint: async () => 'fp-1',
      spawnProcess: (req) => {
        const child = new FakeChild();
        spawned.push({ req, child });
        return child;
      },
    });

    await desk.connect(root, baseConfig);
    await desk.setCliWorkers(root, {
      claude: { enabled: true, mode: 'edit', autoResumeOnSwitch: true },
    });

    // 1. Named session group "ep03-script": S01 starts it, S02 reuses exact same sessionId!
    writeTask('s01.v1.json', {
      id: 'S01', version: 1, agent: 'Antigravity', title: '第一幕剧本',
      prompt: '写第一幕', pool: 'cli', worker: 'claude', session: 'ep03-script', context: 'portable', dispatch: 'send', maxRevisions: 1,
    });
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(1);
    const sidFlagIdx = spawned[0].req.args.indexOf('--session-id');
    expect(sidFlagIdx).toBeGreaterThanOrEqual(0);
    const s01SessionId = spawned[0].req.args[sidFlagIdx + 1];
    spawned[0].child.emitStdout(`{"type":"result","session_id":"${s01SessionId}","result":"第一幕初稿完成"}`);
    spawned[0].child.finish(0);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);
    const s01Receipt = readReceipt('S01', 1);
    expect(s01Receipt.workflow.phase).toBe('review');

    // Revise S01 v1 -> v2: must automatically inherit s01SessionId via --resume --allow-account-switch!
    writeFileSync(
      join(root, 'results', `S01.v1.${s01Receipt.workflow.ticket}.answer.json`),
      JSON.stringify({
        ticket: s01Receipt.workflow.ticket,
        action: 'revise',
        reason: '压缩开场对白',
        sha256: s01Receipt.workflow.sha256,
        standalone: true,
        prompt: '把第一幕开场对白压缩到 40 字以内，保持悬念。',
        references: [],
      }),
    );
    await desk.scan(undefined, undefined, undefined, true);
    // Scan created S01.v2.json; next tick picks up & launches v2
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);
    expect(spawned[1].req.args).toContain('--resume');
    expect(spawned[1].req.args).toContain(s01SessionId);
    expect(spawned[1].req.args).toContain('--allow-account-switch');
    spawned[1].child.emitStdout(`{"type":"result","session_id":"${s01SessionId}","result":"第一幕精简版完成"}`);
    spawned[1].child.finish(0);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);

    // S02 shares named session "ep03-script" -> resumes exact same s01SessionId!
    writeTask('s02.v1.json', {
      id: 'S02', version: 1, agent: 'Antigravity', title: '第二幕剧本',
      prompt: '接着第一幕写第二幕', pool: 'cli', worker: 'claude', session: 'ep03-script', context: 'portable', dispatch: 'send',
    });
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(3);
    expect(spawned[2].req.args).toContain('--resume');
    expect(spawned[2].req.args).toContain(s01SessionId);
    spawned[2].child.emitStdout(`{"type":"result","session_id":"${s01SessionId}","result":"第二幕完成"}`);
    spawned[2].child.finish(0);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);

    // S03 uses explicit session: "new" -> gets a brand-new UUID!
    writeTask('s03.v1.json', {
      id: 'S03', version: 1, agent: 'Antigravity', title: '独立任务',
      prompt: '独立检查字数', pool: 'cli', worker: 'claude', session: 'new', context: 'portable', dispatch: 'send',
    });
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(4);
    expect(spawned[3].req.args).toContain('--session-id');
    expect(spawned[3].req.args).not.toContain(s01SessionId);
    desk.dispose();
  });

  it('survives workbench restart during paused_quota and keeps muse.mjs --wait alive end-to-end without duplicate wait', async () => {
    const spawned: Array<{ req: CliSpawnRequest; child: FakeChild }> = [];
    const makeDesk = () =>
      new ProjectDesk(db, undefined, undefined, {
        detectBinaries: async () => allInstalledBinaries,
        captureAuthFingerprint: async () => 'fp-unchanged',
        spawnProcess: (req) => {
          const child = new FakeChild();
          spawned.push({ req, child });
          return child;
        },
      });

    let desk = makeDesk();
    await desk.connect(root, baseConfig);
    await desk.setCliWorkers(root, {
      codex: { enabled: true, mode: 'edit', autoResumeOnSwitch: false },
    });

    const draftPath = join(root, 'draft-cli.json');
    writeFileSync(
      draftPath,
      JSON.stringify({
        id: 'E2E01',
        version: 1,
        agent: 'Antigravity',
        title: '端到端零重复等待实测',
        prompt: '生成最终交付文档',
        pool: 'cli',
        worker: 'codex',
        context: 'portable',
        dispatch: 'send',
        output: 'final.md',
      }),
    );

    // Launch real `node scripts/muse.mjs task submit --wait` in background!
    let stderrOut = '';
    const waitPromise = new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
      const proc = execFile(process.execPath, [cliScript, 'task', 'submit', draftPath, '--root', root, '--wait', '--timeout', '15'], (error, stdout, stderr) => {
        stderrOut = stderr;
        if (!stdout) return reject(new Error(stderr || String(error)));
        try {
          resolve({ code: Number(error?.code ?? 0), result: JSON.parse(stdout) });
        } catch (e) {
          reject(e);
        }
      });
      proc.stderr?.on('data', d => { stderrOut += String(d); });
    });

    // Wait briefly for draft to be published into tasks/
    await new Promise(r => setTimeout(r, 250));
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(1);

    // Hit quota pause with session ID
    spawned[0].child.emitStdout('{"type":"thread.started","thread_id":"codex-restart-sid"}');
    spawned[0].child.emitStderr('HTTP 429 quota exceeded');
    spawned[0].child.finish(1);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);
    expect(readReceipt('E2E01', 1).submission.state).toBe('paused_quota');

    // Simulate workbench restart while muse.mjs --wait is STILL ALIVE waiting in-place!
    desk.dispose();
    await new Promise(r => setTimeout(r, 600));
    desk = makeDesk();
    const restoredState = await desk.scan(undefined, undefined, undefined, true);
    expect(restoredState.cliRuntime?.codex.state).toBe('paused_quota');
    expect(spawned).toHaveLength(1); // Did NOT re-run prematurely after restart

    // Now invoke real `node scripts/muse.mjs worker resume codex --root <root>`!
    const resumeOut = await new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
      execFile(process.execPath, [cliScript, 'worker', 'resume', 'codex', '--root', root], (error, stdout, stderr) => {
        if (!stdout) return reject(new Error(stderr || String(error)));
        resolve({ code: Number(error?.code ?? 0), result: JSON.parse(stdout) });
      });
    });
    expect(resumeOut).toMatchObject({ code: 0, result: { state: 'resume_requested', worker: 'codex' } });

    // Desk picks up resume signal and continues EXACT saved thread_id!
    await desk.scan(undefined, undefined, undefined, true);
    expect(spawned).toHaveLength(2);
    expect(spawned[1].req.args).toContain('resume');
    expect(spawned[1].req.args).toContain('codex-restart-sid');

    // Write final deliverable directly on disk (tests CLI direct file output path!)
    mkdirSync(join(root, 'downloads'), { recursive: true });
    writeFileSync(join(root, 'downloads/final.md'), '# 最终交付\n由 Codex 原会话续跑完成\n');
    spawned[1].child.emitStdout('{"type":"item.completed","item":{"type":"agent_message","text":"已写入 downloads/final.md"}}');
    spawned[1].child.finish(0);
    await flush();
    await desk.scan(undefined, undefined, undefined, true);

    // The EXACT SAME `muse.mjs task submit --wait` process now returns exit code 4 for Master Agent review!
    const waitRes = await waitPromise;
    expect(waitRes.code).toBe(4);
    expect(waitRes.result).toMatchObject({
      state: 'review',
      needsAnswer: true,
      worker: 'codex',
      workerSessionId: 'codex-restart-sid',
      resumeCount: 1,
    });
    expect(stderrOut).toContain('额度不足已暂停');

    // Master Agent approves via `task respond --wait` -> archived exit 0!
    const workflow = waitRes.result.workflow as { ticket: string; sha256: string };
    const answerPath = join(root, 'accept.json');
    writeFileSync(
      answerPath,
      JSON.stringify({ ticket: workflow.ticket, action: 'accept', reason: '验收合格', sha256: workflow.sha256 }),
    );
    const respondPromise = new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
      execFile(process.execPath, [cliScript, 'task', 'respond', 'E2E01', '1', answerPath, '--root', root, '--wait', '--timeout', '10'], (error, stdout, stderr) => {
        if (!stdout) return reject(new Error(stderr || String(error)));
        resolve({ code: Number(error?.code ?? 0), result: JSON.parse(stdout) });
      });
    });
    await new Promise(r => setTimeout(r, 200));
    await desk.scan(undefined, undefined, undefined, true);
    const archivedRes = await respondPromise;
    expect(archivedRes.code).toBe(0);
    expect(archivedRes.result.state).toBe('archived');
    desk.dispose();
  });

  it('publishes live project capabilities file on toggle and exposes real-time state via muse.mjs info', async () => {
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => (id === 'acc-1' ? 'Muse-01' : undefined),
      open: async () => { throw new Error('unused'); },
    }, {
      detectBinaries: async () => allInstalledBinaries,
      captureAuthFingerprint: async () => 'fp-1',
    });

    const queryInfo = () =>
      new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, [cliScript, 'info', '--root', root], (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout) });
        });
      });

    await desk.connect(root, baseConfig);
    const initial = await queryInfo();
    expect(initial.code).toBe(0);
    expect(initial.result).toMatchObject({ state: 'ok', capabilitiesSynced: true, pools: [], paused: false });

    // Enable Codex CLI & Muse accounts pool AFTER connect -> muse.mjs info immediately reflects both!
    await desk.setCliWorkers(root, {
      codex: { enabled: true, mode: 'edit', autoResumeOnSwitch: true },
    });
    await desk.setPool(root, { members: ['acc-1'], parallel: 2 });

    const updated = await queryInfo();
    expect(updated.code).toBe(0);
    expect(updated.result).toMatchObject({
      state: 'ok',
      pools: ['accounts', 'cli'],
      museAccountsCount: 1,
      museParallel: 2,
      cliWorkers: {
        codex: { enabled: true, mode: 'edit', autoResumeOnSwitch: true },
      },
    });
    desk.dispose();
  });
});
