import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const follow = fileURLToPath(new URL('../../scripts/muse-follow.mjs', import.meta.url));
const conversation = '7ea620f2-6660-42c4-a63e-125a1c747e78';
let home: string, root: string, stub: string, log: string, receipt: string;

function run(id = conversation, timeout = '3') {
  return new Promise<{ state: string; pid?: number }>((resolve, reject) => {
    execFile(process.execPath, [follow, 'H09', '2', '--root', root, '--group', '第一期',
      '--conversation', id, '--timeout', timeout], {
      cwd: root, env: { HOME: home, PATH: join(home, '.local/bin') }, timeout: 5000,
    }, (_error, stdout, stderr) => {
      if (!stdout) return reject(new Error(stderr));
      try { resolve(JSON.parse(stdout)); } catch (e) { reject(e); }
    });
  });
}

function reply(extra: object) {
  writeFileSync(receipt + '.tmp', JSON.stringify({ schema: 'muse-receipt-1', id: 'H09', version: 2,
    agent: 'Antigravity', status: 'working', ...extra }));
  renameSync(receipt + '.tmp', receipt);
}

beforeEach(() => {
  home = realpathSync(mkdtempSync(join(tmpdir(), 'muse-follow-')));
  root = join(home, 'private-project');
  const unit = join(root, 'episodes/第一期');
  stub = join(home, '.local/bin/agy');
  log = join(home, 'events');
  receipt = join(unit, 'results/H09.v2.json');
  mkdirSync(join(home, '.local/bin'), { recursive: true, mode: 0o700 });
  mkdirSync(join(unit, 'tasks'), { recursive: true });
  mkdirSync(join(unit, 'results'));
  mkdirSync(join(unit, 'downloads'));
  writeFileSync(join(root, 'muse_config.json'), JSON.stringify({ schema: 'muse-project-1', name: '测试',
    groupsDir: 'episodes', tasksDir: 'tasks', resultsDir: 'results', downloadsDir: 'downloads' }));
  writeFileSync(join(unit, 'tasks/one.json'), JSON.stringify({ id: 'H09', version: 2, agent: 'Antigravity',
    prompt: 'PRIVATE_PROMPT', title: 'PRIVATE_TITLE', conversation: 'different-id', command: '/not-a-command' }));
  writeFileSync(stub, '#!/bin/sh\nprintf "%s\\n" "$PWD" "$@" >> "$HOME/events"\n', { mode: 0o700 });
});
afterEach(() => rmSync(home, { recursive: true, force: true }));

it('starts one detached wait, and sends only a fixed read-only reminder to the explicit conversation', async () => {
  const jobs = await Promise.all([run(), run(), run()]);
  expect(jobs.filter(j => j.state === 'watching')).toHaveLength(1);
  expect(new Set(jobs.map(j => j.pid)).size).toBe(1);
  expect(existsSync(log)).toBe(false);
  reply({ muse: { state: 'needs_approval', replies: [{ text: 'PRIVATE_REPLY' }] }, note: 'PRIVATE_NOTE' });
  await vi.waitFor(() => expect(existsSync(log)).toBe(true), { timeout: 3000 });
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  expect(lines).toHaveLength(5);
  expect(lines[0]).not.toContain(root);
  expect(lines.slice(1, 4)).toEqual(['--conversation', conversation, '--print']);
  expect(lines[4]).toContain('只读');
  expect(lines[4]).not.toMatch(/PRIVATE_|different-id|private-project|--continue/);
  await vi.waitFor(async () => expect((await run()).state).toBe('notified'));
  expect(readFileSync(log, 'utf8').trim().split('\n')).toEqual(lines);
});

it('does not notify on timeout and can resume the same wait', async () => {
  expect((await run(conversation, '0.1')).state).toBe('watching');
  await sleep(600);
  expect(existsSync(log)).toBe(false);
  expect((await run()).state).toBe('watching');
  writeFileSync(join(root, 'episodes/第一期/downloads/demo.mp4'), '成品');
  reply({ status: 'delivered', file: 'downloads/demo.mp4' });
  await vi.waitFor(() => expect(existsSync(log)).toBe(true), { timeout: 3000 });
  await vi.waitFor(async () => expect((await run()).state).toBe('notified'));
  expect(readFileSync(log, 'utf8')).not.toContain('demo.mp4');
});

it('rejects unsafe conversation IDs and an executable redirected into the project', async () => {
  for (const id of ['', 'x y', 'a/b', '--continue']) expect((await run(id)).state).toBe('error');
  renameSync(stub, join(root, 'agy'));
  symlinkSync(join(root, 'agy'), stub);
  expect((await run()).state).toBe('error');
  expect(existsSync(log)).toBe(false);
});

it('never retries an ambiguous delivery to the original conversation', async () => {
  writeFileSync(stub, '#!/bin/sh\nprintf "attempt\\n" >> "$HOME/events"\nexit 1\n');
  reply({ submission: { state: 'held', reason: '请人工核对' } });
  expect((await run()).state).toBe('watching');
  await vi.waitFor(() => expect(existsSync(log)).toBe(true), { timeout: 3000 });
  await vi.waitFor(async () => expect((await run()).state).toBe('uncertain'));
  expect(readFileSync(log, 'utf8')).toBe('attempt\n');
});
