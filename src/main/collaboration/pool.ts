import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  outputMediaKind,
  type DeliverableMediaKind,
  type DialogueProbe,
  type MemberInfo,
  type MemberState,
  type PoolInput,
  type PoolSettings,
  type ProjectTask,
  type ProjectView,
  type PublicUpload,
  type QuotaScope,
  type SendResult,
} from '../../shared/collaboration';
import {
  computeDynamicQuotaRecovery,
  parseQuotaRetryAtFromText,
  quotaScheduleScore,
  summarizeMuseQuota,
  type AccountPoolMemberStatus,
  type MuseQuotaSnapshot,
  type QuotaLimitSource,
} from '../../shared/museQuota';
import type { SecretVault } from '../storage/vault';
import { generationPrompt } from '../../shared/generation';
import { serviceUrl, serviceWorker } from './service';

export type Inspection = {
  state: MemberState;
  preview: DialogueProbe;
  remaining?: number;
  retryAt?: number;
  errorText?: string;
  taskKind?: DeliverableMediaKind;
};
type Submission = {
  state: SendResult | 'login' | 'protocol' | 'offline';
  remoteId?: string;
  retryAt?: number;
  errorText?: string;
};
type Report = {
  sample: DialogueProbe;
  progress?: number;
  failure?: 'quota' | 'login' | 'rate' | 'region' | 'service_busy' | 'failed';
  retryAt?: number;
  errorText?: string;
  settled?: boolean;
  noMediaReply?: boolean;
};
export interface PoolAttentionEvent {
  accountId: string;
  accountName: string;
  kind: 'needs_approval' | 'awaiting_decision' | 'reply_no_media';
  summary: string;
  taskTitle: string;
}
export interface PoolWorker {
  inspect(): Promise<Inspection>;
  submit(preview: DialogueProbe, paths: string[]): Promise<Submission>;
  resume?(remoteId: string): Promise<void>;
  read(): Promise<Report>;
  collect(sample: DialogueProbe): Promise<Uint8Array | null>;
  decideApproval?(decision: 'allow_once' | 'deny', approvalId?: string): Promise<{ decided: number; remaining: number }>;
  replyOption?(option: string): Promise<Submission>;
  getPartialReply?(): { text: string; options: string[] } | null;
  reportExternalApproval?(approval: PublicUpload | null): void;
  canReveal?(): boolean;
  reveal?(): void;
  close(): void;
}
export interface PoolHost {
  name(id:string): string | undefined;
  open(id:string, task:ProjectTask): Promise<PoolWorker>;
  quotaOf?(id:string): MuseQuotaSnapshot | undefined;
  onAccountActivity?(id:string, reason: 'quota' | 'delivered'): void;
  onAttention?(event: PoolAttentionEvent): void;
  vault?: SecretVault;
}

export type Lease = {
  root:string; key:string; id:string; account:string; shot:string;
  worker?:PoolWorker; inspection?:Inspection; result?:Submission; report?:Report;
  data?:Uint8Array | null; error?:boolean; pending?:boolean; cancelled?:boolean;
  failures:number; downloads?:number; started?:number; pendingTimeoutMs?:number; sample?:string; preventRetry?:boolean;
};
type History = MemberInfo & { last?:number };
const cooldown = {login:60,quota:600,offline:60,blocked:120,rate:120,ready:0,busy:30,loading:0};
const QUOTA_PROBATION_TTL_MS = 7 * 86_400_000;
const VIDEO_QUOTA_TEXT_RE =
  /video_daily_budget_exhausted|视[频頻]|影片|動画|ビデオ|동영상|\bvideos?\b|vidéos?|vídeos?|видео/i;

export class ProductionPool {
  private history: Record<string,History>;
  private leases = new Set<Lease>();
  constructor(private db:DatabaseSync, private host?:PoolHost) {
    try {
      const parsed = JSON.parse(this.get('muse-production') || '{}');
      this.history = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    } catch {
      this.history = {};
    }
  }

  private get(key:string) {
    return this.db.prepare('SELECT value FROM settings WHERE key=?').get(key)?.value as string | undefined;
  }
  private put(key:string,value:string) {
    this.db.prepare('INSERT OR REPLACE INTO settings (key,value) VALUES (?,?)').run(key,value);
  }

  configure(input:PoolInput, before?:PoolSettings):PoolSettings {
    if (!Array.isArray(input.members) || !Number.isInteger(input.parallel) || input.parallel<1 || input.parallel>4 ||
        input.members.some(id=>typeof id!=='string' || !this.host?.name(id)) ||
        new Set(input.members).size!==input.members.length) throw new Error('请核对允许接单的账号和并发数');
    if (input.protocolOnly && (input.members.length || !input.services?.length)) {
      throw new Error('纯协议制作只使用已授权的生成服务，请取消本机账号并添加服务');
    }
    const keys = new Map<string,string>();
    const services = (input.services ?? []).map(item=>{
      const url=serviceUrl(item.url);
      const previous=before?.services?.find(s=>s.id===item.id && s.url===url);
      const id=previous?.id ?? 'api-'+randomUUID();
      const name=item.name.trim();
      if (!name || name.length>60 || /[\r\n]/.test(name)) throw new Error('请填写服务名称');
      if (item.key) {
        if (!this.host?.vault || !/^[!-~]{1,2048}$/.test(item.key)) throw new Error('请检查服务密钥');
        keys.set(id,this.host.vault.encrypt(item.key));
      } else if (!previous) throw new Error('新服务需要单独输入授权密钥');
      return {id,name,url};
    });
    if (new Set(services.map(s=>s.url)).size!==services.length || new Set(services.map(s=>s.name)).size!==services.length) {
      throw new Error('服务名称和地址不能重复');
    }
    for (const [id,key] of keys) this.put('muse-service:'+id,key);
    for (const old of before?.services ?? []) if (!services.some(s=>s.id===old.id)) {
      this.db.prepare('DELETE FROM settings WHERE key=?').run('muse-service:'+old.id);
    }
    return {members:input.members, parallel:input.parallel,services,...(input.protocolOnly && {protocolOnly:true})};
  }

  private marker(p:ProjectView,t:ProjectTask) {
    return 'muse-remote:'+createHash('sha256').update(JSON.stringify([p.root,t.key])).digest('hex');
  }
  remember(p:ProjectView,t:ProjectTask,service:string,id:string,references:string,allowed:Set<string>) {
    this.put(this.marker(p,t),JSON.stringify({service,id,references,allowed:[...allowed]}));
  }
  restore(p:ProjectView,t:ProjectTask) {
    const saved=this.get(this.marker(p,t));
    if (!saved) return;
    const {service,id,references,allowed}=JSON.parse(saved);
    const validTarget =
      t.pool === 'api'
        ? Boolean(p.pool?.services?.some(s => s.id === service))
        : Boolean(!p.pool?.protocolOnly && p.pool?.members?.includes(service));
    if (t.submission?.remoteId===id && typeof references==='string' && Array.isArray(allowed) &&
        allowed.includes(service) && validTarget) {
      return {resume:service as string,references,allowed:new Set<string>(allowed)};
    }
  }
  forget(p:ProjectView,t:ProjectTask) {
    this.db.prepare('DELETE FROM settings WHERE key=?').run(this.marker(p,t));
  }
  candidates(project:ProjectView,task:ProjectTask) {
    const cfg=project.pool;
    if (!cfg) return [];
    if (task.pool==='api') return cfg.services ?? [];
    if (cfg.protocolOnly) return [];
    return cfg.members.map(id=>({id,name:this.host?.name(id) ?? ''})).filter(a=>!!a.name);
  }

  private normalizedHistoryState(h: History | undefined, now: number): MemberInfo {
    if (!h) return { state: 'ready' };
    const activeProbation =
      h.quotaProbationAt !== undefined && now - h.quotaProbationAt < QUOTA_PROBATION_TTL_MS
        ? h.quotaProbationAt
        : undefined;
    if (h.state !== 'ready' && h.retryAt !== undefined && h.retryAt <= now) {
      return {
        state: 'ready',
        checked: h.checked,
        ...(activeProbation !== undefined
          ? {
              quotaTriggeredAt: h.quotaTriggeredAt,
              quotaHits: h.quotaHits,
              quotaSource: h.quotaSource,
              quotaScope: h.quotaScope,
              quotaProbationAt: activeProbation,
            }
          : {}),
      };
    }
    return {
      state: h.state,
      remaining: h.remaining,
      checked: h.checked,
      retryAt: h.retryAt,
      quotaTriggeredAt: h.quotaTriggeredAt,
      retryAtKind: h.retryAtKind,
      quotaHits: h.quotaHits,
      quotaSource: h.quotaSource,
      quotaScope: h.quotaScope,
      ...(h.blockedKind ? { blockedKind: h.blockedKind } : {}),
      ...(h.blockedScope ? { blockedScope: h.blockedScope } : {}),
      ...(h.blockedReason ? { blockedReason: h.blockedReason } : {}),
      ...(activeProbation !== undefined ? { quotaProbationAt: activeProbation } : {}),
    };
  }

  isInCooldown(accountId: string, now = Date.now()): boolean {
    const h = this.history[accountId];
    return Boolean(h && h.retryAt !== undefined && h.retryAt > now);
  }

  info(project:ProjectView) {
    const now = Date.now();
    const states:Record<string,MemberInfo>={};
    for (const id of [...(project.pool?.members ?? []),...(project.pool?.services??[]).map(s=>s.id)]) {
      const active=[...this.leases].find(l=>l.id===id);
      const base = this.normalizedHistoryState(this.history[id], now);
      states[id]={
        ...base,
        state:active?(active.inspection?'busy':'loading'):base.state,
        task:active?.root===project.root?active.shot:undefined,
      };
    }
    return states;
  }

  globalStatus(accountIds: string[], projectNamesByRoot?: ReadonlyMap<string, string>): Record<string, AccountPoolMemberStatus> {
    const now = Date.now();
    const states: Record<string, AccountPoolMemberStatus> = {};
    for (const id of accountIds) {
      const active = [...this.leases].find(l => l.id === id);
      const base = this.normalizedHistoryState(this.history[id], now);
      states[id] = {
        ...base,
        state: active ? (active.inspection ? 'busy' : 'loading') : base.state,
        task: active?.shot,
        projectRoot: active?.root,
        projectName: active ? projectNamesByRoot?.get(active.root) : undefined,
      };
    }
    return states;
  }

  clearCooldown(accountId: string, onlyStates?: readonly MemberState[]): boolean {
    if (
      !accountId ||
      accountId === '__proto__' ||
      accountId === 'constructor' ||
      accountId === 'prototype' ||
      !Object.prototype.hasOwnProperty.call(this.history, accountId)
    ) {
      return false;
    }
    const prev = this.history[accountId];
    if (!prev) return false;
    const matchesOnlyStates =
      !onlyStates ||
      onlyStates.includes(prev.state) ||
      (onlyStates.includes('quota') && prev.quotaProbationAt !== undefined);
    if (!matchesOnlyStates) {
      return false;
    }
    this.history[accountId] = {
      ...prev,
      state: 'ready',
      retryAt: undefined,
      remaining: undefined,
      quotaTriggeredAt: undefined,
      retryAtKind: undefined,
      quotaHits: undefined,
      quotaSource: undefined,
      quotaScope: undefined,
      quotaProbationAt: undefined,
      blockedKind: undefined,
      blockedScope: undefined,
      blockedReason: undefined,
      checked: Date.now(),
    };
    this.put('muse-production', JSON.stringify(this.history));
    return true;
  }

  /**
   * 仅在账号真正交付成品后才解除对应维度的限额观察期、退避计数或视频地区限制：
   * - 交付视频，或原限额/阻断非仅视频范围：彻底恢复健康权重
   * - 仅视频限额/视频地区限制受限时交付图片/音频：保留视频隔离，避免生图误解除视频限制
   */
  markDelivered(accountId: string, mediaKind: DeliverableMediaKind, now = Date.now()): void {
    if (
      !accountId ||
      accountId === '__proto__' ||
      accountId === 'constructor' ||
      accountId === 'prototype'
    ) {
      return;
    }
    const prev = this.history[accountId];
    if (!prev) {
      this.history[accountId] = { state: 'ready', checked: now, last: now };
      this.put('muse-production', JSON.stringify(this.history));
      return;
    }
    if (mediaKind !== 'video' && (prev.quotaScope === 'video' || prev.blockedScope === 'video')) {
      this.history[accountId] = { ...prev, checked: now, last: now };
      this.put('muse-production', JSON.stringify(this.history));
      return;
    }
    this.history[accountId] = {
      ...prev,
      state: 'ready',
      checked: now,
      last: now,
      retryAt: undefined,
      quotaTriggeredAt: undefined,
      retryAtKind: undefined,
      quotaHits: undefined,
      quotaSource: undefined,
      quotaScope: undefined,
      quotaProbationAt: undefined,
      blockedKind: undefined,
      blockedScope: undefined,
      blockedReason: undefined,
    };
    this.put('muse-production', JSON.stringify(this.history));
  }

  /**
   * 记录账号触发国家/地区功能限制（如视频生成地区受限）：
   * 持久化锁定 7 天（非 2 分钟短冷却），仅隔离视频接单、不误伤生图/配音；
   * 更换代理节点、重新登录、手动点「解除限制」或成功出视频后自动解除。
   */
  recordRegionRestriction(
    accountId: string,
    opts?: {
      taskKind?: DeliverableMediaKind;
      errorText?: string;
      nowMs?: number;
    },
  ): boolean {
    if (
      !accountId ||
      accountId === '__proto__' ||
      accountId === 'constructor' ||
      accountId === 'prototype'
    ) {
      return false;
    }
    const now = opts?.nowMs ?? Date.now();
    const prev = this.history[accountId];
    const blockedScope: QuotaScope =
      opts?.taskKind === 'image' || opts?.taskKind === 'audio'
        ? 'all'
        : opts?.taskKind === 'video' || VIDEO_QUOTA_TEXT_RE.test(opts?.errorText ?? '')
          ? 'video'
          : 'all';
    this.history[accountId] = {
      ...prev,
      state: 'blocked',
      checked: now,
      last: prev?.last,
      retryAt: now + QUOTA_PROBATION_TTL_MS,
      blockedKind: 'region',
      blockedScope,
      blockedReason: blockedScope === 'video' ? '地区限制，无法生成视频' : '当前地区受限，无法生成',
    };
    this.put('muse-production', JSON.stringify(this.history));
    return true;
  }

  /**
   * 统一记录全场景（后台制片 / 前台窗口 / 网页路由）触发的视频/额度上限：
   * - 记录精确触发时间 quotaTriggeredAt 与观察期 quotaProbationAt
   * - 按真实信号动态计算恢复/复检时间（绝不写死固定小时数）
   * - 自动区分仅视频限额（不误伤生图/配音）与全账号周额度耗尽
   */
  recordQuotaLimit(
    accountId: string,
    opts?: {
      source?: QuotaLimitSource;
      explicitRetryAtMs?: number;
      errorText?: string;
      taskKind?: DeliverableMediaKind;
      nowMs?: number;
    },
  ): boolean {
    if (
      !accountId ||
      accountId === '__proto__' ||
      accountId === 'constructor' ||
      accountId === 'prototype'
    ) {
      return false;
    }
    const now = opts?.nowMs ?? Date.now();
    const source: QuotaLimitSource = opts?.source ?? 'pool';
    const prev = this.history[accountId];

    const explicitOrParsedRetryAt =
      opts?.explicitRetryAtMs ?? parseQuotaRetryAtFromText(opts?.errorText, now);
    const upgradesToExact =
      Boolean(explicitOrParsedRetryAt) &&
      (prev?.retryAtKind !== 'exact' || prev.retryAt !== explicitOrParsedRetryAt);

    // 前台轮询每 3s 触发一次：同一账号若刚刚在冷却中且来自前台重复上报，避免重复递增命中次数；
    // 但若后续对话里首次解析出更确切的恢复时间（如从 recheck 升级为 exact），立即放行更新。
    if (
      source === 'browser' &&
      prev?.state === 'quota' &&
      prev.retryAt !== undefined &&
      prev.retryAt > now &&
      !upgradesToExact &&
      now - (prev.checked ?? 0) < 60_000
    ) {
      return false;
    }

    const quotaSnapshot = this.host?.quotaOf?.(accountId);
    const summary = quotaSnapshot ? summarizeMuseQuota(quotaSnapshot, now) : null;
    const activePrevQuota =
      prev?.state === 'quota' && prev.retryAt !== undefined && prev.retryAt > now;
    const recentQuotaStamp = prev?.quotaTriggeredAt ?? prev?.quotaProbationAt ?? 0;
    const recentHits =
      (prev?.state === 'quota' || prev?.quotaProbationAt !== undefined) &&
      recentQuotaStamp > now - QUOTA_PROBATION_TTL_MS
        ? (prev.quotaHits ?? 1)
        : 0;
    const recovery = computeDynamicQuotaRecovery({
      nowMs: now,
      explicitRetryAtMs: opts?.explicitRetryAtMs,
      errorText: opts?.errorText,
      quotaSnapshot,
      previousHits: activePrevQuota ? Math.max(0, recentHits - 1) : recentHits,
    });

    const quotaScope: QuotaScope =
      summary?.level === 'exhausted' ||
      opts?.taskKind === 'image' ||
      opts?.taskKind === 'audio' ||
      (activePrevQuota && prev?.quotaScope === 'all')
        ? 'all'
        : opts?.taskKind === 'video' || VIDEO_QUOTA_TEXT_RE.test(opts?.errorText ?? '')
          ? 'video'
          : 'all';

    this.history[accountId] = {
      ...prev,
      state: 'quota',
      checked: now,
      last: prev?.last,
      remaining: 0,
      retryAt: recovery.retryAt,
      retryAtKind: recovery.retryAtKind,
      quotaTriggeredAt: activePrevQuota && prev?.quotaTriggeredAt ? prev.quotaTriggeredAt : now,
      quotaHits: recovery.hits,
      quotaSource: source,
      quotaScope,
      quotaProbationAt: now,
    };
    this.put('muse-production', JSON.stringify(this.history));
    this.host?.onAccountActivity?.(accountId, 'quota');
    return true;
  }

  /**
   * 额度刷新完成后校准正在进行的视频额度冷却：
   * 若官方返回周额度已用尽且带未来 resetsAt，升级为官方精确恢复时间；
   * 若官方 resetsAt 早于当前退避复检时间，也收紧到 resetsAt。
   */
  reconcileQuotaSnapshot(accountId: string, snapshot: MuseQuotaSnapshot, now = Date.now()): boolean {
    if (!Object.prototype.hasOwnProperty.call(this.history, accountId)) return false;
    const prev = this.history[accountId];
    if (!prev || prev.state !== 'quota' || !prev.retryAt || prev.retryAt <= now) return false;
    if (!snapshot.success || !snapshot.subscription) return false;

    const summary = summarizeMuseQuota(snapshot, now);
    const resetMs = summary.resetAtMs;
    if (!resetMs || resetMs <= now) return false;

    if (summary.level === 'exhausted' && (prev.retryAtKind !== 'exact' || prev.quotaScope !== 'all')) {
      this.history[accountId] = {
        ...prev,
        retryAt: resetMs,
        retryAtKind: 'exact',
        quotaScope: 'all',
        checked: now,
      };
      this.put('muse-production', JSON.stringify(this.history));
      return true;
    }

    if (prev.retryAtKind === 'recheck' && resetMs < prev.retryAt) {
      this.history[accountId] = {
        ...prev,
        retryAt: resetMs,
        retryAtKind: 'exact',
        checked: now,
      };
      this.put('muse-production', JSON.stringify(this.history));
      return true;
    }
    return false;
  }

  private isBlockedByCooldown(h: History | undefined, isVideoTask: boolean, now: number): boolean {
    if (!h || h.retryAt === undefined || h.retryAt <= now) return false;
    // 仅视频限额或仅视频地区限制受限时，不阻断图片或音频任务（保留总周额度利用率）
    if (h.state === 'quota' && h.quotaScope === 'video' && !isVideoTask) return false;
    if (h.state === 'blocked' && h.blockedScope === 'video' && !isVideoTask) return false;
    return true;
  }

  private probationRank(h: History | undefined, isVideoTask: boolean, now: number): number {
    if (!h?.quotaProbationAt || now - h.quotaProbationAt >= QUOTA_PROBATION_TTL_MS) return 0;
    if (h.quotaScope === 'video' && !isVideoTask) return 0;
    return 1;
  }

  available(project:ProjectView,t:ProjectTask,allowed:Set<string>) {
    const now = Date.now();
    const isVideoTask = outputMediaKind(t.output) === 'video';
    const base = this.candidates(project,t).filter(
      m => allowed.has(m.id) && !this.isBlockedByCooldown(this.history[m.id], isVideoTask, now),
    );
    if (t.pool === 'api' || !this.host?.quotaOf) {
      return base.sort((a,b)=>
        (this.probationRank(this.history[a.id], isVideoTask, now) - this.probationRank(this.history[b.id], isVideoTask, now)) ||
        ((this.history[a.id]?.last ?? 0) - (this.history[b.id]?.last ?? 0)),
      );
    }
    const scored = base.map((m) => ({
      member: m,
      probation: this.probationRank(this.history[m.id], isVideoTask, now),
      score: quotaScheduleScore(this.host!.quotaOf!(m.id), now),
      last: this.history[m.id]?.last ?? 0,
    }));
    const usable = scored.filter((item) => !item.score.definitivelyUnavailable);
    return usable
      .sort((a, b) =>
        (a.probation - b.probation) ||
        (a.score.tier - b.score.tier) ||
        (b.score.sortRemaining - a.score.sortRemaining) ||
        (a.last - b.last),
      )
      .map((item) => item.member);
  }

  update(l:Lease,state:MemberState,info?:Inspection) {
    if (state === 'quota') {
      this.recordQuotaLimit(l.id, {
        source: 'pool',
        explicitRetryAtMs: info?.retryAt,
        errorText: info?.errorText,
        taskKind: info?.taskKind,
      });
      return;
    }
    const now=Date.now();
    const old=this.history[l.id];
    // 生图/配音任务在视频限额或视频地区限制期间执行 inspect() 时，不可覆盖正在生效的视频隔离状态
    if (
      state === 'ready' &&
      old?.retryAt !== undefined &&
      old.retryAt > now &&
      ((old.state === 'quota' && old.quotaScope === 'video') ||
        (old.state === 'blocked' && old.blockedScope === 'video'))
    ) {
      this.history[l.id] = {
        ...old,
        checked: now,
        last: now,
        remaining: info?.remaining ?? old.remaining,
      };
      this.put('muse-production', JSON.stringify(this.history));
      return;
    }
    const keepProbation =
      old?.quotaProbationAt !== undefined && now - old.quotaProbationAt < QUOTA_PROBATION_TTL_MS;
    this.history[l.id]={
      state,
      checked:now,
      last:state==='ready'?now:old?.last,
      remaining:info?.remaining,
      retryAt:cooldown[state]?info?.retryAt ?? now+cooldown[state]*1000:undefined,
      ...(keepProbation
        ? {
            quotaTriggeredAt: old?.quotaTriggeredAt,
            quotaHits: old?.quotaHits,
            quotaSource: old?.quotaSource,
            quotaScope: old?.quotaScope,
            quotaProbationAt: old?.quotaProbationAt,
          }
        : {}),
    };
    this.put('muse-production',JSON.stringify(this.history));
  }

  acquire(project:ProjectView,t:ProjectTask,exclude:Set<string>,allowed:Set<string>,resume?:string) {
    const used=[...this.leases];
    if (!project.pool || !this.host || used.filter(l=>l.root===project.root).length>=project.pool.parallel) return;
    // 断点续追只读订阅已发出的任务、不消耗新额度，不受提交后产生的冷却/限额状态阻断
    const selected = resume
      ? this.candidates(project,t).find(a=>a.id===resume && allowed.has(a.id) && !exclude.has(a.id) &&
          (t.pool==='api' || !used.some(l=>l.id===a.id)))
      : this.available(project,t,allowed).find(a=>!exclude.has(a.id) &&
          (t.pool==='api' || !used.some(l=>l.id===a.id)));
    if (!selected) return;
    const lease:Lease={root:project.root,key:t.key,id:selected.id,account:selected.name,shot:t.id+' v'+t.version,failures:0};
    this.leases.add(lease);
    this.run(lease,async()=>{
      const service=project.pool?.services?.find(s=>s.id===lease.id);
      let worker:PoolWorker;
      if (t.pool==='api') {
        const key=this.get('muse-service:'+lease.id);
        const secret=key && this.host?.vault?.decrypt(key);
        if (!service || !secret || !secret.ok) throw new Error('无法读取服务设置');
        worker=serviceWorker(service.url,secret.value,t,project.root,project.pool?.protocolOnly);
      } else worker=await this.host!.open(lease.id,{...t,prompt:generationPrompt(t)});
      if (lease.cancelled) {worker.close();return;}
      lease.worker=worker;
      if (resume && t.pool === 'accounts') {
        if (!t.submission?.remoteId || !worker.resume) {
          throw new Error('原通道不支持断点续接，请核对原任务');
        }
        await worker.resume(t.submission.remoteId);
        if (lease.cancelled) {worker.close();return;}
        lease.inspection={state:'ready',preview:null};
        lease.result={state:'sent',remoteId:t.submission.remoteId};
      } else {
        lease.inspection=resume?{state:'ready',preview:null}:await worker.inspect();
      }
    });
    return lease;
  }

  /** 将已成功发送后续选项的原生协议 Worker 挂载回活跃租约池，无缝恢复出片跟踪 */
  attach(project: ProjectView, t: ProjectTask, accountId: string, accountName: string, worker: PoolWorker): Lease {
    const lease: Lease = {
      root: project.root,
      key: t.key,
      id: accountId,
      account: accountName,
      shot: `${t.id} v${t.version}`,
      worker,
      inspection: { state: 'ready', preview: null },
      result: { state: 'sent' },
      failures: 0,
    };
    this.leases.add(lease);
    return lease;
  }

  // 慢速上传、页面加载和下载均在轮询以外执行。只有主进程的串行收件队列写回执。
  run(lease:Lease,action:()=>Promise<void>, timeoutMs = 90000) {
    lease.started=Date.now();
    lease.pendingTimeoutMs=timeoutMs;
    lease.pending=true;
    lease.error=false;
    void action().catch(()=>{lease.error=true;}).finally(()=>{lease.pending=false;});
  }
  release(lease:Lease) {
    lease.cancelled=true;
    lease.worker?.close();
    this.leases.delete(lease);
  }
  stop(root?:string,keys?:Set<string>) {
    for (const l of this.leases) if ((!root || l.root===root) && !keys?.has(l.key)) this.release(l);
  }
  releaseAccount(id:string) {
    for (const l of this.leases) if (l.id===id) this.release(l);
    if (Object.prototype.hasOwnProperty.call(this.history, id)) {
      delete this.history[id];
      this.put('muse-production', JSON.stringify(this.history));
    }
  }
  occupied(id:string) { return [...this.leases].some(l=>l.id===id); }
  reportBrowserApproval(accountId: string, approval: PublicUpload | null): boolean {
    let notified = false;
    for (const l of this.leases) {
      if (l.id === accountId && !l.cancelled && l.worker?.reportExternalApproval) {
        l.worker.reportExternalApproval(approval);
        notified = true;
      }
    }
    return notified;
  }
  inUse(root:string) { return [...this.leases].some(l=>l.root===root); }
}

