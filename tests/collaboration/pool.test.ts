import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { join } from 'node:path';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { openAppDatabase } from '../../src/main/storage/database';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { describeTask } from '../../src/shared/taskProgress';
import { NO_PUBLIC_UPLOAD_GUARD } from '../../src/shared/generation';
import type { PoolHost, PoolWorker } from '../../src/main/collaboration/pool';
import type { AgentRequest } from '../../src/main/collaboration/agents';
import type { ProjectTask } from '../../src/shared/collaboration';

const cfg = {name:'片段',groupsDir:'',tasksDir:'tasks',resultsDir:'results',downloadsDir:'downloads'};
const base = {id:'A1',version:1,agent:'Antigravity',dispatch:'send',context:'portable',pool:'accounts',
  title:'东方',prompt:'向东，四秒',references:['frame.png'],output:'A1.mp4',maxRevisions:1};
const preview = {text:'准备',media:[],options:[],expires:[],streaming:false};
const success = { ...preview, text:'完成', media:[{kind:'video' as const,label:'clip.mp4'}] };
const clip = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32','hex');
let root:string, db:ReturnType<typeof openAppDatabase>, desk:ProjectDesk;
const opened:string[]=[], sent:string[]=[], closed:string[]=[], events:AgentRequest[]=[];
const blocked = new Set<string>();
let create:(id:string, shot:ProjectTask)=>Partial<PoolWorker>;
const host:PoolHost = {
  name: id => ['1','2','3'].includes(id) ? 'Muse-'+id : undefined,
  open: async (id, shot) => {
    opened.push(id);
    return {
      inspect: async () => ({state:blocked.has(id)?'login':'ready',remaining:7,preview}),
      submit: async (_,paths) => {sent.push(id+':'+shot.prompt); expect(paths).toEqual([join(root,'frame.png')]);return {state:'sent'};},
      read: async () => ({sample:success}), collect:async()=>Buffer.concat([clip,Buffer.from(shot.id+shot.version)]),
      close:()=>{ closed.push(id); }, ...create(id,shot),
    };
  },
};
const start = () => new ProjectDesk(db,async e=>{
  events.push(e);
  const task=e.task;
  const common={ticket:task.workflow?.ticket,sha256:task.workflow?.sha256,reason:'核对镜头',standalone:true,references:task.references};
  if(e.event==='rebuild') return {...common,action:'rebuild',prompt:'从首帧向东平移，时长四秒'};
  if(e.event==='review') return task.version===2 ? {...common,action:'revise',prompt:'沿首帧水平向东平移四秒，尾帧保持不动'} : {...common,action:'accept'};
},host);
const post = (id='A1',opts:object={}) => writeFile(join(root,'tasks',id+'.json'), JSON.stringify({...base,id,output:id+'.mp4',...opts}));
const enable = (ids=['1','2','3'])=>desk.setPool(root,{members:ids,parallel:2});
const read = async(v=1)=>JSON.parse(await readFile(join(root,'results/A1.v'+v+'.json'),'utf8'));
async function scan(count=1){
  let tasks:ProjectTask[]=[];
  for(let i=0;i<count;i++){
    const [view]=(await desk.scan(async()=>{throw Error('no tabs')}, async()=>{throw Error('no tabs')})).projects;
    expect(view.errors).toEqual([]);
    tasks=view.tasks;
  }
  return tasks;
}

beforeEach(async()=>{
  root=await mkdtemp(join(tmpdir(),'muse-pool-'));
  db=openAppDatabase(':memory:');
  create=()=>({});
  opened.length=sent.length=closed.length=events.length=0;
  blocked.clear();
  desk=start();
  await desk.connect(root,cfg);
  desk.setAgents(root,{Antigravity:'test',Claude:'6dd9dd6d-e58e-4c36-91f0-a4ee91d25501'});
  await writeFile(join(root,'frame.png'),'reference');
});
afterEach(async()=>{desk.dispose();db.close();await rm(root,{recursive:true,force:true});});

const guardedSent = (accountId: string, prompt: string) => `${accountId}:${NO_PUBLIC_UPLOAD_GUARD}\n${prompt}`;

it('receives a shot with no account and no open tabs, releases each worker and archives',async()=>{
  await enable();
  await scan(2);
  expect(opened).toEqual([]);
  await post();
  const [task]=await scan(10);
  expect(sent).toEqual([guardedSent('1','向东，四秒')]);
  expect(closed).toEqual(opened);
  expect(task.submission?.account).toBe('Muse-1');
  expect(describeTask(task).label).toBe('已归档');
  expect(await readFile(join(root,task.file!))).toEqual(Buffer.concat([clip,Buffer.from('A11')]));
});

it('rebuilds only after a definite rejection, revises and releases the dependent shot',async()=>{
  create=id=>id==='1'?{read:async()=>({sample:{...preview,text:'额度不足，本次生成未启动。'}})}:{};
  await enable();
  await post();
  await post('A2',{after:'A1',prompt:'下一段'});
  const tasks=await scan(38);
  expect(sent).toEqual([
    guardedSent('1','向东，四秒'),
    guardedSent('2','从首帧向东平移，时长四秒'),
    guardedSent('3','沿首帧水平向东平移四秒，尾帧保持不动'),
    guardedSent('2','下一段'),
  ]);
  expect((await read()).workflow.phase).toBe('moved');
  expect((await read(2)).workflow.phase).toBe('revising');
  expect((await read(3)).workflow.phase).toBe('archived');
  expect(tasks.find(t=>t.id==='A2')?.workflow?.phase).toBe('archived');
  expect(events.filter(e=>e.agent==='Claude'&&e.event==='rebuild')).toHaveLength(1);
  expect(closed).toEqual(opened);
});

it('skips signed out or empty accounts before uploading, reports them and never sends an old task',async()=>{
  await post('OLD');
  await enable();
  blocked.add('1');
  create=id=>id==='2'?{inspect:async()=>({state:'quota',remaining:0,preview})}:{};
  await post();
  await scan(18);
  expect(sent).toEqual([guardedSent('3','向东，四秒')]);
  expect(events.some(e=>e.event==='login')).toBe(true);
  expect(events.some(e=>e.event==='quota')).toBe(true);
  expect(opened).toEqual(closed);
});

it('limits parallel work, persists approved membership and never replays after exit',async()=>{
  await enable();
  desk.dispose();desk=start();
  create=()=>({read:async()=>({sample:{userTurn:true}})});
  for(const id of ['A1','A2','A3']) await post(id);
  await scan(6);
  expect(sent).toHaveLength(2);
  expect(new Set(opened).size).toBe(2);
  desk.dispose();desk=start();
  const tasks=await scan(6);
  expect(sent).toHaveLength(2);
  expect(tasks.every(t=>describeTask(t).phase==='attention')).toBe(true);
  expect([...closed].sort()).toEqual([...opened].sort());
});

it('does not send to an unapproved account or a different transport',async()=>{
  await expect(enable(['bad'])).rejects.toThrow();
  await enable(['1']);
  await post('A1',{pool:'api'});
  await scan(3);
  expect(sent).toEqual([]);
  expect((await read()).submission.state).toBe('held');
});


it('does not let a later pool permission apply to a previously queued shot', async () => {
  await enable(['1']);
  await post('A1',{after:'A2'});
  await scan(2);
  await enable(['2']);
  await post('A2');
  await scan(24);
  expect(sent).toEqual([guardedSent('2','向东，四秒')]);
  expect((await read()).submission.state).toBe('held');
});

it('keeps a failed member out of the same shot even when the cooldown ends', async () => {
  const {vi}=await import('vitest');
  const now=vi.spyOn(Date,'now');
  try {
    await enable(['1']);
    create=()=>({read:async()=>({sample:{...preview,text:'额度不足，本次生成未启动。'}})});
    await post();
    await scan(7);
    now.mockReturnValue(Date.now()+720000);
    await scan(20);
    expect(sent).toHaveLength(1);
    expect((await read()).workflow.phase).toBe('no_account');
  } finally {now.mockRestore();}
});

it('limits failed downloads and never re-submits the same version',async()=>{
  let count=0;
  await enable(['1']);
  create=()=>({collect:async()=>{count++;throw Error('offline');}});
  await post();
  await scan(32);
  expect(sent).toHaveLength(1);
  expect(count).toBe(3);
  expect(closed).toEqual(opened);
  expect((await read()).submission.reason).toContain('下载');
});

it('keeps a pending decision on its original account and never grants authorization',async()=>{
  await enable(['1','2']);
  let views=0;
  create=()=>({reveal:()=>{views++;},read:async()=>({sample:{approval:{file:'clip.mp4',size:'12 MB',expires:'24 hours'}}})});
  await post();
  await scan(12);
  expect(sent).toHaveLength(1);
  expect((await read()).muse.state).toBe('needs_approval');
  expect(events.filter(e=>e.event==='needs_approval')).toHaveLength(2);
  await expect(desk.route(root,{accountName:'Muse-1',accountId:'1',url:'https://muse.ai/',label:'test',tabId:'1'},preview,true)).rejects.toThrow();
  const [task]=(await desk.scan()).projects[0].tasks;
  expect(task.sync?.label).toBe('Muse-1');
  expect(views).toBe(0);
  desk.reveal(root,task.key);
  expect(views).toBe(1);
  desk.dispose();
  expect(()=>desk.reveal(root,task.key)).toThrow();
});

it('keeps a shot’s duration, aspect ratio and resolution through review, without rewriting its source prompt',async()=>{
  await enable(['1']);
  await post('A1',{duration:4,aspect_ratio:'9:16',resolution:'1080p'});
  const [task]=await scan(11);
  expect(task.prompt).toBe(base.prompt);
  expect(task).toMatchObject({duration:4,aspect_ratio:'9:16',resolution:'1080p'});
  expect(sent).toHaveLength(1);
  for(const value of ['4 秒','9:16','1080p','[图1]',base.prompt])expect(sent[0]).toContain(value);
  expect(sent[0]).not.toContain('6 秒');
  expect(task.workflow?.phase).toBe('archived');
});

it('keeps the attachment order, renumbers each media kind, and preserves generation settings after revision',async()=>{
  const {generationPrompt}=await import('../../src/shared/generation');
  const {validateTask}=await import('../../src/main/collaboration/files');
  const {successor}=await import('../../src/main/collaboration/workflow');
  const input={...base, references:['left.png','sample.mp4','right.webp','music.wav'],duration:3,aspect_ratio:'16:9',
    resolution:'720p',prompt:'用[图1]和[图2]作为首尾帧，按[视频1]的速度移动，参考[音频1]。'};
  const task=validateTask(input as ProjectTask);
  const prompt=generationPrompt(task);
  expect(prompt).toContain('[图1] 是第 1 个附件，[视频1] 是第 2 个附件，[图2] 是第 3 个附件，[音频1] 是第 4 个附件');
  expect(prompt.endsWith(input.prompt)).toBe(true);
  expect(()=>validateTask({...task,prompt:'参考[图3]'})).toThrow('未提供的附件');
  const ticket='12345678-1234-1234-1234-123456789abc';
  const next=successor(task as ProjectTask,{action:'revise',ticket,reason:'镜头反向',prompt:'从右向左',references:['right.webp']},'');
  expect(next).toMatchObject({duration:3,aspect_ratio:'16:9',resolution:'720p',maxRevisions:0});
  expect(generationPrompt(next)).not.toContain('[图2]');
  expect(generationPrompt(next)).toContain('[图1]');
  expect(generationPrompt({...task,output:'test.png',references:[],prompt:'远山',duration:undefined,resolution:undefined})).toContain('生成一张图片');
  expect(generationPrompt({...task,pool:'api'})).toBe(input.prompt);
});

const webp=Buffer.from('UklGRhwAAABXRUJQVlA4TA8AAAAvLcAHEAcQ/Y+aBSKi/wEA','base64');
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==','base64');
const jpeg=Buffer.from('/9j/4AAQSkZJRgABAgAAAQABAAD//gAQTGF2YzYxLjE5LjEwMAD/2wBDAAgEBAQEBAUFBQUFBQYGBgYGBgYGBgYGBgYHBwcICAgHBwcGBgcHCAgICAkJCQgICAgJCQoKCgwMCwsODg4RERT/xABNAAEBAAAAAAAAAAAAAAAAAAAABgEBAQEAAAAAAAAAAAAAAAAAAAYHEAEAAAAAAAAAAAAAAAAAAAAAEQEAAAAAAAAAAAAAAAAAAAAA/8AAEQgAIAAuAwEiAAIRAAMRAP/aAAwDAQACEQMRAD8AiwEo38AAAAAAAAAB/9k=','base64');
const imageResult=(data:Buffer)=>{
  create=()=>({read:async()=>({sample:{...success,media:[{kind:'image',label:'成品'}]}}),collect:async()=>data});
};

it.each([['webp',webp],['jpeg',jpeg],['png',png]] as const)('archives a real PNG from %s and signs the delivered bytes',async(kind,data)=>{
  const {hash}=await import('../../src/main/collaboration/workflow');
  await enable(['1']);
  imageResult(data);
  await post('A1',{output:'A1.png'});
  const [task]=await scan(11);
  expect(task.workflow?.phase).toBe('archived');
  const bytes=await readFile(join(root,task.file!));
  expect(bytes.subarray(0,8)).toEqual(png.subarray(0,8));
  expect(task.workflow?.sha256).toBe(hash(bytes));
  if(kind==='png')expect(bytes).toEqual(png);
  else {
    expect([bytes.readUInt32BE(16),bytes.readUInt32BE(20)]).toEqual([46,32]);
    if(kind==='webp')expect(bytes[25]).toBe(6);
  }
});

it.each(['truncated','crc','reference','unrelated','original'])('does not accept %s as a new PNG',async failure=>{
  await enable(['1']);
  const damaged=Buffer.from(png);
  damaged[53]^=1;
  const data=failure==='crc'?damaged:failure==='truncated'?png.subarray(0,34):failure==='unrelated'?clip:webp;
  imageResult(data);
  if(failure==='reference')await writeFile(join(root,'frame.png'),webp);
  if(failure==='original'){
    await post('A0',{output:'A0.png'});
    const [a]=await scan(10);
    expect(a.workflow?.phase).toBe('archived');
  }
  await post('A1',{output:'A1.png',...(failure==='original'?{after:'A0'}:{})});
  const a=(await scan(10)).find(t=>t.id==='A1')!;
  expect(a.status).not.toBe('delivered');
  expect(a.submission?.reason).toBeTruthy();
  if(failure==='reference'||failure==='original')expect(a.submission?.reason).toContain('完全相同');
  await expect(readFile(join(root,'downloads/A1.png'))).rejects.toMatchObject({code:'ENOENT'});
});

it('upgrades an active browser recheck cooldown immediately when follow-up chat text discloses an exact recovery date',()=>{
  const now = new Date('2026-12-29T07:38:00+08:00').getTime();
  vi.useFakeTimers();
  try {
    vi.setSystemTime(now);
    // 1. Initial Japanese upgrade card (no timestamp) -> adaptive recheck
    const first = desk.recordQuotaLimit('1', {
      source: 'browser',
      errorText: '1週間の動画生成上限に達しました。さらに動画を作成するには、今すぐアップグレードしてください。',
    });
    expect(first).toBe(true);
    const s1 = desk.getGlobalPoolStatus(['1'])['1'];
    expect(s1?.state).toBe('quota');
    expect(s1?.retryAtKind).toBe('recheck');
    expect(s1?.quotaTriggeredAt).toBe(now);

    // 2. 10 seconds later (<60s debounce), follow-up assistant reply discloses 1月2日下午 -> must immediately upgrade to exact!
    vi.setSystemTime(now + 10_000);
    const upgraded = desk.recordQuotaLimit('1', {
      source: 'browser',
      errorText: [
        '1週間の動画生成上限に達しました。',
        '按这个说法推算：你那批视频是 12 月 26 日生成的，滚动满 7 天后，也就是 1 月 2 日下午起，名额会陆续腾出来。',
        '12 月 30 日晚重置的是账户周额度，和视频额度不一定同步。稳妥的时间点是 1 月 2 日下午。',
      ].join('\n'),
    });
    expect(upgraded).toBe(true);
    const s2 = desk.getGlobalPoolStatus(['1'])['1'];
    expect(s2?.state).toBe('quota');
    expect(s2?.retryAtKind).toBe('exact');
    expect(s2?.retryAt).toBe(new Date(2027, 0, 2, 14, 0, 0, 0).getTime());
    // Trigger timestamp preserved from original hit
    expect(s2?.quotaTriggeredAt).toBe(now);
  } finally {
    vi.useRealTimers();
  }
});

it.each(['Codex', 'Claude'] as const)('auto-dispatches %s background pool tasks and assigns cli review owner even when Antigravity CLI is bound', async (agentName) => {
  await enable(['1']);
  await post('M01', { agent: agentName, output: 'M01.mp4' });
  const tasks = await scan(8);
  const task = tasks.find((t) => t.id === 'M01')!;
  expect(task.agent).toBe(agentName);
  expect(task.status).toBe('delivered');
  expect(task.workflow?.phase).toBe('review');
  // Non-Antigravity task must hand off via --wait (cli) rather than Antigravity agy callback!
  expect(task.workflow?.owner).toBe('cli');
  expect(events.filter((e) => e.agent === 'Antigravity' && e.event === 'review')).toHaveLength(0);

  // Answer via CLI answer file -> archives cleanly!
  await writeFile(
    join(root, 'results', `M01.v1.${task.workflow!.ticket}.answer.json`),
    JSON.stringify({
      ticket: task.workflow!.ticket,
      action: 'accept',
      reason: `${agentName} 已核验成片通过`,
      sha256: task.workflow!.sha256,
    }),
  );
  const [archived] = await scan(2);
  expect(archived.workflow?.phase).toBe('archived');
});
