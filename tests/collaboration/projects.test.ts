import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, readFile, readdir, rename, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openAppDatabase } from '../../src/main/storage/database';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { museLimitKind } from '../../src/shared/collaboration';
import type { DialogueProbe } from '../../src/shared/collaboration';

const config = { name: '短片', groupsDir: '分期', tasksDir: '收件', resultsDir: '反馈', downloadsDir: '原片' };
const input = { id: 'H08', version: 1, agent: 'Codex', title: '后院', prompt: '  不改台词。\n保持镜头  ' };
const target = { accountId: 'acc', accountName: '示例', tabId: 'tab', url: 'https://muse.ai/', label: '测试对话' };
const reply = {
  text: '中段加速', options: ['继续下一镜', '再修加速'], media: [{ kind: 'video' as const, label: 'H08.mp4' }],
  expires: ['2026-12-30 13:43:07 JST'], streaming: false,
};
let root: string;
let unit: string;
let db: ReturnType<typeof openAppDatabase>;
let desk: ProjectDesk;

async function submit(dir: string, file: string, task: object) {
  await mkdir(join(dir, '收件'), { recursive: true });
  await writeFile(join(dir, '收件', file + '.json'), JSON.stringify(task));
}

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'muse-desk-'));
  unit = join(root, '分期', '第一期');
  db = openAppDatabase(':memory:');
  desk = new ProjectDesk(db);
});
afterEach(() => db.close());

describe('project collaboration', () => {
  it.each(['尚未达到上限', '尚未達到上限', '上限には達していません', 'You have not reached the limit'])(
    'does not turn a negative statement into a limit warning: %s', text => expect(museLimitKind(text)).toBeUndefined());
  const preview = { ...reply, text: '第一镜已交回', options: [] };
  const automatic = { ...input, agent: 'Antigravity', account: target.accountName, dispatch: 'send', context: 'existing' };

  const backup = { ...target, accountId: 'b', accountName: '备用', tabId: 'tab-b' };
  const portable = { ...automatic, context: 'portable', fallbackAccounts: ['备用'], references: ['首帧.png'], output: '片段/镜头.mp4' };
  const failed = { ...preview, text: '额度不足，本次生成未启动。', media: [] };
  const clip = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');
  const calls: string[] = [];
  beforeEach(() => { calls.length = 0; });
  async function start(allowBackup = true) {
    await desk.connect(root, config);
    await desk.route(root, target, preview, true);
    await desk.route(root, backup, preview, allowBackup);
    await submit(unit, 'one', portable);
    await writeFile(join(unit, '首帧.png'), '参考图');
  }
  async function submitOnce(tab: typeof target, prompt: string, _: DialogueProbe, files: string[]) {
    calls.push(tab.accountName);
    expect([portable.prompt, '以首帧为参照，从砖道口垂直抬起至庭院，不重复上一镜。']).toContain(prompt);
    expect(files).toEqual([join(unit, '首帧.png')]);
    return 'sent' as const;
  }
  const poll = (sample: DialogueProbe, data = clip) => desk.scan(async (_, prompt) => prompt ? sample : preview,
    submitOnce, async () => data);

  const rebuild = async () => {
    const r = JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8'));
    expect(r.workflow.phase).toBe('rebuild');
    const { ticket } = r.workflow;
    await writeFile(join(unit, '反馈/H08.v1.' + ticket + '.answer.json'), JSON.stringify({
      ticket, action: 'rebuild', reason: '已补齐上一轮的轨迹要求', standalone: true,
      prompt: '以首帧为参照，从砖道口垂直抬起至庭院，不重复上一镜。', references: ['首帧.png'],
    }));
    await poll(preview);
    return (await poll(preview)).projects[0];
  };

  it.each(['额度不足，本次生成未启动。', '積分不足，影片生成失敗。', 'クレジットが不足しています。動画の生成に失敗しました。', 'Insufficient credits. Video generation failed.'])(
    'waits for the agent before moving a confirmed rejection to a new version: %s', async text => {
      await start();
      await poll(preview);
      await poll({ ...failed, text });
      await poll({ ...failed, text });
      expect(calls).toEqual(['示例']);
      const p = await rebuild();
      expect(calls).toEqual(['示例', '备用']);
      expect(p.tasks.find(t => t.version === 1)).toMatchObject({
        workflow: { phase: 'moved', next: 2 }, account: '示例', muse: { replies: [{ text }] },
      });
      expect(p.tasks.find(t => t.version === 2)).toMatchObject({
        submission: { state: 'sent', account: '备用' }, parent: { version: 1, kind: 'rebuild' },
      });
      expect(p.routes?.[0].hold).toContain('额度');
      const finished = { ...preview, text: '视频已完成' };
      await poll(finished);
      const [after] = (await poll(finished)).projects;
      const newTask = after.tasks.find(t => t.version === 2)!;
      expect(newTask).toMatchObject({ status: 'delivered', workflow: { phase: 'review' } });
      expect(await readFile(join(unit, newTask.file!))).toEqual(clip);
      const restored = new ProjectDesk(db);
      await restored.route(root, target, preview, true);
      await restored.scan(async () => preview, submitOnce);
      expect(calls).toEqual(['示例', '备用']);
    });

  it.each<DialogueProbe>([{ limit: true, kind: 'quota' }, { approval: { file: 'x', size: '', expires: '' } },
    { ...failed, streaming: true }, { ...failed, text: '额度不足' }, { ...failed, text: '额度不足，本次生成未启动。其他任务正在生成' },
    { ...failed, text: '请求过于频繁，视频生成失败' }, { ...failed, text: '这个请求已达到上限，本次生成未启动' },
    { ...failed, media: reply.media }, { ...failed, options: ['同意'] }])(
    'does not duplicate an ambiguous or restricted render %#', async sample => {
      await start();
      await poll(preview);
      await poll(sample);
      await poll(sample);
      expect(calls).toEqual(['示例']);
    });

  it('waits for a final failure after progress and a quota warning', async () => {
    await start();
    await poll(preview);
    await poll({ ...failed, streaming: true, text: '生成中' });
    await poll({ limit: true, kind: 'quota' });
    await poll(failed);
    expect(calls).toEqual(['示例']);
    await poll(failed);
    expect(calls).toEqual(['示例']);
    await rebuild();
    expect(calls).toEqual(['示例', '备用']);
  });

  it.each<DialogueProbe>([
    { ...failed, text: '已成功生成第一段' }, { approval: { file: 'a.mp4', size: '', expires: '' } },
    { limit: true, kind: 'rate' }, { ...failed, media: reply.media, streaming: true },
  ])('does not retry after evidence of a result, permission request or unrelated restriction %#', async sample => {
    await start();
    await poll(preview);
    await poll(sample);
    await poll(sample);
    await poll({ userTurn: true });
    await poll(failed);
    await poll(failed);
    expect(calls).toEqual(['示例']);
  });

  it('skips unrelated accounts and exhausts only the explicitly named pool in order', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview, true);
    await desk.route(root, backup, preview, true);
    await desk.route(root, { ...target, tabId: 'x', accountId: 'x', accountName: '其它' }, preview, true);
    const job = { ...portable, version: 1, fallbackAccounts: ['未启用', '备用'] };
    await submit(unit, 'another', job);
    await writeFile(join(unit, '首帧.png'), '参考图');
    const reject = async (t: typeof target) => { calls.push(t.accountName); return 'quota' as const; };
    await desk.scan(async () => preview, reject);
    await rebuild();
    await poll(failed);
    const [view] = (await poll(failed)).projects;
    expect(view.tasks.find(t => t.version === 2)).toMatchObject({
      workflow: { phase: 'no_account' }, submission: { account: '备用' },
    });
    await desk.scan(async () => preview, reject);
    expect(calls).toEqual(['示例', '备用']);
  });

  it('holds a portable job without project-specific upload permission and does not replay it later', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    await desk.route(root, backup, preview, true);
    await submit(unit, 'one', portable);
    await writeFile(join(unit, '首帧.png'), '参考图');
    const [p] = (await poll(preview)).projects;
    expect(p.tasks[0].submission?.state).toBe('held');
    desk.unroute(root, target.tabId);
    await desk.route(root, target, preview, true);
    await poll(preview);
    expect(calls).toEqual([]);
  });

  it('reassigns before sending and routes later segments past the depleted account', async () => {
    await start();
    const [view] = (await desk.scan(async tab => tab === target ? { limit: true, kind: 'quota' } : preview, submitOnce)).projects;
    expect(view.tasks[0].workflow?.phase).toBe('rebuild');
    expect(calls).toEqual([]);
    await rebuild();
    expect(calls).toEqual(['备用']);
    await submit(unit, 'two', { ...portable, id: 'H09', output: 'next.mp4' });
    const progress = { ...failed, text: '正在处理' };
    await poll(progress);
    await poll(progress);
    expect(calls).toEqual(['备用']);
    const finished = { ...preview, text: '视频已完成' };
    const run = () => desk.scan(async () => finished, submitOnce, async () => clip);
    await run();
    await run();
    await run();
    expect(calls).toEqual(['备用']);
    expect((await run()).projects[0].tasks.find(t => t.id === 'H09')?.workflow?.phase).toBe('rebuild');
  });

  it('does not use an account without permission for this project', async () => {
    await start(false);
    await poll(preview);
    await poll(failed);
    const [p] = (await poll(failed)).projects;
    expect(calls).toEqual(['示例']);
    expect(p.tasks[0].muse?.limitKind).toBe('quota');
    expect(p.tasks[0].submission?.reason).toContain('备用');
  });

  it('refuses a changed reference before retry and never replaces an existing result', async () => {
    await start();
    await poll(preview);
    await poll(failed);
    await writeFile(join(unit, '首帧.png'), '另一个导演提供的素材');
    await poll(failed);
    const p = await rebuild();
    expect(p.tasks[0].workflow?.reason).toContain('参考');
    expect(calls).toEqual(['示例']);
  });

  it.each(['wrong type', 'existing', 'multiple'])('does not hand back an invalid result: %s', async mode => {
    await start();
    await poll(preview);
    const finished = { ...preview, text: '已完成', media: mode === 'multiple' ? reply.media.concat(reply.media) : reply.media };
    await poll(finished);
    const output = join(unit, '原片/片段/镜头.mp4');
    await mkdir(join(unit, '原片/片段'));
    if (mode === 'existing') await writeFile(output, 'keep me');
    const [p] = (await poll(finished, mode === 'wrong type' ? Buffer.from('not media') : clip)).projects;
    expect(p.tasks[0].status).toBe('working');
    expect(p.tasks[0].submission?.reason).toBeTruthy();
    if (mode === 'existing') expect(await readFile(output, 'utf8')).toBe('keep me');
    else await expect(stat(output)).rejects.toThrow();
  });
  it.each([
    ['影片生成額度已用盡。', 'quota', '额度不足'],
    ['動画生成に必要なクレジットが不足しています。', 'quota', '额度不足'],
    ['このリクエストでは動画の生成上限に達しました', 'request', '本次请求'],
    ['You have reached the limit of 6 videos for this request.', 'request', '本次请求'],
    ['这个视频请求已达到6个视频的生成上限', 'request', '本次请求'],
  ])('preserves the submitted segment and classifies a mid-generation stop: %s', async (text, kind, label) => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    await submit(unit, 'original', automatic);
    let calls = 0;
    const send = async () => { calls++; return 'sent' as const; };
    await desk.scan(async () => preview, send);
    const poll = () => desk.scan(async () => ({ ...preview, text }), send);
    await poll();
    await submit(unit, 'next', { ...automatic, version: 2 });
    const [view] = (await poll()).projects;
    expect(view.routes?.[0].hold).toContain(label);
    expect(view.tasks.find(t => t.version === 1)).toMatchObject({
      status: 'working', submission: { state: 'sent' }, muse: { state: 'request_limit', limitKind: kind },
    });
    const [after] = (await desk.scan(async () => preview, send)).projects;
    expect(after.routes?.[0].hold).toContain(label);
    expect(calls).toBe(1);
  });
  it('only submits a newly authorized task once and preserves the exact prompt and delivery state', async () => {
    await desk.connect(root, config);
    await submit(unit, 'old', automatic);
    await desk.route(root, target, preview);
    const sent: string[] = [];
    let currentPreview = preview;
    const poll = () => desk.scan(async () => currentPreview, async (tab, prompt) => {
      expect(tab).toEqual(target);
      sent.push(prompt);
      return 'sent';
    });
    await submit(unit, 'other', { ...automatic, version: 2, agent: ' Claude ' });
    await submit(unit, 'another', { ...automatic, version: 3, account: 'Other' });
    await submit(unit, 'manual', { ...automatic, version: 4, dispatch: undefined });
    await submit(unit, 'context', { ...automatic, version: 5, context: undefined });
    await poll();
    expect(sent).toEqual([]);
    await submit(unit, 'new', { ...automatic, version: 6 });
    await poll();
    await poll();
    expect(sent).toEqual([input.prompt]);
    const receipt = JSON.parse(await readFile(join(unit, '反馈/H08.v6.json'), 'utf8'));
    expect(receipt).toMatchObject({ status: 'working', submission: { state: 'sent' } });
    // Once Muse replies to v6, Codex/Claude tasks explicitly marked dispatch:"send" are also dispatched automatically
    currentPreview = { ...preview, text: '第六版已生成' };
    await poll();
    await poll();
    await submit(unit, 'codex-send', { ...automatic, version: 7, agent: 'Codex' });
    await poll();
    expect(sent).toHaveLength(2);
    const codexReceipt = JSON.parse(await readFile(join(unit, '反馈/H08.v7.json'), 'utf8'));
    expect(codexReceipt).toMatchObject({ agent: 'Codex', status: 'working', submission: { state: 'sent' } });
    const restored = new ProjectDesk(db);
    await restored.route(root, target, currentPreview);
    await restored.scan(async () => currentPreview, async () => { sent.push('duplicate'); return 'sent'; });
    expect(sent).toHaveLength(2);
  });

  it('holds the route for public sharing or request limits and never infers permission to retry', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    let calls = 0;
    const send = async () => { calls++; return 'sent' as const; };
    await submit(unit, 'one', automatic);
    const [p] = (await desk.scan(async () => ({ approval: { file: 'a.mp4', size: '', expires: '' } }), send)).projects;
    expect(p.routes?.[0].hold).toContain('授权');
    await desk.scan(async () => preview, send);
    expect(calls).toBe(0);
    desk.unroute(root, target.tabId);
    await desk.route(root, target, preview);
    await submit(unit, 'two', { ...automatic, version: 2 });
    const [p2] = (await desk.scan(async () => ({ ...reply, text: '这个视频请求已达到6个视频的生成上限' }), send)).projects;
    expect(p2.routes?.[0].hold).toContain('上限');
    expect(calls).toBe(0);
  });

  it('records ambiguous submission before retry could happen and suspends further sends', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    let calls = 0;
    const poll = () => desk.scan(async () => preview, async () => {
      const receipt = JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8'));
      expect(receipt.submission.state).toBe('submitting');
      calls++;
      throw new Error('lost window');
    });
    await submit(unit, 'new', automatic);
    await poll();
    await submit(unit, 'next', { ...automatic, version: 2 });
    const [p] = (await poll()).projects;
    expect(calls).toBe(1);
    expect(p.routes?.[0].hold).toContain('不确定');
    expect(p.tasks.find(t => t.version === 1)?.submission?.state).toBe('uncertain');
    desk.pause(root, true);
    desk.pause(root, false);
    expect((await poll()).projects[0].routes ?? []).toEqual([]);
  });

  it('serializes prompts and keeps watching for approval after a stable answer', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    let sample: DialogueProbe = preview;
    const sent: string[] = [];
    const poll = () => desk.scan(async () => sample, async (_, text) => { sent.push(text); return 'sent'; });
    await submit(unit, 'a', automatic);
    await submit(unit, 'b', { ...automatic, id: 'H09', prompt: '第二镜' });
    await desk.scan();
    await poll();
    await poll();
    expect(sent).toEqual([input.prompt]);
    sample = { userTurn: true };
    await poll();
    sample = { ...preview, text: '第一段完成' };
    await poll();
    expect(sent).toHaveLength(1);
    await poll();
    expect(sent).toEqual([input.prompt, '第二镜']);
    sample = { ...preview, text: '第二段完成' };
    await poll();
    await poll();
    sample = { approval: { file: 'H09.mp4', size: '', expires: '' } };
    const [project] = (await poll()).projects;
    expect(project.routes?.[0].hold).toContain('授权');
    expect(project.tasks.find(t => t.id === 'H09')?.muse?.state).toEqual('needs_approval');
    desk.unroute(root, target.tabId);
    sample = preview;
    await desk.route(root, target, preview);
    await poll();
    expect(sent).toHaveLength(2);
  });

  it('stops on a new topic at the same address, a missing reference, or a draft', async () => {
    await desk.connect(root, config);
    let attempts = 0;
    for (const version of [1, 2, 3]) {
      await desk.route(root, target, preview);
      await submit(unit, 'job' + version, { ...automatic, version, references: version === 2 ? ['gone.png'] : [] });
      const [p] = (await desk.scan(async () => version === 1 ? { ...preview, text: '新话题' } : preview,
        async () => { attempts++; return 'draft'; })).projects;
      expect(p.routes?.[0].hold).toContain(['原对话', '参考文件', '草稿'][version-1]);
      expect(p.tasks.find(t => t.version === version)?.submission?.state).toBe('held');
      desk.unroute(root, target.tabId);
    }
    expect(attempts).toBe(1);
  });

  it('preserves a hold when a quota message disappears and ignores a moved receipt on restart', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    let attempts = 0;
    const send = async () => { attempts++; return 'sent' as const; };
    await submit(unit, 'one', automatic);
    await desk.scan(async () => preview, send);
    const [p] = (await desk.scan(async () => ({ ...preview, text: '视频生成额度已用完' }), send)).projects;
    expect(p.routes?.[0].hold).toContain('额度');
    await submit(unit, 'two', { ...automatic, version: 2 });
    await desk.scan(async () => preview, send);
    const next = new ProjectDesk(db);
    await next.route(root, target, preview);
    await rename(join(unit, '反馈/H08.v1.json'), join(unit, 'saved.json'));
    await next.scan(async () => preview, send);
    expect(attempts).toEqual(1);
  });

  it('pauses on a one-poll quota banner without fabricating an assistant reply', async () => {
    await desk.connect(root, config);
    await desk.route(root, target, preview);
    await submit(unit, 'one', automatic);
    await desk.scan(async () => preview, async () => 'sent');
    await desk.scan(async () => ({ limit: true, kind: 'quota' }));
    const [p] = (await desk.scan(async () => preview)).projects;
    expect(p.routes?.[0].hold).toContain('额度');
    expect(p.tasks[0].muse).toEqual({ state: 'request_limit', limitKind: 'quota', replies: [] });
    expect(p.tasks[0].submission?.state).toEqual('sent');
  });

  it('flags a per-request video limit without assuming an exhausted account or changing who works on it', async () => {
    await desk.connect(root, config);
    await submit(unit, 'a', { ...input, account: 'Studio A' });
    const { key } = (await desk.scan()).projects[0].tasks[0];
    const report = { type: 'record' as const, root, key,
      text: '这个视频请求已达到6个视频的生成上限，两个 take 都没有启动。', options: ['等待恢复', '反馈问题'] };
    await desk.record(report);
    expect((await desk.scan()).projects[0].tasks[0]).toMatchObject({
      status: 'pending', account: 'Studio A', muse: { state: 'request_limit' },
    });
    await desk.record({ ...report, text: '已恢复，下一段也需要生成 6 个视频。' });
    expect((await desk.scan()).projects[0].tasks[0].muse?.state).toBe('awaiting_decision');
  });

  it('syncs stable Muse replies once, clears answered choices and separates public upload requests from delivery', async () => {
    await desk.connect(root, config);
    await submit(unit, 'a', input);
    const { key } = (await desk.scan()).projects[0].tasks[0];
    const read = async () => JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8'));
    let sample: DialogueProbe = reply;
    let probes = 0;
    const poll = () => desk.scan(async source => {
      expect(source).toEqual(target);
      probes++;
      return sample;
    });
    await poll();
    expect(probes).toBe(0);
    await desk.sync(root, key, target);
    sample = { ...reply, streaming: true };
    await poll();
    await poll();
    sample = reply;
    await poll();
    expect((await read()).muse).toBeUndefined();
    await poll();
    await poll();
    const saved = await read();
    expect(saved.status).toBe('pending');
    expect(saved.muse.state).toBe('awaiting_decision');
    expect(saved.muse.replies).toHaveLength(1);
    expect(saved.muse.replies[0]).toMatchObject({ options: reply.options, expires: reply.expires, media: reply.media });
    expect(JSON.stringify(saved)).not.toContain('muse.ai');
    sample = { userTurn: true };
    await poll();
    expect((await read()).muse.state).toBe('answered');
    sample = { approval: { file: 'H09.mp4', size: '1890456 B', expires: 'In 48 hr' } };
    await poll();
    expect((await read()).muse).toMatchObject({ state: 'needs_approval', approval: sample.approval });
    sample = null;
    await poll();
    expect((await read()).muse.state).toBe('approval_closed');
    sample = { ...reply, text: '最新回复', options: [] };
    await poll();
    await poll();
    const after = await read();
    expect(after.muse.state).toBe('reply');
    expect(after.muse.approval).toBeUndefined();
    expect(after.muse.replies).toHaveLength(2);
    await desk.update(root, key, { status: 'delivered', note: '收到' });
    const count = probes;
    await poll();
    expect(probes).toBe(count);
    expect((await read()).muse.replies).toHaveLength(2);
    await expect(desk.sync(root, key, target)).rejects.toThrow();
  });

  it('restricts a live tab to one task and detaches on pause, restart, stop and navigation', async () => {
    await desk.connect(root, config);
    await submit(unit, 'a', input);
    await submit(unit, 'b', { ...input, version: 2 });
    const [first, second] = (await desk.scan()).projects[0].tasks;
    await desk.sync(root, first.key, target);
    await expect(desk.sync(root, second.key, target)).rejects.toThrow('已关联');
    let calls = 0;
    const reader = async () => { calls++; throw new Error('页面变化'); };
    await new ProjectDesk(db).scan(reader);
    desk.pause(root, true);
    desk.pause(root, false);
    await desk.scan(reader);
    expect(calls).toBe(0);
    await desk.sync(root, first.key, target);
    await desk.sync(root, first.key);
    await desk.scan(reader);
    expect(calls).toBe(0);
    await desk.sync(root, second.key, target);
    await desk.scan(reader);
    await desk.scan(reader);
    expect(calls).toBe(1);
  });

  it('allows a local manual fallback without arbitrary paths or private sharing links', async () => {
    await desk.connect(root, config);
    await submit(unit, 'a', input);
    const { key } = (await desk.scan()).projects[0].tasks[0];
    const manual = { type: 'record' as const, root, key, text: '过期时间 2026-12-30 13:43:07 JST', options: ['再修'] };
    await expect(desk.record({ ...manual, file: join(root, 'muse_config.json') })).rejects.toThrow();
    await expect(desk.record({ ...manual, text: 'https://muse.ai/files/private' })).rejects.toThrow();
    const file = join(unit, '原片/a.mp4');
    await writeFile(file, 'fixture');
    await desk.record({ ...manual, file });
    const [task] = (await new ProjectDesk(db).scan()).projects[0].tasks;
    expect(task.muse?.replies[0]).toMatchObject({ source: 'manual', file: '原片/a.mp4', expires: reply.expires });
    expect(task.status).toBe('pending');
  });

  it('starts off, generates portable rules and reuses a project without touching existing instructions', async () => {
    expect(await desk.scan()).toEqual({ projects: [], background: false });
    await writeFile(join(root, 'AGENTS.md'), 'original');
    await desk.connect(root, config);
    const guide = await readFile(join(root, 'MUSE_WORKBENCH.md'), 'utf8');
    expect(guide).toContain('muse_config.json');
    expect(guide).not.toContain(root);
    expect(await readFile(join(root, 'AGENTS.md'), 'utf8')).toBe('original');
    expect((await desk.inspect(root)).config).toEqual(config);
    await desk.connect(root, config);
    expect((await desk.scan()).projects).toHaveLength(1);
    await desk.unlink(root);
    expect((await desk.scan()).projects).toHaveLength(0);
    expect(await readFile(join(root, 'MUSE_WORKBENCH.md'), 'utf8')).toEqual(guide);
  });

  it('receives concurrent agents, preserves prompt, detects new groups and tracks each revision independently', async () => {
    await desk.connect(root, config);
    await Promise.all([
      submit(unit, 'a', input), submit(unit, 'dup', input),
      submit(unit, 'b', { ...input, version: 2, agent: 'Claude' }),
      submit(join(root, '分期', '第二期'), 'c', { ...input, agent: 'Antigravity' }),
    ]);
    const project = (await desk.scan()).projects[0];
    expect(project.errors).toEqual([]);
    expect(project.tasks).toHaveLength(3);
    expect(project.tasks.map(t => t.agent).sort()).toEqual(['Antigravity', 'Claude', 'Codex']);
    const task = project.tasks.find(t => t.agent === 'Codex')!;
    expect(task.prompt).toBe(input.prompt);
    await desk.update(root, task.key, { status: 'working' });
    const fresh = new ProjectDesk(db);
    expect((await fresh.scan()).projects[0].tasks.find(t => t.key === task.key)?.status).toBe('working');
    await fresh.update(root, task.key, { status: 'delivered', note: '已确认' });
    const reply = JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8'));
    expect(reply).toMatchObject({ status: 'delivered', agent: 'Codex', note: '已确认', version: 1 });
    await expect(fresh.update(root, task.key, { status: 'working' })).rejects.toThrow();
    await submit(unit, 'clash', { ...input, prompt: '改写' });
    expect((await fresh.scan()).projects[0].errors.join()).toContain('冲突');
    expect(JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8'))).toEqual(reply);
  });

  it('finds an expected file, leaves it unconfirmed, then returns a relative path only after confirmation', async () => {
    await desk.connect(root, config);
    await submit(unit, 'ref', { ...input, output: 'A/镜头.mp4', references: ['参照.png'] });
    const task = (await desk.scan()).projects[0].tasks[0];
    expect(task.missing).toEqual(['参照.png']);
    await mkdir(join(unit, '原片/A'), { recursive: true });
    const file = join(unit, '原片/A/镜头.mp4');
    await writeFile(file, 'fixture');
    await writeFile(join(unit, '参照.png'), 'fixture');
    expect((await desk.scan()).projects[0].tasks[0]).toMatchObject({
      status: 'pending', candidate: '原片/A/镜头.mp4', missing: [],
    });
    await expect(desk.update(root, task.key, { status: 'delivered' })).rejects.toThrow();
    await expect(desk.update(root, task.key, { status: 'delivered', file: join(root, 'muse_config.json') })).rejects.toThrow();
    await desk.update(root, task.key, { status: 'delivered', file });
    expect(JSON.parse(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8')).file).toBe('原片/A/镜头.mp4');
    await rename(file, join(unit, '归档.mp4'));
    expect((await desk.scan()).projects[0].tasks[0]).toMatchObject({
      status: 'delivered', file: '原片/A/镜头.mp4', fileMissing: true,
    });
  });

  it('checks directory conflicts before persisting project rules or replacing a working configuration', async () => {
    await writeFile(join(root, '占用'), '保留');
    const flat = { ...config, groupsDir: '' };
    await expect(desk.connect(root, { ...flat, resultsDir: '占用' })).rejects.toThrow('占用');
    await expect(desk.connect(root, { ...flat, tasksDir: 'Muse_Config.json' })).rejects.toThrow();
    await expect(desk.connect(root, { ...config, groupsDir: 'MUSE_WORKBENCH.md' })).rejects.toThrow();
    expect(await readdir(root)).toEqual(['占用']);
    await desk.connect(root, flat);
    await expect(desk.connect(root, { ...flat, downloadsDir: '占用' })).rejects.toThrow('占用');
    expect((await desk.inspect(root)).config).toEqual(flat);
    await submit(root, 'a', input);
    expect((await desk.scan()).projects[0].tasks).toHaveLength(1);
  });

  it('prevents a settings change from losing receipts in an existing group', async () => {
    await desk.connect(root, config);
    await submit(unit, 'a', input);
    const task = (await desk.scan()).projects[0].tasks[0];
    await desk.update(root, task.key, { status: 'delivered', note: '通过' });
    for (const change of [{ resultsDir: '新反馈' }, { groupsDir: '' }, { tasksDir: '新收件' }]) {
      await expect(desk.connect(root, { ...config, ...change })).rejects.toThrow('回执');
    }
    await desk.connect(root, { ...config, name: '新名称', downloadsDir: '成片' });
    const [project] = (await new ProjectDesk(db).scan()).projects;
    expect(project.errors).toEqual([]);
    expect(project.tasks[0]).toMatchObject({ status: 'delivered', note: '通过' });
    expect(project.config.name).toBe('新名称');
    await expect(stat(join(unit, '新反馈'))).rejects.toThrow();
    await writeFile(join(unit, '其他'), '保留');
    await expect(desk.connect(root, { ...config, downloadsDir: '其他' })).rejects.toThrow('占用');
    expect((await desk.scan()).projects[0].tasks[0].status).toBe('delivered');
  });

  it('does not assign competing revisions to a single macOS receipt when only ID case differs', async () => {
    await desk.connect(root, config);
    await submit(unit, 'one', input);
    await submit(unit, 'two', { ...input, id: 'h08', agent: 'Claude' });
    const [project] = (await desk.scan()).projects;
    expect(project.errors.join()).toContain('冲突');
    expect(project.tasks).toHaveLength(0);
    expect(await readdir(join(unit, '反馈'))).toEqual([]);
    await submit(unit, 'two', { ...input, id: 'h08', version: 2, agent: 'Claude' });
    expect((await desk.scan()).projects[0].tasks).toHaveLength(2);
    expect((await readdir(join(unit, '反馈'))).sort()).toEqual(['H08.v1.json', 'h08.v2.json']);
  });

  it('keeps projects independent, pauses disk access, resumes on restart and accepts a flat directory', async () => {
    const other = await mkdtemp(join(tmpdir(), 'muse-desk-b-'));
    await desk.connect(root, config);
    await desk.connect(other, { ...config, groupsDir: '' });
    desk.pause(root, true);
    desk.setBackground(true);
    await submit(unit, 'a', input);
    await submit(other, 'b', input);
    const restarted = new ProjectDesk(db);
    const view = await restarted.scan();
    expect(view.background).toBe(true);
    expect(view.projects.find(p => p.root === other)?.tasks).toHaveLength(1);
    await expect(stat(join(unit, '反馈/H08.v1.json'))).rejects.toThrow();
    restarted.pause(root, false);
    expect((await restarted.scan()).projects.flatMap(p => p.tasks)).toHaveLength(2);
  });

  it('isolates invalid, partial, out-of-scope and symlink inputs and does not replace a foreign file', async () => {
    await expect(desk.connect(root, { ...config, tasksDir: '../收件' })).rejects.toThrow();
    await expect(desk.connect(root, { ...config, tasksDir: '反馈' })).rejects.toThrow();
    await desk.connect(root, config);
    await submit(unit, 'bad', { ...input, id: '../no' });
    await submit(unit, 'ref', { ...input, references: ['../escape'] });
    await submit(unit, 'normal', input);
    await writeFile(join(unit, '收件/partial.json'), '{');
    await symlink(join(root, 'muse_config.json'), join(unit, '收件/link.json'));
    const project = (await desk.scan()).projects[0];
    expect(project.tasks).toHaveLength(1);
    expect(project.errors.length).toBeGreaterThanOrEqual(3);
    await writeFile(join(unit, '反馈/H08.v1.json'), '旧文件');
    expect((await desk.scan()).projects[0].errors.length).toBeGreaterThan(3);
    expect(await readFile(join(unit, '反馈/H08.v1.json'), 'utf8')).toBe('旧文件');
    const external = await mkdtemp(join(tmpdir(), 'muse-external-'));
    const group = join(root, '分期', '别处');
    await submit(group, 'external', input);
    await symlink(external, join(group, '反馈'));
    await desk.scan();
    await expect(stat(join(external, 'H08.v1.json'))).rejects.toThrow();
  });
});
