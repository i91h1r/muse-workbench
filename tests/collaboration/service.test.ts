import { afterEach, beforeEach, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serviceUrl, serviceWorker } from '../../src/main/collaboration/service';
import { openAppDatabase } from '../../src/main/storage/database';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { SecretVault } from '../../src/main/storage/vault';
import type { ProjectTask } from '../../src/shared/collaboration';

let server:Server, base:string, root:string, url:string, mode:string;
const requests:string[]=[];
const image=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIW2P4z8DwHwAFAAH/F1FwBgAAAABJRU5ErkJggg==','base64');
const clip=Buffer.from('000000186674797069736f6d0000020069736f6d69736f32','hex');
let body:Record<string,unknown>;
beforeEach(async()=>{
  requests.length=0;mode='normal';
  root=await mkdtemp(join(tmpdir(),'muse-api-'));
  await writeFile(join(root,'one.png'),image);
  await writeFile(join(root,'two.mp4'),clip);
  server=createServer(async(req,res)=>{
    requests.push(req.method+' '+req.url);
    const send=(o:unknown,code=200)=>{res.writeHead(code,{'content-type':'application/json'});res.end(JSON.stringify(o));};
    if(req.url==='/healthz' && !req.headers.authorization){
      if(mode==='missing')return send({},404);
      return send({ok:true,service:'muse-proxy',engine_backend:mode==='normal'?'protocol':mode});
    }
    if(req.headers.authorization!=='Bearer unit-test')return send({error:'denied'},401);
    if(req.url==='/v1/models')return send({data:[{id:'muse-video'},{id:'muse-image'}]});
    if(req.method==='POST'){
      let data='';for await(const chunk of req)data+=chunk;
      body=JSON.parse(data);
      if(mode==='drop'){req.socket.destroy();return;}
      return send({id:'task_78',status:'queued',progress:10},req.url?.includes('images')?202:200);
    }
    if(req.url?.endsWith('/task_78')){
      if(mode==='quota')return send({id:'task_78',status:'failed',error:'Insufficient credits'});
      if(mode==='early')return send({id:'task_78',status:'processing',progress:1});
      if(mode==='conflict')return send({id:'task_78',status:'done',url,result:{url:base+'/media/another.mp4'}});
      if(mode==='progress')return send({id:'task_78',status:'processing',progress:54});
      if(mode==='bad')return send({id:'other',status:'completed',url});
      return send({id:'task_78',status:'completed',...(req.url.includes('images')?{data:[{url}]}:{result:{url}})});
    }
    if(mode==='redirect'){res.writeHead(302,{location:'/sensitive'});res.end();return;}
    res.end(req.url?.endsWith('.png')?image:clip);
  });
  server.listen(0,'127.0.0.1');await once(server,'listening');
  base='http://127.0.0.1:'+(server.address() as {port:number}).port+'/v1';
  url=base+'/media/task_78.mp4';
});
afterEach(async()=>{server.closeAllConnections();server.close();await rm(root,{recursive:true,force:true});});
const worker=(output='out.mp4',remoteId?:string)=>serviceWorker(base,'unit-test',{key:'taskkey',prompt:'本段画面',output,submission:{remoteId}} as ProjectTask);

it.each(['video','image'])('submits references, polls and collects %s with no browser',async kind=>{
  if(kind==='image')url=base+'/media/x.png';
  const w=worker(kind==='image'?'out.png':'out.mp4');
  expect((await w.inspect()).state).toBe('ready');
  expect(await w.submit(null,[join(root,'one.png'),join(root,'two.mp4')])).toMatchObject({state:'sent',remoteId:'task_78'});
  expect(body).toMatchObject({model:'muse-'+kind,prompt:'本段画面',images:['data:image/png;base64,'+image.toString('base64'),'data:video/mp4;base64,'+clip.toString('base64')]});
  mode='progress';
  expect((await w.read()).progress).toBe(54);
  mode='normal';
  const {sample}=await w.read();
  expect(Buffer.from((await w.collect(sample))!)).toEqual(kind==='image'?image:clip);
  const path=kind==='image'?'images/tasks':'videos';
  expect(requests.slice(0,4)).toEqual(['GET /v1/models','POST /v1/'+path,'GET /v1/'+path+'/task_78','GET /v1/'+path+'/task_78']);
  w.close();
});
it('never repeats a POST with unknown acceptance and only resumes a known task by ID',async()=>{
  mode='drop';
  const w=worker();
  expect((await w.submit(null,[])).state).toBe('uncertain');
  w.close();
  mode='quota';
  const resumed=worker('out.mp4','task_78');
  expect((await resumed.read()).failure).toBe('quota');
  expect(requests).toEqual(['POST /v1/videos','GET /v1/videos/task_78']);
  resumed.close();
});
it.each(['foreign','redirect','bad'])('never follows a %s response with authorization',async scenario=>{
  mode=scenario;
  const w=worker('out.mp4','task_78');
  if(mode==='foreign')url='http://localhost:42999/v1/media/video.mp4';
  await expect((async()=>w.collect((await w.read()).sample))()).rejects.toThrow();
  expect(requests.some(r=>r.includes('sensitive'))).toBe(false);
  w.close();
});
it('allows only explicit local or HTTPS services with no embedded credentials',()=>{
  expect(serviceUrl(base)).toBe(base);
  expect(serviceUrl('https://media.example.org/v1/')).toBe('https://media.example.org/v1');
  for(const raw of ['http://example.org','file:///tmp/muse','http://localhost.attacker.test','https://name:pass@example.org','https://example.org/v1?secret=1'])expect(()=>serviceUrl(raw)).toThrow();
});


it('normalizes the documented video task view and refuses conflicting files',async()=>{
  const w=worker('out.mp4','task_78');
  mode='early';
  expect((await w.read()).progress).toBe(15);
  mode='conflict';
  await expect(w.read()).rejects.toThrow();
  w.close();
});

it.each([false,true])('resumes only a bound task after restart, source replaced = %s',async replaced=>{
  const db=openAppDatabase(':memory:');
  const vault=new SecretVault({isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(v).reverse(),decryptString:b=>b.reverse().toString()});
  let pages=0;
  const start=()=>new ProjectDesk(db,async({task,event})=>event==='review'?
    {ticket:task.workflow!.ticket,action:'revise',standalone:true,reason:'方向不对',prompt:'向右，四秒',references:['one.png'],sha256:task.workflow!.sha256}:undefined,
    {name:()=>undefined,open:async()=>{pages++;throw Error('unexpected webpage');},vault});
  let desk=start();
  const scan=async(n:number)=>{
    let item:ProjectTask|undefined;
    for(let i=0;i<n;i++){
      const data=await desk.scan(undefined,async()=>{throw Error('unexpected webpage');});
      expect(JSON.stringify(data)).not.toContain('unit-test');
      expect(data.projects[0].errors).toEqual([]);
      item=data.projects[0].tasks.find(t=>t.version===1);
      await new Promise(r=>setTimeout(r,5));
    }
    return item!;
  };
  try{
    await desk.connect(root,{name:'离线',groupsDir:'',tasksDir:'tasks',resultsDir:'results',downloadsDir:'downloads'});
    desk.setAgents(root,{Antigravity:'test'});
    await desk.setPool(root,{members:[],parallel:1,services:[{id:'',name:'演练',url:base,key:'unit-test'}]});
    mode='progress';
    await writeFile(join(root,'tasks/t.json'),JSON.stringify({id:'C01',title:'向左',version:1,agent:'Antigravity',prompt:'向左，四秒',
      dispatch:'send',context:'portable',pool:'api',references:['one.png'],output:'c01.mp4',maxRevisions:replaced?1:0}));
    expect((await scan(10)).submission).toMatchObject({state:'sent',progress:54,remoteId:'task_78'});
    expect(JSON.stringify(db.prepare("SELECT * FROM settings").all())).not.toContain('unit-test');
    desk.dispose();
    if(replaced)await writeFile(join(root,'one.png'),Buffer.concat([image,Buffer.from('new')]));
    desk=start();
    mode='normal';
    const item=await scan(12);
    expect(requests.filter(s=>s.startsWith('POST'))).toHaveLength(1);
    expect(requests.filter(s=>s.endsWith('/models'))).toHaveLength(1);
    expect(pages).toEqual(0);
    expect(await readFile(join(root,'downloads/c01.mp4'))).toEqual(clip);
    expect((await readFile(join(root,'results/C01.v1.json'),'utf8'))).not.toContain('unit-test');
    expect(item.workflow?.phase).toBe(replaced?'blocked':'revise');
    if(replaced)expect(item.workflow?.reason).toContain('参考文件已变更');
  }finally{desk.dispose();db.close();}
});

it('passes explicit generation settings to the service once with the original prompt',async()=>{
  const w=serviceWorker(base,'unit-test',{key:'taskkey',prompt:'慢镜头',output:'h.mp4',duration:4,
    aspect_ratio:'9:16',resolution:'1080p'} as ProjectTask);
  try {
    await w.submit(null,[]);
    expect(body).toEqual({model:'muse-video',prompt:'慢镜头',duration:4,aspect_ratio:'9:16',resolution:'1080p'});
  }finally{w.close();}
});

it('isolates submission keys across projects and carries the square video instruction',async()=>{
  const keys:string[]=[];
  server.on('request',req=>{if(req.method==='POST')keys.push(String(req.headers['idempotency-key']));});
  for(const root of ['/a','/b','/a']) {
    const w=serviceWorker(base,'unit-test',{key:'same',prompt:'慢镜头',output:'h.mp4',aspect_ratio:'1:1'} as ProjectTask,root);
    try { await w.submit(null,[]); } finally { w.close(); }
  }
  expect(keys[0]).not.toBe(keys[1]);
  expect(keys[0]).toBe(keys[2]);
  expect(body).toMatchObject({aspect_ratio:'1:1',extra:expect.stringContaining('1:1')});
});

it.each(['cdp','local','missing','normal'])('requires protocol mode at upload for strict projects, backend %s',async backend=>{
  const w=serviceWorker(base,'unit-test',{key:'same',prompt:'慢镜头',output:'h.mp4'} as ProjectTask,root,true);
  try{
    expect((await w.inspect()).state).toBe('ready');
    mode=backend;
    expect((await w.submit(null,[join(root,'one.png')])).state).toBe(backend==='normal'?'sent':'protocol');
    expect(requests).toEqual(['GET /v1/models','GET /healthz',...(backend==='normal'?['POST /v1/videos']:[])]);
  }finally{w.close();}
});

it('never opens a page in a protocol-only project, including on bad task routing or mode change',async()=>{
  const db=openAppDatabase(':memory:');
  const vault=new SecretVault({isEncryptionAvailable:()=>true,encryptString:v=>Buffer.from(v),decryptString:b=>b.toString()});
  let pages=0;
  const desk=new ProjectDesk(db,undefined,{name:()=> 'a',open:async()=>{pages++;throw Error('no page');},vault});
  try{
    await desk.connect(root,{name:'纯协议',groupsDir:'',tasksDir:'tasks',resultsDir:'results',downloadsDir:'downloads'});
    const settings={members:[],parallel:1,protocolOnly:true,services:[{id:'',name:'演练',url:base,key:'unit-test'}]};
    await expect(desk.setPool(root,{...settings,members:['browser']})).rejects.toThrow(/纯协议/);
    await desk.setPool(root,settings);
    mode='cdp';
    for(const pool of ['accounts','api'])await writeFile(join(root,'tasks',pool+'.json'),JSON.stringify({
      id:pool,title:'片段',version:1,agent:'Antigravity',prompt:'向右',dispatch:'send',context:'portable',pool,output:pool+'.mp4'}));
    for(let n=0;n<12;n++){
      const view=(await desk.scan(undefined,async()=>{throw Error('no tabs');})).projects[0];
      expect(view.errors).toEqual([]);
      await new Promise(r=>setTimeout(r,5));
    }
    for(const pool of ['accounts','api']){
      const sub=JSON.parse(await readFile(join(root,'results',pool+'.v1.json'),'utf8')).submission;
      expect(sub.state).toBe('held');
      expect(sub.reason).toContain('纯协议');
    }
    expect(pages).toBe(0);
    expect(requests.some(r=>r.startsWith('POST'))).toBe(false);
  }finally{desk.dispose();db.close();}
});
