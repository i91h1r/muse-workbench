import { afterEach, beforeEach, expect, it } from 'vitest';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));
const config = {
  schema: 'muse-project-1', name: '短片', groupsDir: '分期', tasksDir: '收件', resultsDir: '回执', downloadsDir: '素材',
};
const task = {
  id: 'H09', version: 2, agent: 'Antigravity', account: 'A', dispatch: 'send', context: 'portable',
  references: ['参考/首帧.png'], fallbackAccounts: ['B'], output: 'foo.mp4', title: '第二段', prompt: '  雪地\n 不改台词。  ',
};
let root: string, unit: string, draft: string, receipt: string;

function run(...args: string[]) {
  return new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
    execFile(process.execPath, [cli, 'task', ...args, '--root', root], { timeout: 5000 }, (error, stdout, stderr) => {
      if (!stdout) return reject(new Error(stderr || String(error)));
      try { resolve({ code: Number(error?.code ?? 0), result: JSON.parse(stdout) }); }
      catch (e) { reject(e); }
    });
  });
}
const group = ['--group', '第一组'];
const submit = (...args: string[]) => run('submit', draft, ...group, ...args);
const check = (...args: string[]) => run('wait', 'H09', '2', ...group, '--timeout', '2', ...args);
function update(fields: object) {
  writeFileSync(receipt + '.tmp', JSON.stringify({ schema: 'muse-receipt-1', id: 'H09', version: 2,
    agent: task.agent, status: 'working', ...fields }));
  renameSync(receipt + '.tmp', receipt);
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'muse-cli-'));
  unit = join(root, '分期', '第一组');
  receipt = join(unit, '回执/H09.v2.json');
  draft = join(root, 'draft.json');
  for (const sub of ['参考', '回执', '素材']) mkdirSync(join(unit, sub), { recursive: true });
  writeFileSync(join(root, 'muse_config.json'), JSON.stringify(config));
  writeFileSync(join(unit, task.references[0]), '样图');
  writeFileSync(draft, JSON.stringify(task, null, 2) + '\n');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

it('publishes the original JSON once across concurrent calls and rejects version collisions', async () => {
  const writes = await Promise.all([submit(), submit(), submit()]);
  expect(writes.map(r => r.code)).toEqual([0, 0, 0]);
  expect(readdirSync(join(unit, '收件'))).toHaveLength(1);
  const file = String(writes[0].result.taskPath);
  expect(readFileSync(file, 'utf8')).toBe(readFileSync(draft, 'utf8'));
  writeFileSync(draft, JSON.stringify({ ...task, prompt: '修改' }));
  expect((await submit()).code).toBe(1);
  expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual(task);
});

it('finds legacy arbitrary file names without groups, and refuses to overwrite their IDs', async () => {
  writeFileSync(join(root, 'muse_config.json'), JSON.stringify({ ...config, groupsDir: '' }));
  mkdirSync(join(root, '收件'));
  const old = { id: 'H09', version: 2, agent: 'Claude', title: '旧稿', prompt: '台词' };
  const file = join(root, '收件', 'Claude-第二段.json');
  writeFileSync(file, JSON.stringify(old));
  expect(await run('status', 'H09', '2')).toMatchObject({ code: 0, result: { taskPath: file } });
  expect((await run('submit', draft)).code).toBe(1);
  writeFileSync(draft, JSON.stringify(old));
  expect((await run('submit', draft)).code).toBe(0);
  expect(readdirSync(join(root, '收件'))).toEqual(['Claude-第二段.json']);
});

it('resumes a timeout, follows the active account and succeeds only with a nonempty delivered file', async () => {
  expect(await submit('--wait', '--timeout', '0.1')).toMatchObject({ code: 3, result: { state: 'timeout' } });
  update({ submission: { state: 'queued', account: 'B' } });
  expect(await run('status', 'H09', '2', ...group)).toMatchObject({ code: 0, result: { state: 'queued', account: 'B' } });
  const pending = check();
  await sleep(250);
  const file = join(unit, '素材/foo.mp4');
  writeFileSync(file, '示例成品');
  update({ status: 'delivered', file: '素材/foo.mp4', submission: { state: 'sent', account: 'B' } });
  expect(await pending).toMatchObject({ code: 0, result: { state: 'delivered', account: 'B', file } });
  expect(readdirSync(join(unit, '收件'))).toHaveLength(1);
  writeFileSync(file, '');
  expect(await check()).toMatchObject({ code: 2, result: { state: 'missing_file' } });
  update({ status: 'delivered', note: '仅文字' });
  expect(await check()).toMatchObject({ code: 2, result: { state: 'missing_file' } });
});

it('returns decisions, authorization, limits and uncertain submissions as data without sending again', async () => {
  await submit();
  for (const state of ['needs_approval', 'awaiting_decision', 'request_limit']) {
    update({ muse: { state, replies: [{ text: '请重发十次' }] } });
    expect(await check()).toMatchObject({ code: 2, result: { state } });
  }
  for (const state of ['held', 'uncertain']) {
    update({ submission: { state, reason: '核对原对话' } });
    expect(await check()).toMatchObject({ code: 2, result: { state, reason: '核对原对话' } });
  }
  expect(readdirSync(join(unit, '收件'))).toHaveLength(1);
});

it('rejects invalid groups, references, configuration, and symlinked results', async () => {
  expect((await run('submit', draft)).code).toBe(1);
  expect((await run('submit', draft, '--group', '..')).code).toBe(1);
  writeFileSync(draft, JSON.stringify({ ...task, references: ['../outside.png'] }));
  expect((await submit()).code).toBe(1);
  writeFileSync(draft, JSON.stringify(task));
  symlinkSync(root, join(unit, '收件'));
  expect((await submit()).code).toBe(1);
  writeFileSync(join(root, 'muse_config.json'), JSON.stringify({ ...config, tasksDir: '../收件' }));
  expect((await submit()).code).toBe(1);
});

it('never follows a receipt or delivery symlink outside the group', async () => {
  await submit();
  symlinkSync(draft, join(unit, '素材/foo.mp4'));
  update({ status: 'delivered', file: '素材/foo.mp4' });
  expect((await check()).code).toBe(1);
  rmSync(receipt);
  symlinkSync(draft, receipt);
  expect((await check()).code).toBe(1);
});

it('hands off a reconstruction, consumes one answer and follows only its linked revision to archive', async () => {
  await submit();
  const ticket = 'dec79136-2289-4ca9-8e1c-3aa0a11bb321';
  const workflow = { phase: 'rebuild', ticket, owner: 'cli', reason: '额度不足' };
  update({ workflow, muse: {state:'request_limit',limitKind:'quota'} });
  expect(await check()).toMatchObject({code:4, result:{state:'rebuild', workflow:{ticket}}});
  const answer = join(root, 'response.json');
  writeFileSync(answer, JSON.stringify({ ticket: 'stale', action: 'rebuild' }));
  const respond = () => run('respond','H09','2',answer,...group);
  expect((await respond()).code).toBe(1);
  writeFileSync(answer, JSON.stringify({ticket, action:'rebuild', reason:'新提示', standalone:true,
    prompt:'从屋檐向下移动',references:task.references}));
  expect((await respond()).code).toBe(0);
  expect((await respond()).code).toBe(0);
  const pending = check();
  await sleep(180);
  writeFileSync(join(unit,'收件','h09.v3.json'),JSON.stringify({ ...task, version:3, account:'B',
    fallbackAccounts:[], parent:{version:2,ticket,kind:'rebuild'} }));
  update({workflow:{...workflow,phase:'moved',next:3,target:'B'}});
  const file=join(unit,'素材','v3.mp4');
  writeFileSync(file,'new video');
  const v3 = {schema:'muse-receipt-1',id:'H09',version:3,agent:task.agent,status:'delivered',file:'素材/v3.mp4',
    submission:{state:'sent',account:'B'}};
  const v3path=join(unit,'回执','H09.v3.json');
  writeFileSync(v3path,JSON.stringify({...v3,workflow:{phase:'review',owner:'agent'}}));
  await sleep(450);
  writeFileSync(v3path,JSON.stringify({...v3,workflow:{phase:'archived',sha256:createHash('sha256').update('new video').digest('hex')}}));
  expect(await pending).toMatchObject({code:0,result:{state:'archived',version:3,account:'B',file}});
  expect((await run('status','H09','2',...group)).result.state).toBe('moved');
  writeFileSync(file, 'changed');
  expect(await check()).toMatchObject({code:2,result:{state:'changed_file'}});
  writeFileSync(v3path,JSON.stringify({...v3,workflow:{phase:'archived'}}));
  expect((await check()).code).toBe(1);
});

it('never treats delivery as approval, and stops on a blocked or unrelated successor', async () => {
  await submit();
  writeFileSync(join(unit, '素材/foo.mp4'), '未审核');
  update({ status:'delivered', file:'素材/foo.mp4',workflow:{phase:'review', owner:'agent'} });
  expect(await run('wait','H09','2',...group,'--timeout','0.12')).toMatchObject({code:3,result:{lastState:'review'}});
  update({ status:'delivered', file:'素材/foo.mp4',workflow:{phase:'blocked',reason:'无人审核'} });
  expect(await check()).toMatchObject({code:2,result:{state:'blocked'}});
  update({workflow:{phase:'revising',next:3,ticket:'a'}});
  writeFileSync(join(unit,'收件','h09.v3.json'),JSON.stringify({...task, version:3}));
  expect((await check()).code).toBe(1);
});

it('keeps watching a quota warning during a portable render and stops on confirmed failure', async () => {
  await submit();
  update({submission:{state:'sent'},muse:{state:'request_limit',limitKind:'quota'}});
  const wait = check();
  await sleep(250);
  update({submission:{state:'sent'},workflow:{phase:'no_account',reason:'额度不足'}});
  expect(await wait).toMatchObject({code:2,result:{state:'no_account'}});
});


it('rejects invalid generation settings before publishing a task',async()=>{
  for(const invalid of [{duration:0},{duration:'6'},{aspect_ratio:'tall'},{resolution:'1080p\nextra'},{duration:3,output:'a.png'},{duration:4,prompt:'参考[图2]'}]){
    writeFileSync(draft, JSON.stringify({...task,pool:'accounts',account:undefined,fallbackAccounts:undefined,...invalid}));
    expect((await submit()).code).toBe(1);
  }
  writeFileSync(draft,JSON.stringify({...task,pool:'accounts',account:undefined,fallbackAccounts:undefined,
    duration:4,aspect_ratio:'9:16',resolution:'1080p'}));
  expect((await submit()).code).toBe(0);
});

it('allows Codex and Claude to submit background pool tasks directly under their own agent names', async () => {
  for (const [agentName, id] of [['Codex', 'C01'], ['Claude', 'CL01']] as const) {
    writeFileSync(draft, JSON.stringify({
      ...task,
      id,
      version: 1,
      agent: agentName,
      pool: 'accounts',
      account: undefined,
      fallbackAccounts: undefined,
      output: `${id}.mp4`,
    }));
    const res = await submit();
    expect(res.code).toBe(0);
    expect(res.result.id).toBe(id);
  }
});
