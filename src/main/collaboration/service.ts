import { createHash } from 'node:crypto';
import { AUDIO_OUTPUT_RE, museLimitKind, type ProjectTask } from '../../shared/collaboration';
import { generationSettings } from '../../shared/generation';
import { loadUploads } from '../browser/museComposer';
import type { PoolWorker } from './pool';

export function serviceUrl(raw: string) {
  let u: URL;
  try { u = new URL(raw); } catch { throw new Error('请填写兼容服务地址'); }
  const local = ['127.0.0.1','localhost','[::1]'].includes(u.hostname);
  if (u.username || u.password || u.search || u.hash || !/^\/(?:v1\/?)?$/.test(u.pathname) ||
      (u.protocol !== 'https:' && !(local && u.protocol === 'http:'))) {
    throw new Error('使用本机回环地址或 HTTPS 地址，路径为 /v1，密钥请单独填写');
  }
  return u.origin + '/v1';
}

async function bytes(response: Response, cap: number) {
  const reader = response.body?.getReader();
  if (!reader || Number(response.headers.get('content-length')) > cap) throw new Error('返回内容为空或过大');
  const parts = [];
  let size = 0;
  while (true) {
    const part = await reader.read();
    if (part.done) break;
    size += part.value.byteLength;
    if (size > cap) { await reader.cancel(); throw new Error('返回内容过大'); }
    parts.push(part.value);
  }
  return Buffer.concat(parts);
}

const validId = (id: unknown): id is string => typeof id === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(id);

// 只使用两种服务公开的 /v1 任务接口。目标地址和授权来自本机设置，项目 JSON 不能指定。
export function serviceWorker(base: string, key: string, task: ProjectTask, project = '', protocolOnly = false): PoolWorker {
  const api = serviceUrl(base);
  if (AUDIO_OUTPUT_RE.test(task.output)) {
    throw new Error('兼容 API 服务暂不支持音频成品，请改用本机账号池（pool: "accounts"）');
  }
  const controller = new AbortController();
  const video = /\.(mp4|webm)$/i.test(task.output);
  const kind = video ? 'video' : 'image';
  const path = video ? '/videos' : '/images/tasks';
  let id = task.submission?.remoteId;
  let media = '';
  const request = async (url: string, body?: object, timeout = 15000) => {
    const headers: Record<string,string> = { Authorization: 'Bearer ' + key };
    if (body) {
      headers['Content-Type'] = 'application/json';
      headers['Idempotency-Key'] = createHash('sha256').update(JSON.stringify([project,task.key])).digest('hex');
    }
    return fetch(url, { method: body ? 'POST' : 'GET', redirect: 'error', credentials:'omit',
      signal: AbortSignal.any([controller.signal,AbortSignal.timeout(timeout)]),
      headers, body: body ? JSON.stringify(body) : undefined });
  };
  const json = async (r: Response) => JSON.parse((await bytes(r, 1024 * 1024)).toString('utf8'));
  return {
    async inspect() {
      const res = await request(api+'/models');
      if ([401,403].includes(res.status)) return {state:'login',preview:null};
      if (res.status===429) return {state:'rate',preview:null};
      if (!res.ok) throw new Error('生成服务不可用');
      const models = (await json(res)).data;
      if (!Array.isArray(models) || !models.some(m=>m.id==='muse-'+kind)) throw new Error('该服务未提供请求的模型');
      return {state:'ready',preview:null};
    },
    async submit(_, files) {
      if (id) throw new Error('已提交的任务不可重发');
      let images;
      try {
        images = (await loadUploads(files)).map(f=>'data:'+f.type+';base64,'+f.data);
      } catch { return {state:'attachment'}; }
      if (protocolOnly) {
        try {
          const health = await fetch(new URL('/healthz',api), {
            credentials:'omit', redirect:'error', cache:'no-store',
            signal:AbortSignal.any([controller.signal,AbortSignal.timeout(8000)]),
          });
          const mode = health.ok && await json(health);
          if (mode?.ok !== true || mode.service !== 'muse-proxy' || mode.engine_backend !== 'protocol') {
            return {state:'protocol'};
          }
        } catch { return {state:'protocol'}; }
      }
      const square = video && task.aspect_ratio==='1:1' ? {extra:'画幅要求为 1:1 正方形'} : {};
      try {
        const res = await request(api+path,{model:'muse-'+kind,prompt:task.prompt,...generationSettings(task),...square,...(images.length ? {images} : {})},45000);
        if ([401,403].includes(res.status)) return {state:'login'};
        if (res.status===429) return {state:'rate'};
        if (!res.ok) return {state:res.status>=500?'uncertain':'blocked'};
        const data = await json(res);
        const remote = data.id ?? data.task_id;
        if (!validId(remote)) return {state:'uncertain'};
        id = remote;
        return {state:'sent',remoteId:id};
      } catch { return {state:'uncertain'}; }
    },
    async read() {
      if (!validId(id)) throw new Error('无有效任务编号');
      const res = await request(api+path+'/'+id);
      if (res.status===401 || res.status===403) return {sample:null,failure:'login'};
      if (!res.ok) throw new Error('读取生成状态失败');
      const data = await json(res);
      if ((data.id ?? data.task_id)!==id) throw new Error('任务编号不一致');
      // 视频任务状态映射移植自 lichao199208/muse2api 的 get_video_task_view
      // (4cbb627, app/muse_engine/service.py, MIT，见 resources/LICENSE.muse2api)。
      let progress = typeof data.progress === 'number' ? Math.max(0, Math.min(99, Math.floor(data.progress))) : undefined;
      if (video && data.status === 'processing') progress = Math.max(progress ?? 0, 15);
      if (['queued','processing','pending','in_progress','running'].includes(data.status)) {
        return {sample:{userTurn:true},progress};
      }
      if (data.status === 'failed') {
        const detail = String(data.error?.message ?? data.error ?? '').slice(0,600);
        const quota = !data.url && !data.result && !data.video && !data.data?.length &&
          (museLimitKind(detail)==='quota' || /^(?:video_daily_budget_exhausted|insufficient_quota)\b/i.test(detail));
        return {sample:null,failure:quota?'quota':'failed'};
      }
      if (!['completed','done','success','succeeded'].includes(data.status) || data.data?.length>1) throw new Error('未取得唯一成品');
      const refs = new Set([data.url, data.result?.url, data.video?.url, data.data?.[0]?.url].filter(Boolean));
      if (refs.size !== 1) throw new Error('未取得唯一成品');
      const [ref] = refs;
      if (typeof ref !== 'string') throw new Error('没有可用的成品地址');
      const link = new URL(ref,api+'/');
      if (link.origin !== new URL(api).origin || link.username || link.password || link.hash || link.search ||
          !/^\/v1\/media\/[a-z0-9_.-]+$/i.test(link.pathname)) throw new Error('成品地址不属于已授权的服务');
      media = link.href;
      return {progress:100,sample:{text:'生成服务已完成',options:[],expires:[],streaming:false,
        media:[{kind,label:kind==='image'?'图片':'视频'}]}};
    },
    async collect() {
      if (!media) throw new Error('未确认成品');
      const res = await request(media,undefined,60000);
      if (res.status!==200) throw new Error('无法取回成品');
      return bytes(res,128*1024*1024);
    },
    close:()=>controller.abort(),
  };
}

