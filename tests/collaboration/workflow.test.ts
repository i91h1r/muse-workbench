import { afterEach, beforeEach, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, readdir, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppDatabase } from '../../src/main/storage/database';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import type { AgentRequest } from '../../src/main/collaboration/agents';
import { describeTask, summarizeTasks } from '../../src/shared/taskProgress';
import type { DialogueProbe, ProjectTask } from '../../src/shared/collaboration';

const config = { name: '短片', groupsDir: '', tasksDir: 'tasks', resultsDir: 'results', downloadsDir: 'downloads' };
const target = { accountId: '1', accountName: 'A', tabId: 'a', url: 'https://muse.ai/', label: 'a' };
const backup = { ...target, accountId: '2', accountName: 'B', tabId: 'b' };
const settings = { Antigravity: 'test-conversation', Codex: '39ebcd2f-5925-4159-a36b-11c4f7314d81', Claude: '35982413-aa95-4d9f-9be6-554449e31619' };
const preview = { text: '准备好', options: [], expires: [], media: [], streaming: false };
const quota = { ...preview, text: '额度不足，本次生成未启动。' };
const success = { ...preview, text: '完成', media: [{ kind: 'video' as const, label: 'one.mp4' }] };
const job = { id: 'S1', version: 2, title: '出洞', account: 'A', agent: 'Antigravity', dispatch: 'send',
  context: 'portable', prompt: '从首帧向上推镜', references: ['frame.png'], output: 'gallery/S1.mp4',
  maxRevisions: 1, fallbackAccounts: ['B'] };
let root: string;
let db: ReturnType<typeof openAppDatabase>;
let desk: ProjectDesk;
let sample: DialogueProbe;
let bytes: Buffer;
const events: AgentRequest[] = [];
const calls: string[] = [];
const receipt = async (v = 2) => JSON.parse(await readFile(join(root, 'results/S1.v' + v + '.json'), 'utf8'));
const post = async (item = job) => writeFile(join(root, 'tasks', item.id + '.json'), JSON.stringify(item));
async function tick(count = 1) {
  let tasks: ProjectTask[] = [];
  while (count--) {
    const state = await desk.scan(async (target, prompt) => prompt || calls.some(c => c.startsWith(target.accountName + ':')) ? sample : preview, async (tab, text) => {
      calls.push(tab.accountName + ':' + text);
      return 'sent';
    }, async () => bytes);
    expect(state.projects[0].errors).toEqual([]);
    tasks = state.projects[0].tasks;
  }
  return tasks;
}
async function start(agent?: (message: AgentRequest) => unknown) {
  desk = new ProjectDesk(db, async req => {
    events.push(req);
    return agent?.(req);
  });
  await desk.connect(root, config);
  if (agent) desk.setAgents(root, settings);
  await desk.route(root, target, preview, true);
  await desk.route(root, backup, preview, true);
  await writeFile(join(root, 'frame.png'), 'frame');
  await post();
}
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'workbench-flow-'));
  db = openAppDatabase(':memory:');
  calls.length = 0;
  events.length = 0;
  sample = preview;
  bytes = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
});
afterEach(() => db.close());

it('reconstructs, reviews, revises, archives and releases a dependent shot in the background', async () => {
  await start(({ event, task }) => {
    const { ticket, sha256 } = task.workflow!;
    const common = { ticket, sha256, standalone: true, references: ['frame.png'] };
    if (event === 'rebuild') return { ...common, action: 'rebuild', reason: '已核对分镜', prompt: '首帧固定，从井底抬升至庭院。' };
    if (event === 'review') return task.version === 3
      ? { ...common, action: 'revise', reason: '出洞时方向反了', prompt: '首帧固定，正向缓慢升至庭院，禁止倒放。' }
      : { ...common, action: 'accept', reason: '已检查头尾和方向，符合要求。' };
  });
  await post({ ...job, id: 'S2', after: 'S1', account: 'B', fallbackAccounts: [], prompt: '穿过庭院。', output: 'S2.mp4' } as typeof job);
  await tick();
  sample = quota;
  await tick(2);
  expect(calls).toEqual(['A:' + job.prompt]);
  expect((await receipt()).workflow.phase).toBe('rebuild');
  sample = preview;
  await tick(4);
  expect(calls).toEqual(['A:' + job.prompt, 'B:首帧固定，从井底抬升至庭院。']);
  sample = success;
  await tick(3);
  sample = success;
  await tick(3);
  expect(calls[2]).toBe('B:首帧固定，正向缓慢升至庭院，禁止倒放。');
  expect(calls).toHaveLength(3);
  expect((await receipt(3)).workflow).toMatchObject({ phase: 'revising', next: 4 });
  bytes = Buffer.concat([bytes, Buffer.of(1)]);
  sample = { ...success, text: '返修完成' };
  await tick(5);
  expect((await receipt(4)).workflow).toMatchObject({ phase: 'archived' });
  expect(calls[3]).toBe('B:穿过庭院。');
  expect((await stat(join(root, (await receipt(4)).file))).size).toBe(bytes.length);
  expect((await receipt()).workflow.next).toBe(3);
  expect((await receipt()).muse.replies[0].text).toBe(quota.text);
  for (const name of ['Codex','Claude']) {
    expect(events.filter(e => e.agent === name && e.event === 'rebuild')).toHaveLength(1);
    expect(events.filter(e => e.agent === name && e.event === 'revising')).toHaveLength(1);
  }
  expect(events.filter(e => e.agent === 'Antigravity' && e.event === 'review')).toHaveLength(2);
  const saved = await readFile(join(root, 'results/S1.v2.json'), 'utf8');
  expect(saved).not.toContain(settings.Antigravity);
  expect(saved).not.toContain(settings.Codex);
  expect(await readdir(join(root, 'tasks'))).toHaveLength(4);
});

it.each(['old', 'unchanged', 'missing', 'extra', 'account'])('rejects a bad %s reconstruction before dispatch', async mode => {
  await start(({ task }) => ({ action: 'rebuild', reason: '新的分镜', standalone: true,
    prompt: mode === 'unchanged' ? job.prompt : '向上拍全景', ticket: mode === 'old' ? 'old' : task.workflow?.ticket,
    ...(mode === 'account' ? { account: 'X' } : {}),
    references: mode === 'missing' ? [] : mode === 'extra' ? ['frame.png','private.png'] : ['frame.png'] }));
  await writeFile(join(root,'private.png'), 'private');
  await tick();
  sample = quota;
  await tick(7);
  expect(calls).toHaveLength(1);
  expect((await receipt()).workflow.phase).toBe('blocked');
  expect(await readdir(join(root, 'tasks'))).toEqual(['S1.json']);
});

it('notifies each configured agent once for approval and never accepts on the user’s behalf', async () => {
  await start(() => undefined);
  await tick();
  sample = { approval: { file: 'demo.mp4', size: '1M', expires: '48h' } };
  const [task] = await tick(6);
  expect(describeTask(task).label).toBe('待授权');
  expect(events.filter(e => e.event === 'needs_approval').map(e => e.agent).sort()).toEqual(Object.keys(settings).sort());
  expect(calls).toHaveLength(1);
});

it('does not release the next shot for a replaced artifact, failed reviewer, or unapproved extra revision', async () => {
  await start();
  await post({ ...job, maxRevisions: 0 });
  await tick();
  sample = success;
  await tick(2);
  const { workflow, file } = await receipt();
  expect(workflow.phase).toBe('review');
  await writeFile(join(root, file), 'changed');
  const { ticket, sha256 } = workflow;
  await writeFile(join(root, 'results/S1.v2.' + ticket + '.answer.json'),
    JSON.stringify({ ticket, sha256, action: 'accept', reason: '通过' }));
  await tick(4);
  expect((await receipt()).workflow.phase).toBe('blocked');
  expect(calls).toHaveLength(1);
});

it('counts current segments by group and version without guessing archive or repair from the title', () => {
  const t = (id: string, version: number, value: Partial<ProjectTask> = {}) =>
    ({ id, version, status: 'pending', group: '', missing: [], title: '返修完成', ...value }) as ProjectTask;
  const list = [t('H08',3), t('H08',4), t('H09',2,{status:'delivered',note:'25 完成'}), t('H08',1,{group:'下期'})];
  const stats = summarizeTasks(list);
  expect(stats.current).toHaveLength(3);
  expect(stats.pending).toBe(2);
  expect(stats.archived).toBe(0);
  expect(describeTask(list[2]).label).toBe('已交回说明');
});

it.each(['restart','disconnect','change'])('cancels an outstanding handover on %s without a replay', async mode => {
  await start(({ task }) => ({ ticket: task.workflow?.ticket, action: 'rebuild', reason: '核对分镜', standalone: true,
    prompt: '首帧为黑，垂直拉升，露出木门', references: ['frame.png'] }));
  await tick();
  sample = quota;
  await tick(2);
  expect((await receipt()).workflow.phase).toBe('rebuild');
  if (mode === 'disconnect') desk.unroute(root, target.tabId);
  else if (mode === 'change') desk.setAgents(root, { ...settings, Antigravity: 'other' });
  else {
    desk.dispose();
    desk = new ProjectDesk(db, async () => { throw new Error('no old events'); });
  }
  const [task] = await tick(5);
  expect(task.workflow?.phase).toBe('blocked');
  expect(describeTask(task).phase).toBe('attention');
  expect(calls).toHaveLength(1);
  expect(await readdir(join(root, 'tasks'))).toEqual(['S1.json']);
});

it('reports failed agents without pretending that the current file passed', async () => {
  await start(() => { throw new Error('CLI stopped'); });
  await tick();
  sample = success;
  const [task] = await tick(7);
  expect(task.workflow?.phase).toBe('blocked');
  expect(task.notices?.filter(n => n.state === 'error')).toHaveLength(3);
  expect(events.filter(e => e.event === 'review')).toHaveLength(1);
  expect(calls).toHaveLength(1);
});

it('records the necessary revision without spending an unapproved retry', async () => {
  await start(({ task }) => ({ action:'revise', ticket:task.workflow!.ticket, sha256:task.workflow!.sha256, reason:'镜头反向' }));
  await post({ ...job, maxRevisions:0 });
  await tick();
  sample = success;
  const [task] = await tick(6);
  expect(describeTask(task).label).toBe('待返修');
  expect((await receipt()).workflow.reason).toBe('镜头反向');
  expect(events.filter(e => e.event === 'revise')).toHaveLength(3);
  expect(calls).toHaveLength(1);
});

it('rejects a repaired video identical to the previous version', async () => {
  await start(({ task }) => ({ action:'revise', ticket:task.workflow!.ticket, sha256:task.workflow!.sha256,
    reason:'镜头反向', standalone:true, prompt:'镜头固定首帧，垂直向上升至屋脊', references:job.references }));
  await tick();
  sample = success;
  await tick(6);
  expect(calls).toHaveLength(2);
  sample = { ...success, text: '这次已改好' };
  await tick(5);
  expect((await receipt(3)).submission.reason).toContain('相同');
  expect((await receipt(3)).file).toBeUndefined();
  expect(events.filter(e => e.event === 'review')).toHaveLength(1);
});

it('does not let an older review release a newer version', async () => {
  await start(({ task }) => ({ action: 'accept', ticket: task.workflow?.ticket, sha256: task.workflow?.sha256, reason: '通过' }));
  await tick();
  sample = success;
  await tick(2);
  await writeFile(join(root,'tasks/new.json'),JSON.stringify({...job,version:3,dispatch:undefined}));
  await tick(4);
  expect((await receipt()).workflow.phase).toBe('blocked');
  expect(calls).toHaveLength(1);
});

it('does not release another shot when the archived video was replaced', async () => {
  await start(({ task }) => ({ action: 'accept', ticket: task.workflow?.ticket, sha256: task.workflow?.sha256, reason: '通过' }));
  await tick();
  sample = success;
  await tick(5);
  const first = await receipt();
  expect(first.workflow.phase).toBe('archived');
  await writeFile(join(root,first.file), 'changed');
  await post({ ...job, id:'S2', after:'S1', account:'B', fallbackAccounts:[], output:'S2.mp4' } as typeof job);
  sample = preview;
  const tasks = await tick(3);
  expect(summarizeTasks(tasks).archived).toBe(0);
  expect(calls).toHaveLength(1);
  expect(events.filter(e => e.event === 'changed_file')).toHaveLength(3);
});

it('never sends two simultaneously posted versions of the same shot', async () => {
  await start();
  await writeFile(join(root,'tasks/new.json'), JSON.stringify({...job,version:3,prompt:'第三稿'}));
  await tick(3);
  expect(calls).toEqual(['A:第三稿']);
  expect((await receipt()).submission.state).toBe('held');
});

it('identifies a circular dependency and notifies instead of queueing forever', async () => {
  await start(() => undefined);
  await post({ ...job, after:'S2' } as typeof job);
  await post({ ...job, id:'S2', after:'S1', output:'S2.mp4' } as typeof job);
  const tasks = await tick(3);
  expect(calls).toHaveLength(0);
  expect(tasks.every(t => describeTask(t).phase === 'attention')).toBe(true);
  expect((await receipt()).submission.reason).toContain('循环');
  expect(events.some(e => e.agent === 'Codex')).toBe(true);
});

it('marks the interrupted send and alerts agents when the page becomes inaccessible', async () => {
  await start(() => undefined);
  await tick();
  const broken = () => desk.scan(async () => { throw new Error('页面关闭'); }, async () => 'sent');
  await broken();
  await broken();
  expect((await receipt()).submission.reason).toContain('页面关闭');
  expect(events.filter(e => e.event === 'interrupted')).toHaveLength(3);
});

it('only reports a project read error once while preserving the assigned shot', async () => {
  await start(() => undefined);
  await tick();
  await writeFile(join(root, 'tasks/other.json'),'{');
  for (let i = 0; i < 3; i++) {
    const [project] = (await desk.scan(async () => preview, async () => 'sent')).projects;
    expect(project.errors.length).toBeGreaterThan(0);
  }
  expect(events.filter(e => e.event === 'project_error')).toHaveLength(3);
  expect(calls).toHaveLength(1);
});

it('requires a real file before archiving a legacy note and keeps old project instructions intact', async () => {
  const { v5Guide } = await import('../../src/main/collaboration/guide');
  await writeFile(join(root,'MUSE_WORKBENCH.md'),v5Guide);
  desk = new ProjectDesk(db);
  await desk.connect(root, config);
  await post({ ...job, dispatch: undefined, context: undefined, fallbackAccounts: undefined, output:'S1.zip' } as unknown as typeof job);
  const [before] = await tick();
  await desk.update(root,before.key,{ status:'delivered', note:'25 完成' });
  const review = { type:'review' as const, root, key:before.key, reason:'验收通过',verdict:'accept' as const };
  await expect(desk.review(review)).rejects.toThrow('成品');
  const file = join(root,'downloads/S1.mp4');
  await writeFile(file,bytes);
  await desk.review({ ...review,file });
  const [after] = await tick();
  expect(describeTask(after).phase).toBe('archived');
  expect(await readFile(join(root,'MUSE_WORKBENCH.md'),'utf8')).toBe(v5Guide);
  expect(calls).toHaveLength(0);
});

it.each(['视频生成失败，请稍后重试。','影片生成失敗，請再試一次。','動画の生成に失敗しました。','Video generation failed. Try again.'])(
  'reports a definite generation failure without changing the account: %s', async text => {
    await start(() => undefined);
    await tick();
    sample = { ...preview, text };
    const [task] = await tick(5);
    expect(describeTask(task).label).toBe('生成失败');
    expect(task.submission?.reason).toContain('生成失败');
    expect(events.filter(e => e.event === 'failed')).toHaveLength(3);
    expect(calls).toEqual(['A:' + job.prompt]);
  });

it('retains a previously interrupted notification after the replacement is picked up', async () => {
  await start(({agent,task}) => {
    if (agent === 'Codex') throw new Error('unavailable');
    return {ticket: task.workflow?.ticket,action:'rebuild',reason:'已核对',standalone:true,prompt:'首帧位于井底，尾帧为庭院',references:job.references};
  });
  await tick();
  sample = quota;
  await tick(2);
  sample = preview;
  const tasks = await tick(5);
  const original = tasks.find(t => t.version === 2);
  expect(original?.workflow?.phase).toBe('moved');
  expect(original?.notices?.find(n => n.agent === 'Codex')?.state).toBe('error');
  expect(events.filter(e => e.agent === 'Codex')).toHaveLength(1);
});

it('blocks replacement if a closed route was the owner of the original approval', async () => {
  await start();
  await tick();
  sample = quota;
  await tick(2);
  const {workflow:{ticket}} = await receipt();
  await writeFile(join(root, 'results/S1.v2.' + ticket + '.answer.json'), JSON.stringify({
    ticket, action:'rebuild',reason:'重构',standalone:true,prompt:'以首帧为准上升至院门',references:job.references,
  }));
  sample = preview;
  await tick();
  expect((await receipt()).workflow.phase).toBe('moved');
  desk.unroute(root, target.tabId);
  await tick(2);
  expect(calls).toHaveLength(1);
});


it('persists queued dependencies, then stops instead of leaving a false queue after shutdown', async () => {
  await start();
  await post({ ...job, after: 'S0' } as typeof job);
  const [shot] = await tick(2);
  expect(shot.waitingFor).toBe('S0');
  expect((await receipt()).submission.state).toBe('queued');
  desk.dispose();
  desk = new ProjectDesk(db);
  const [stale] = await tick(2);
  expect(stale.submission?.state).toBe('held');
  expect(stale.waitingFor).toBeUndefined();
  expect(calls).toHaveLength(0);
});

it('keeps a newer queued shot from being sent after closing the previous route', async () => {
  await start();
  await post({ ...job, id:'S2', output:'S2.mp4' });
  await tick(2);
  desk.unroute(root, target.tabId);
  const tasks = await tick(3);
  expect(calls).toHaveLength(1);
  expect(tasks.find(t => t.id==='S2')?.submission?.state).toBe('held');
  expect(describeTask(tasks.find(t => t.id==='S1')!).phase).toBe('attention');
});

