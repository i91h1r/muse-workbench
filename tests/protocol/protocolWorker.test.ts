import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  hasMuseNonDeliveryFailureCue,
  isMuseServiceBusyText,
  type ProjectTask,
} from '../../src/shared/collaboration';
import type { PoolWorker } from '../../src/main/collaboration/pool';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { openAppDatabase } from '../../src/main/storage/database';
import {
  MuseCvmUnsupportedError,
  MuseProtocolAuthError,
  MuseProtocolError,
  MuseProtocolRateLimitError,
} from '../../src/main/protocol/noiseClient';
import {
  createNativeProtocolWorker,
  extractGeneratedMediaCandidates,
  isPreGenerationStatusText,
  sanitizeProtocolSampleText,
  type ProtocolClientLike,
} from '../../src/main/protocol/protocolWorker';
import { parseAgentDecisionJson } from '../../src/main/collaboration/agents';
import { detectMediaFromMagicBytes } from '../../src/main/downloads/pageMediaScanner';
import { asJpeg } from '../../src/main/collaboration/png';
import { confirmedServiceBusyFailure, nextDialogue } from '../../src/main/collaboration/dialogue';
import { describeTask } from '../../src/shared/taskProgress';

function makeTask(overrides: Partial<ProjectTask> = {}): ProjectTask {
  return {
    id: 'S03',
    version: 1,
    agent: 'Antigravity',
    title: '海边长镜头',
    prompt: '制作 6 秒海边推镜视频',
    account: '',
    references: [],
    output: 'S03.mp4',
    dispatch: 'send',
    context: 'portable',
    pool: 'accounts',
    key: 'ep03/S03.v1/deadbeef',
    group: 'ep03',
    source: 'tasks/S03.json',
    status: 'pending',
    updatedAt: new Date().toISOString(),
    missing: [],
    ...overrides,
  };
}

class FakeProtocolClient implements ProtocolClientLike {
  capabilities: string[] = ['video_file_ref_ingest'];
  events: Array<Record<string, unknown>> = [];
  uploadedFiles: Array<{ filename: string; mime: string; size: number }> = [];
  streamPayloads: Array<Record<string, unknown>> = [];
  downloadData = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]);
  connectError: Error | null = null;
  streamStatus = 200;
  streamBody = '{"status":"ok"}';
  closed = false;
  listPendingApprovalsResult?: ProtocolClientLike['listPendingApprovalsResult'];
  listPendingApprovals?: ProtocolClientLike['listPendingApprovals'];
  decideApproval?: ProtocolClientLike['decideApproval'];

  async connect(): Promise<void> {
    if (this.connectError) throw this.connectError;
  }
  async subscribe(): Promise<void> {}
  async request(_method: string, reqPath: string, body?: object): Promise<{ status: number; body: Buffer }> {
    if (reqPath === '/chat/stream') {
      this.streamPayloads.push((body ?? {}) as Record<string, unknown>);
      return { status: this.streamStatus, body: Buffer.from(this.streamBody, 'utf8') };
    }
    return { status: 200, body: Buffer.from('{}') };
  }
  drainEvents(): Array<Record<string, unknown>> {
    const out = this.events.splice(0, this.events.length);
    return out;
  }
  async uploadFileRef(data: Buffer, mime: string, filename: string) {
    this.uploadedFiles.push({ filename, mime, size: data.length });
    return { type: 'file_ref' as const, mime_type: mime, path: `workspace/user/files/${filename}`, filename };
  }
  async downloadBytes(
    _resourcePath: string,
    _maxBytes?: number,
    _startOffset?: number,
    _onChunk?: (chunk: Buffer, nextOffset: number) => void,
  ): Promise<Uint8Array> {
    return this.downloadData;
  }
  isClosed(): boolean {
    return this.closed;
  }
  getDisconnectError(): Error | null {
    return null;
  }
  close(): void {
    this.closed = true;
  }
}

describe('NativeProtocolWorker PoolWorker adapter', () => {
  it('extracts generated sandbox media while ignoring user uploaded workspace/user paths', () => {
    const found = extractGeneratedMediaCandidates({
      resources: [
        { path: 'sandbox://workspace/user/files/start.png', mime: 'image/png' },
        { path: 'sandbox://workspace/outputs/shot_03.mp4', mime_type: 'video/mp4', width: 1280, height: 720 },
      ],
    });
    expect(found).toHaveLength(1);
    expect(found[0]?.path).toBe('sandbox://workspace/outputs/shot_03.mp4');
    expect(found[0]?.kind).toBe('video');
  });

  it('completes inspect -> submit -> read -> collect via pure protocol and downloads generated MP4 bytes', async () => {
    const fake = new FakeProtocolClient();
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-proto-worker-'));
    // Valid 1x1 PNG file
    const pngPath = path.join(tmpDir, 'start.png');
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    await fs.writeFile(pngPath, tinyPng);

    try {
      const worker = createNativeProtocolWorker({
        task: makeTask({ references: ['start.png'] }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'valid-sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'en-US',
        clientFactory: () => fake,
      });

      const insp = await worker.inspect();
      expect(insp.state).toBe('ready');

      const sub = await worker.submit(null, [pngPath]);
      expect(sub.state).toBe('sent');
      const sentNodeId = String(fake.streamPayloads[0]?.node_id ?? '');
      expect(sentNodeId.length).toBeGreaterThan(8);

      // While streaming
      fake.events.push({
        seq: 1,
        event: 'delta.text_append',
        payload: { chat_context: { device_id: sentNodeId }, text: '正在渲染视频...' },
      });
      const r1 = await worker.read();
      expect(r1.sample).toEqual({ userTurn: true });
      expect(r1.progress).toBeGreaterThanOrEqual(15);

      // Final presentation + message_done
      fake.events.push({
        seq: 2,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: sentNodeId },
          resources: [{ path: 'sandbox://workspace/out/final.mp4', mime: 'video/mp4' }],
        },
      });
      fake.events.push({
        seq: 3,
        event: 'delta.message_done',
        payload: { chat_context: { device_id: sentNodeId }, status: 'completed' },
      });
      const r2 = await worker.read();
      expect(r2.progress).toBe(100);
      expect(r2.sample && 'media' in r2.sample ? r2.sample.media : []).toEqual([
        { kind: 'video', label: '视频' },
      ]);

      const bytes = await worker.collect(r2.sample);
      expect(bytes).toEqual(fake.downloadData);
      worker.close();
      expect(fake.closed).toBe(true);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports quota failure immediately when Muse replies with video_daily_budget_exhausted / 7-day limit', async () => {
    const fake = new FakeProtocolClient();
    const worker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 'valid-sess' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'en-US',
      clientFactory: () => fake,
    });

    await worker.inspect();
    await worker.submit(null, []);
    const sentNodeId = String(fake.streamPayloads[0]?.node_id ?? '');

    fake.events.push({
      seq: 1,
      event: 'delta.text_append',
      payload: {
        chat_context: { device_id: sentNodeId },
        text: 'video_daily_budget_exhausted — Your video limit for the last 7 days has been reached.',
      },
    });
    fake.events.push({
      seq: 2,
      event: 'delta.message_done',
      payload: { chat_context: { device_id: sentNodeId }, status: 'completed' },
    });

    const report = await worker.read();
    expect(report.failure).toBe('quota');
    worker.close();
  });

  it('seamlessly falls back to hidden webpage worker when Confidential VM is encountered', async () => {
    const fake = new FakeProtocolClient();
    fake.connectError = new MuseCvmUnsupportedError('CVM not supported');

    const fallback: PoolWorker = {
      inspect: vi.fn(async () => ({ state: 'ready' as const, preview: null })),
      submit: vi.fn(async () => ({ state: 'sent' as const })),
      read: vi.fn(async () => ({ sample: { userTurn: true as const } })),
      collect: vi.fn(async () => new Uint8Array([1, 2, 3])),
      close: vi.fn(),
    };

    const worker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 'valid-sess' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'en-US',
      clientFactory: () => fake,
      openFallbackPage: async () => fallback,
    });

    expect((await worker.inspect()).state).toBe('ready');
    expect((await worker.submit(null, [])).state).toBe('sent');
    await worker.read();
    expect(await worker.collect(null)).toEqual(new Uint8Array([1, 2, 3]));
    worker.close();

    expect(fallback.inspect).toHaveBeenCalledTimes(1);
    expect(fallback.submit).toHaveBeenCalledTimes(1);
    expect(fallback.close).toHaveBeenCalledTimes(1);
  });

  it('returns login state cleanly when session cookies are missing or rejected with 401', async () => {
    const fake = new FakeProtocolClient();
    fake.connectError = new MuseProtocolAuthError('401');

    const workerMissing = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: {}, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'en-US',
      clientFactory: () => fake,
    });
    expect((await workerMissing.inspect()).state).toBe('login');

    const worker401 = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 'expired' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'en-US',
      clientFactory: () => fake,
    });
    expect((await worker401.inspect()).state).toBe('login');
  });

  it('executes full automatic pipeline: submit -> quota exhaust -> rebuild -> failover backup -> revise -> accept & archive', async () => {
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-full-auto-'));
    const db = openAppDatabase(':memory:');

    const names: Record<string, string> = { 'acc-a': 'Muse-A', 'acc-b': 'Muse-B' };
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom\x00\x00\x02\x00isommp41', 'latin1'),
    ]);

    const usedAccounts: string[] = [];
    const agentEvents: string[] = [];
    let reviewCount = 0;

    const desk = new ProjectDesk(
      db,
      async ({ event, task }) => {
        agentEvents.push(`${event}:${task.id}.v${task.version}`);
        if (event === 'rebuild') {
          return {
            ticket: task.workflow!.ticket,
            action: 'rebuild',
            reason: '原账号 7 天视频额度用尽，已重建独立上下文准备切备用账号',
            standalone: true,
            prompt: '重建版：用 start.png 生成 6 秒海边推镜视频',
            references: ['start.png'],
          };
        }
        if (event === 'review') {
          reviewCount += 1;
          if (reviewCount === 1) {
            return {
              ticket: task.workflow!.ticket,
              action: 'revise',
              sha256: task.workflow!.sha256,
              reason: '镜头推进稍快，请放缓并加强海浪细节',
              standalone: true,
              prompt: '返修版：以 start.png 缓慢推进，强调海浪细节',
              references: ['start.png'],
            };
          }
          return {
            ticket: task.workflow!.ticket,
            action: 'accept',
            sha256: task.workflow!.sha256,
            reason: '画面与节奏符合分镜要求，通过归档',
          };
        }
        return undefined;
      },
      {
        name: (id) => names[id],
        open: async (accountId, task) => {
          usedAccounts.push(`${accountId}:v${task.version}`);
          const fake = new FakeProtocolClient();
          fake.downloadData = new Uint8Array(Buffer.concat([fakeMp4, Buffer.from(`-v${task.version}`)]));
          let emitted = false;
          const origDrain = fake.drainEvents.bind(fake);
          fake.drainEvents = () => {
            if (!emitted && fake.streamPayloads.length > 0) {
              emitted = true;
              const nid = String(fake.streamPayloads[0]?.node_id ?? '');
              if (accountId === 'acc-a') {
                fake.events.push(
                  {
                    seq: 1,
                    event: 'delta.text_append',
                    payload: {
                      chat_context: { device_id: nid },
                      text: 'video_daily_budget_exhausted — Your video limit for the last 7 days has been reached.',
                    },
                  },
                  {
                    seq: 2,
                    event: 'delta.message_done',
                    payload: { chat_context: { device_id: nid }, status: 'completed' },
                  },
                );
              } else {
                fake.events.push(
                  {
                    seq: 1,
                    event: 'delta.presentation',
                    payload: {
                      chat_context: { device_id: nid },
                      resources: [{ path: `sandbox://workspace/out/shot_v${task.version}.mp4`, mime: 'video/mp4' }],
                    },
                  },
                  {
                    seq: 2,
                    event: 'delta.message_done',
                    payload: { chat_context: { device_id: nid }, status: 'completed' },
                  },
                );
              }
            }
            return origDrain();
          };
          return createNativeProtocolWorker({
            task,
            loadCookies: async () => ({ cookies: { hatch_sess: `sess-${accountId}` }, cookiesExp: {} }),
            saveCookies: async () => {},
            resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
            userAgent: 'TestUA',
            acceptLanguage: 'zh-CN',
            clientFactory: () => fake,
          });
        },
      },
    );

    try {
      await desk.connect(tmpRoot, {
        name: '第03期测试',
        groupsDir: 'episodes',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-a', 'acc-b'], parallel: 1 });
      desk.setAgents(tmpRoot, { Antigravity: 'conv-ep03-prod' });

      const epDir = path.join(tmpRoot, 'episodes', 'ep03');
      await fs.mkdir(path.join(epDir, 'tasks'), { recursive: true });
      await fs.mkdir(path.join(epDir, 'results'), { recursive: true });
      await fs.mkdir(path.join(epDir, 'downloads'), { recursive: true });
      await fs.writeFile(path.join(epDir, 'start.png'), tinyPng);
      await fs.writeFile(
        path.join(epDir, 'tasks', 'S03-v1.json'),
        JSON.stringify({
          id: 'S03',
          version: 1,
          agent: 'Antigravity',
          title: '海边长镜头',
          dispatch: 'send',
          context: 'portable',
          pool: 'accounts',
          maxRevisions: 1,
          prompt: '用 start.png 生成 6 秒海边推镜视频',
          references: ['start.png'],
          output: 'S03.mp4',
        }),
      );

      const runTick = () =>
        desk.scan(
          async () => null,
          async () => 'missing',
        );

      let finalView = (await runTick()).projects[0]!;
      for (let i = 0; i < 80; i++) {
        await new Promise((r) => setTimeout(r, 15));
        finalView = (await runTick()).projects[0]!;
        const v3 = finalView.tasks.find((t) => t.id === 'S03' && t.version === 3);
        if (v3?.workflow?.phase === 'archived') break;
      }

      const v1 = finalView.tasks.find((t) => t.id === 'S03' && t.version === 1);
      const v2 = finalView.tasks.find((t) => t.id === 'S03' && t.version === 2);
      const v3 = finalView.tasks.find((t) => t.id === 'S03' && t.version === 3);

      // 1) v1 hit quota on acc-a -> rebuilt to v2
      expect(v1?.submission?.account).toBe('Muse-A');
      expect(v1?.workflow?.phase).toBe('moved');
      expect(v1?.workflow?.next).toBe(2);
      // 2) acc-a enters dynamic quota cooldown with trigger timestamp (no hardcoded 6h fake reset)
      expect(finalView.members?.['acc-a']?.state).toBe('quota');
      expect(finalView.members?.['acc-a']?.retryAtKind).toBe('recheck');
      expect(finalView.members?.['acc-a']?.quotaTriggeredAt).toBeGreaterThan(0);
      expect((finalView.members?.['acc-a']?.retryAt ?? 0) - Date.now()).toBeGreaterThan(20 * 60 * 1000);
      // 3) v2 automatically switched to acc-b -> generated -> reviewed -> revised to v3
      expect(v2?.submission?.account).toBe('Muse-B');
      expect(v2?.workflow?.phase).toBe('revising');
      expect(v2?.workflow?.next).toBe(3);
      // 4) v3 regenerated on acc-b -> reviewed -> accepted & archived with file on disk!
      expect(v3?.submission?.account).toBe('Muse-B');
      expect(v3?.workflow?.phase).toBe('archived');
      expect(v3?.file).toBeTruthy();
      const archivedFile = await fs.stat(path.join(epDir, v3!.file!));
      expect(archivedFile.size).toBe(fakeMp4.length + 3);

      expect(usedAccounts).toEqual(['acc-a:v1', 'acc-b:v2', 'acc-b:v3']);
      expect(agentEvents).toEqual(
        expect.arrayContaining(['rebuild:S03.v1', 'review:S03.v2', 'review:S03.v3']),
      );
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('ignores historical replayed presentations from earlier chats and waits through pre-generation status bubbles', async () => {
    expect(isPreGenerationStatusText('正在为您生成 6 秒海边视频，请稍候...')).toBe(true);
    expect(isPreGenerationStatusText('抱歉，该请求无法生成')).toBe(false);

    const fake = new FakeProtocolClient();
    const downloadedPaths: string[] = [];
    fake.downloadBytes = async (p: string) => {
      downloadedPaths.push(p);
      return fake.downloadData;
    };

    // Replayed historical video arriving immediately after subscribe (BEFORE submit!)
    fake.events.push({
      seq: 1,
      event: 'delta.presentation',
      payload: {
        resources: [{ path: 'sandbox://workspace/out/yesterday_old.mp4', mime: 'video/mp4' }],
      },
    });

    const worker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 'valid-sess' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => fake,
    });

    await worker.inspect();
    await worker.submit(null, []);
    const sentNodeId = String(fake.streamPayloads[0]?.node_id ?? '');

    // Even if server re-emits the old path after submit, baselinePaths must reject it
    fake.events.push(
      {
        seq: 2,
        event: 'delta.presentation',
        payload: {
          resources: [{ path: 'sandbox://workspace/out/yesterday_old.mp4', mime: 'video/mp4' }],
        },
      },
      {
        seq: 3,
        event: 'delta.text_append',
        payload: { chat_context: { device_id: sentNodeId }, text: '正在为您生成视频，请稍候...' },
      },
      {
        seq: 4,
        event: 'delta.message_done',
        payload: { chat_context: { device_id: sentNodeId }, status: 'completed' },
      },
    );

    const waiting = await worker.read();
    expect(waiting.failure).toBeUndefined();
    expect(waiting.sample).toEqual({ userTurn: true });

    // Now the real fresh video arrives
    fake.events.push({
      seq: 5,
      event: 'delta.presentation',
      payload: {
        resources: [{ path: 'sandbox://workspace/out/today_fresh.mp4', mime: 'video/mp4' }],
      },
    });
    const ready = await worker.read();
    expect(ready.progress).toBe(100);
    await worker.collect(ready.sample);
    expect(downloadedPaths).toEqual(['sandbox://workspace/out/today_fresh.mp4']);
    worker.close();
  });

  it('freezes sanitized sample even when Muse text contains URLs/tokens or late text deltas arrive', async () => {
    const fake = new FakeProtocolClient();
    const worker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 'valid-sess' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => fake,
    });

    await worker.inspect();
    await worker.submit(null, []);
    const sentNodeId = String(fake.streamPayloads[0]?.node_id ?? '');

    fake.events.push(
      {
        seq: 1,
        event: 'delta.text_append',
        payload: {
          chat_context: { device_id: sentNodeId },
          text: '已生成完成，查看 https://muse.ai/demo 及密码 token 演示。',
        },
      },
      {
        seq: 2,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: sentNodeId },
          resources: [{ path: 'sandbox://workspace/out/safe.mp4', mime: 'video/mp4' }],
        },
      },
    );

    const first = await worker.read();
    // Late trailing text delta must NOT mutate settledSample between ProjectDesk's two stability polls
    fake.events.push({
      seq: 3,
      event: 'delta.text_append',
      payload: { chat_context: { device_id: sentNodeId }, text: '额外尾注' },
    });
    const second = await worker.read();

    expect(second.sample).toEqual(first.sample);
    expect(sanitizeProtocolSampleText('https://example.com 密码')).not.toMatch(/https?:\/\/|密码/);
    // Must pass ProjectDesk's strict dialogue validator without throwing
    expect(() => nextDialogue(undefined, first.sample, 'muse')).not.toThrow();
    expect(() => worker.reveal?.()).toThrow(/纯协议/);
    worker.close();
  });

  it('detects quota from delta.message_done transcript, HTTP 429 quota body, and hard generation timeout', async () => {
    // Case A: transcript-only quota text (no delta.text_append)
    const fakeA = new FakeProtocolClient();
    const workerA = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => fakeA,
    });
    await workerA.inspect();
    await workerA.submit(null, []);
    const nidA = String(fakeA.streamPayloads[0]?.node_id ?? '');
    fakeA.events.push({
      seq: 1,
      event: 'delta.message_done',
      payload: {
        chat_context: { device_id: nidA },
        status: 'completed',
        transcript: {
          messages: [
            {
              role: 'assistant',
              content: [{ type: 'text', text: 'Your video limit for the past 7 days has been reached.' }],
            },
          ],
        },
      },
    });
    const repA = await workerA.read();
    expect(repA.failure).toBe('quota');
    // Rolling 7-day text without explicit recovery timestamp does NOT fabricate a hardcoded 6h retryAt
    expect(repA.retryAt).toBeUndefined();
    expect(repA.errorText).toContain('past 7 days');
    workerA.close();

    // Case B: HTTP 429 on /chat/stream whose body carries video_daily_budget_exhausted
    const fakeB = new FakeProtocolClient();
    fakeB.streamStatus = 429;
    fakeB.streamBody = JSON.stringify({ error: 'video_daily_budget_exhausted' });
    const workerB = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => fakeB,
    });
    await workerB.inspect();
    const subB = await workerB.submit(null, []);
    expect(subB.state).toBe('quota');
    expect(subB.retryAt).toBeUndefined();
    expect(subB.errorText).toContain('video_daily_budget_exhausted');
    workerB.close();

    // Case C: Silent backend drop never emitting message_done hits hard generation ceiling
    const fakeC = new FakeProtocolClient();
    const workerC = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      maxGenerationMs: 15,
      clientFactory: () => fakeC,
    });
    await workerC.inspect();
    await workerC.submit(null, []);
    await new Promise((r) => setTimeout(r, 25));
    const repC = await workerC.read();
    expect(repC.failure).toBe('failed');
    workerC.close();

    // Case D: parseAgentDecisionJson handles direct, fenced, and prose-wrapped JSON
    expect(parseAgentDecisionJson('{"action":"accept","ticket":"t1"}')).toEqual({
      action: 'accept',
      ticket: 't1',
    });
    expect(
      parseAgentDecisionJson('已核对完毕：\n```json\n{"action":"revise","ticket":"t2"}\n```'),
    ).toEqual({ action: 'revise', ticket: 't2' });
    expect(
      parseAgentDecisionJson('我检查了 preview.jpg，画面无问题，返回如下：\n{"action":"accept","ticket":"t3","reason":"通过"}'),
    ).toEqual({ action: 'accept', ticket: 't3', reason: '通过' });
  });

  it('runs real scripts/muse.mjs CLI end-to-end against ProjectDesk + NativeProtocolWorker (cli owner exit 4 -> respond -> failover -> accept -> archived)', async () => {
    const cliPath = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-cli-e2e-'));
    const db = openAppDatabase(':memory:');

    const runCli = (...args: string[]) =>
      new Promise<{ code: number; json: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, [cliPath, 'task', ...args, '--root', tmpRoot], { timeout: 15_000 }, (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          try {
            resolve({ code: Number((err as NodeJS.ErrnoException | null)?.code ?? 0), json: JSON.parse(stdout) });
          } catch (parseErr) {
            reject(parseErr);
          }
        });
      });

    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8cfc000000301010018dd8db00000000049454e44ae426082',
      'hex',
    );
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom\x00\x00\x02\x00isommp41', 'latin1'),
    ]);

    const names: Record<string, string> = { 'acc-a': 'Muse-A', 'acc-b': 'Muse-B' };
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => names[id],
      open: async (accountId, task) => {
        const fake = new FakeProtocolClient();
        fake.downloadData = new Uint8Array(Buffer.concat([fakeMp4, Buffer.from(`-${accountId}-v${task.version}`)]));
        let emitted = false;
        const origDrain = fake.drainEvents.bind(fake);
        fake.drainEvents = () => {
          if (!emitted && fake.streamPayloads.length > 0) {
            emitted = true;
            const nid = String(fake.streamPayloads[0]?.node_id ?? '');
            if (accountId === 'acc-a') {
              fake.events.push(
                {
                  seq: 1,
                  event: 'delta.message_done',
                  payload: {
                    chat_context: { device_id: nid },
                    status: 'completed',
                    transcript: {
                      messages: [
                        {
                          role: 'assistant',
                          content: [{ type: 'text', text: 'video_daily_budget_exhausted' }],
                        },
                      ],
                    },
                  },
                },
              );
            } else {
              fake.events.push(
                {
                  seq: 1,
                  event: 'delta.presentation',
                  payload: {
                    chat_context: { device_id: nid },
                    resources: [{ path: `sandbox://workspace/out/clip_v${task.version}.mp4`, mime: 'video/mp4' }],
                  },
                },
                {
                  seq: 2,
                  event: 'delta.message_done',
                  payload: { chat_context: { device_id: nid }, status: 'completed' },
                },
              );
            }
          }
          return origDrain();
        };
        return createNativeProtocolWorker({
          task,
          loadCookies: async () => ({ cookies: { hatch_sess: `s-${accountId}` }, cookiesExp: {} }),
          saveCookies: async () => {},
          resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
          userAgent: 'TestUA',
          acceptLanguage: 'zh-CN',
          clientFactory: () => fake,
        });
      },
    });

    // Background 30ms scan loop simulating Electron main process timer
    let polling = true;
    const loop = (async () => {
      while (polling) {
        await desk.scan(async () => null, async () => 'missing').catch(() => {});
        await new Promise((r) => setTimeout(r, 30));
      }
    })();

    try {
      await desk.connect(tmpRoot, {
        name: '第03期实测',
        groupsDir: 'episodes',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      // Do NOT bind Antigravity agent -> CLI owner mode (exit 4 -> task respond)
      await desk.setPool(tmpRoot, { members: ['acc-a', 'acc-b'], parallel: 1 });

      const epDir = path.join(tmpRoot, 'episodes', 'ep03');
      await fs.mkdir(epDir, { recursive: true });
      await fs.writeFile(path.join(epDir, 'ref.png'), tinyPng);
      const draftPath = path.join(tmpRoot, 'draft-s01.json');
      await fs.writeFile(
        draftPath,
        JSON.stringify({
          id: 'S01',
          version: 1,
          agent: 'Antigravity',
          title: '片头空镜',
          dispatch: 'send',
          context: 'portable',
          pool: 'accounts',
          maxRevisions: 1,
          prompt: '用 ref.png 生成 5 秒海边空镜',
          references: ['ref.png'],
          output: 'S01.mp4',
        }),
      );

      // 1) Antigravity runs muse.mjs task submit --wait -> acc-a hits quota -> exits 4 (rebuild)
      const step1 = await runCli('submit', draftPath, '--group', 'ep03', '--wait', '--timeout', '10');
      expect(step1.code).toBe(4);
      expect(step1.json.state).toBe('rebuild');
      expect(step1.json.needsAnswer).toBe(true);
      const wf1 = step1.json.workflow as { ticket: string };

      // 2) Antigravity writes rebuild answer and calls muse.mjs task respond S01 1 answer --wait
      //    -> ProjectDesk switches to acc-b -> generates video -> exits 4 (review on v2!)
      const rebuildAnswer = path.join(tmpRoot, 'rebuild-answer.json');
      await fs.writeFile(
        rebuildAnswer,
        JSON.stringify({
          ticket: wf1.ticket,
          action: 'rebuild',
          reason: 'Muse-A 额度不足，已重建独立提示词转备用号',
          standalone: true,
          prompt: '独立重建版：以 ref.png 为首帧生成 5 秒海边慢推空镜',
          references: ['ref.png'],
        }),
      );
      const step2 = await runCli('respond', 'S01', '1', rebuildAnswer, '--group', 'ep03', '--wait', '--timeout', '10');
      expect(step2.code).toBe(4);
      expect(step2.json.state).toBe('review');
      expect(step2.json.version).toBe(2);
      expect(step2.json.account).toBe('Muse-B');
      expect(typeof step2.json.file).toBe('string');
      const wf2 = step2.json.workflow as { ticket: string; sha256: string };

      // 3) Antigravity inspects file & calls muse.mjs task respond S01 2 accept-answer --wait
      //    -> ProjectDesk archives v2 -> muse.mjs exits 0 with state === 'archived'!
      const acceptAnswer = path.join(tmpRoot, 'accept-answer.json');
      await fs.writeFile(
        acceptAnswer,
        JSON.stringify({
          ticket: wf2.ticket,
          action: 'accept',
          sha256: wf2.sha256,
          reason: '已核查画面节奏与清晰度，合格归档',
        }),
      );
      const step3 = await runCli('respond', 'S01', '2', acceptAnswer, '--group', 'ep03', '--wait', '--timeout', '10');
      expect(step3.code).toBe(0);
      expect(step3.json.state).toBe('archived');
      expect(step3.json.version).toBe(2);
      expect(step3.json.account).toBe('Muse-B');
      const archivedBytes = await fs.readFile(String(step3.json.file));
      expect(archivedBytes.subarray(0, fakeMp4.length)).toEqual(fakeMp4);
    } finally {
      polling = false;
      await loop;
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('auto-rotates to backup account on pre-send 429 rate / 401 login rejection and releases lease on post-send rate refusal', async () => {
    // 1) Post-send rate refusal returns failure:'rate' (never traps lease in infinite poll)
    const fakeRate = new FakeProtocolClient();
    const rateWorker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => fakeRate,
    });
    await rateWorker.inspect();
    await rateWorker.submit(null, []);
    const nid = String(fakeRate.streamPayloads[0]?.node_id ?? '');
    fakeRate.events.push(
      {
        seq: 1,
        event: 'delta.text_append',
        payload: { chat_context: { device_id: nid }, text: '请求过于频繁，请稍后再试' },
      },
      {
        seq: 2,
        event: 'delta.message_done',
        payload: { chat_context: { device_id: nid }, status: 'completed' },
      },
    );
    expect((await rateWorker.read()).failure).toBe('rate');
    rateWorker.close();

    // 2) Live progress badge works for native pool:'accounts' tasks
    expect(
      describeTask(
        makeTask({
          status: 'working',
          submission: { state: 'sent', account: 'Muse-A', progress: 65 },
          sync: { tabId: 'pool-acc-a', label: 'Muse-A', status: '正在生成' },
        }),
      ).label,
    ).toBe('生成 65%');

    // 3) Pre-send HTTP 429 on acc-a rotates seamlessly to acc-b without halting in 'uncertain'
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-rate-rotate-'));
    const db = openAppDatabase(':memory:');
    const names: Record<string, string> = { 'acc-a': 'Muse-A', 'acc-b': 'Muse-B' };
    const fakeMp4 = Buffer.concat([
      Buffer.from([0x00, 0x00, 0x00, 0x18]),
      Buffer.from('ftypisom\x00\x00\x02\x00isommp41', 'latin1'),
    ]);
    const tried: string[] = [];

    const desk = new ProjectDesk(
      db,
      async ({ event, task }) => {
        if (event === 'review') {
          return {
            ticket: task.workflow!.ticket,
            action: 'accept',
            sha256: task.workflow!.sha256,
            reason: '合格归档',
          };
        }
        return undefined;
      },
      {
        name: (id) => names[id],
        open: async (accountId, task) => {
          tried.push(accountId);
          const fake = new FakeProtocolClient();
          fake.downloadData = new Uint8Array(fakeMp4);
          if (accountId === 'acc-a') {
            fake.streamStatus = 429;
            fake.streamBody = '{"error":"Too many requests"}';
          } else {
            let emitted = false;
            const origDrain = fake.drainEvents.bind(fake);
            fake.drainEvents = () => {
              if (!emitted && fake.streamPayloads.length > 0) {
                emitted = true;
                const sid = String(fake.streamPayloads[0]?.node_id ?? '');
                fake.events.push(
                  {
                    seq: 1,
                    event: 'delta.presentation',
                    payload: {
                      chat_context: { device_id: sid },
                      resources: [{ path: 'sandbox://workspace/out/rot.mp4', mime: 'video/mp4' }],
                    },
                  },
                  {
                    seq: 2,
                    event: 'delta.message_done',
                    payload: { chat_context: { device_id: sid }, status: 'completed' },
                  },
                );
              }
              return origDrain();
            };
          }
          return createNativeProtocolWorker({
            task,
            loadCookies: async () => ({ cookies: { hatch_sess: `s-${accountId}` }, cookiesExp: {} }),
            saveCookies: async () => {},
            resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
            userAgent: 'TestUA',
            acceptLanguage: 'zh-CN',
            clientFactory: () => fake,
          });
        },
      },
    );

    try {
      await desk.connect(tmpRoot, {
        name: '限流轮换',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-a', 'acc-b'], parallel: 1 });
      desk.setAgents(tmpRoot, { Antigravity: 'conv-rate-test' });
      await fs.writeFile(
        path.join(tmpRoot, 'tasks', 'R01.json'),
        JSON.stringify({
          id: 'R01',
          version: 1,
          agent: 'Antigravity',
          title: '限流切号测试',
          dispatch: 'send',
          context: 'portable',
          pool: 'accounts',
          prompt: '生成 4 秒雨夜街景',
          references: [],
          output: 'R01.mp4',
        }),
      );

      let finalView = (await desk.scan(async () => null, async () => 'missing')).projects[0]!;
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 15));
        finalView = (await desk.scan(async () => null, async () => 'missing')).projects[0]!;
        if (finalView.tasks[0]?.workflow?.phase === 'archived') break;
      }

      expect(tried).toEqual(['acc-a', 'acc-b']);
      expect(finalView.members?.['acc-a']?.state).toBe('rate');
      expect(finalView.tasks[0]?.submission?.account).toBe('Muse-B');
      expect(finalView.tasks[0]?.workflow?.phase).toBe('archived');
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('prevents last-credit video deadlock, ignores non-media & foreign device events, reconnects on collect, and cancels cleanly without leaks', async () => {
    // 1) Non-media sandbox paths (.json/.txt) must be ignored, while audio (.wav) is classified as audio (never image)
    const filtered = extractGeneratedMediaCandidates({
      resources: [
        { path: 'sandbox://workspace/out/meta.json' },
        { path: 'sandbox://workspace/out/notes.txt', mime: 'text/plain' },
        { path: 'sandbox://workspace/out/audio.wav', mime: 'audio/wav' },
        { path: 'sandbox://workspace/out/real.png', mime: 'image/png' },
      ],
    });
    expect(filtered).toEqual([
      { path: 'sandbox://workspace/out/audio.wav', kind: 'audio', mime: 'audio/wav' },
      { path: 'sandbox://workspace/out/real.png', kind: 'image', mime: 'image/png' },
    ]);

    // 2) Last-credit video + quota warning in the same turn must still yield state:'reply' (no deadlock),
    //    foreign device_id media must be ignored, and collect() must auto-reconnect if WS dropped
    const clients: FakeProtocolClient[] = [];
    const worker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => {
        const c = new FakeProtocolClient();
        clients.push(c);
        return c;
      },
    });
    expect(worker.canReveal?.()).toBe(false);
    await worker.inspect();
    await worker.submit(null, []);
    const nid = String(clients[0]!.streamPayloads[0]?.node_id ?? '');

    // Foreign device_id presentation must be ignored
    clients[0]!.events.push({
      seq: 1,
      event: 'delta.presentation',
      payload: {
        chat_context: { device_id: 'other-device-id' },
        resources: [{ path: 'sandbox://workspace/out/foreign.mp4', mime: 'video/mp4' }],
      },
    });
    expect((await worker.read()).progress).toBeLessThan(100);

    // Real presentation (with proto3 empty device_id "") + quota-warning text in the same turn
    clients[0]!.events.push(
      {
        seq: 2,
        event: 'delta.text_append',
        payload: {
          chat_context: { device_id: nid },
          text: '视频已生成，您本周额度已用完。',
        },
      },
      {
        seq: 3,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: '' },
          resources: [{ path: 'sandbox://workspace/out/last_credit.mp4', mime: 'video/mp4' }],
        },
      },
      {
        seq: 4,
        event: 'delta.message_done',
        payload: { chat_context: { device_id: nid }, status: 'completed' },
      },
    );
    const ready = await worker.read();
    expect(ready.progress).toBe(100);
    // Must classify as 'reply' (NOT 'request_limit') so ProjectDesk proceeds to collect()
    expect(nextDialogue(undefined, ready.sample, 'muse')?.state).toBe('reply');

    // Simulate WS dropping right before collect() -> collect() must reconnect and download cleanly!
    clients[0]!.closed = true;
    const downloadedPaths: string[] = [];
    const origFactoryClientCount = clients.length;
    const bytes = await worker.collect(ready.sample);
    expect(clients.length).toBe(origFactoryClientCount + 1);
    expect(bytes).toEqual(clients[1]!.downloadData);
    expect(downloadedPaths).toEqual([]);
    worker.close();

    // 3) Async cancel during subscribe() or openFallbackPage() closes without leaking
    let resolveFallback!: (w: PoolWorker) => void;
    const fbClosed = vi.fn();
    const cvmFake = new FakeProtocolClient();
    cvmFake.connectError = new MuseCvmUnsupportedError('CVM');
    const cancelWorker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => cvmFake,
      openFallbackPage: () =>
        new Promise<PoolWorker>((resolve) => {
          resolveFallback = resolve;
        }),
    });
    const inspPromise = cancelWorker.inspect();
    await new Promise((r) => setTimeout(r, 10));
    cancelWorker.close();
    resolveFallback({
      inspect: async () => ({ state: 'ready', preview: null }),
      submit: async () => ({ state: 'sent' }),
      read: async () => ({ sample: null }),
      collect: async () => null,
      close: fbClosed,
    });
    await inspPromise;
    expect(fbClosed).toHaveBeenCalledTimes(1);

    // 4) parseAgentDecisionJson ignores '{}' inside JSON string values
    expect(
      parseAgentDecisionJson(
        '审核完成：\n{"ticket":"t-ok","action":"accept","reason":"检查到文案含 {} 占位符但不影响画面"}',
      ),
    ).toEqual({
      ticket: 't-ok',
      action: 'accept',
      reason: '检查到文案含 {} 占位符但不影响画面',
    });

    // 5) ProjectDesk.removeAccount prunes pool.members cleanly
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-rm-acc-'));
    const db = openAppDatabase(':memory:');
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => (id === 'acc-1' ? 'Muse-1' : id === 'acc-2' ? 'Muse-2' : undefined),
      open: async () => {
        throw new Error('unused');
      },
    });
    try {
      await desk.connect(tmpRoot, {
        name: '删号联动',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-1', 'acc-2'], parallel: 1 });
      desk.removeAccount('acc-1');
      const state = await desk.scan();
      expect(state.projects[0]?.pool?.members).toEqual(['acc-2']);
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('tracks live video subagent status events, extracts fallback_text / data.videos, and maps HTTP 429 to rate state', async () => {
    // 1) HTTP 429 rate-limit during inspect maps to 'rate' (not 'offline')
    const rateFake = new FakeProtocolClient();
    rateFake.connectError = new MuseProtocolRateLimitError('429');
    const rateWorker = createNativeProtocolWorker({
      task: makeTask(),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => rateFake,
    });
    expect((await rateWorker.inspect()).state).toBe('rate');
    rateWorker.close();

    // 2) Fallback markdown path extraction (ignores workspace/user uploads)
    const fromFallback = extractGeneratedMediaCandidates({
      data: {
        fallback_text:
          '![ref](sandbox://workspace/user/files/ref.png) ![clip](sandbox://workspace/video-projects/abc/clip.mp4)',
      },
    });
    expect(fromFallback).toEqual([
      { path: 'sandbox://workspace/video-projects/abc/clip.mp4', kind: 'video', mime: '' },
    ]);

    // 3) Subagent video flow: first message_done has non-standard text while active_subagent_count=1
    vi.useFakeTimers();
    try {
      const subFake = new FakeProtocolClient();
      const downloaded: string[] = [];
      subFake.downloadBytes = async (p: string) => {
        downloaded.push(p);
        return subFake.downloadData;
      };
      const worker = createNativeProtocolWorker({
        task: makeTask(),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => subFake,
      });
      await worker.inspect();
      await worker.submit(null, []);
      const nid = String(subFake.streamPayloads[0]?.node_id ?? '');

      subFake.events.push(
        {
          seq: 1,
          event: 'task.status',
          payload: { active_subagent_count: 1, status: 'running' },
        },
        {
          seq: 2,
          event: 'agent.status',
          payload: { activity_code: 'waiting_for_subagents', count: 1 },
        },
        {
          seq: 3,
          event: 'delta.text_append',
          payload: { chat_context: { device_id: nid }, text: '收到，后台子任务已启动。' },
        },
        {
          seq: 4,
          event: 'delta.message_done',
          payload: { chat_context: { device_id: nid }, message_id: 'msg-1', status: 'completed' },
        },
      );
      expect((await worker.read()).failure).toBeUndefined();

      // Advance 45 minutes (no fixed wall-clock timeout while subagent runs!)
      vi.advanceTimersByTime(45 * 60 * 1000);
      const mid = await worker.read();
      expect(mid.failure).toBeUndefined();
      expect(mid.sample).toEqual({ userTurn: true });

      // Subagent finishes and main agent delivers real data.videos[] presentation
      subFake.events.push(
        {
          seq: 5,
          event: 'task.status',
          payload: { active_subagent_count: 0, status: 'completed' },
        },
        {
          seq: 6,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: nid },
            data: {
              fallback_text: '![成片](sandbox://workspace/video-projects/sub/final_4s.mp4)',
              videos: [
                {
                  mime: 'video/mp4',
                  path: 'sandbox://workspace/video-projects/sub/final_4s.mp4',
                  duration_ms: 4000,
                },
              ],
            },
          },
        },
        {
          seq: 7,
          event: 'delta.message_done',
          payload: { chat_context: { device_id: nid }, message_id: 'msg-2', status: 'completed' },
        },
      );
      const done = await worker.read();
      expect(done.progress).toBe(100);
      await worker.collect(done.sample);
      expect(downloaded).toEqual(['sandbox://workspace/video-projects/sub/final_4s.mp4']);
      worker.close();

      // 4) Late historical replay arriving AFTER submit() before our nodeId starts must NEVER leak as fresh media
      const replayFake = new FakeProtocolClient();
      const replayDownloaded: string[] = [];
      replayFake.downloadBytes = async (p: string) => {
        replayDownloaded.push(p);
        return replayFake.downloadData;
      };
      const replayWorker = createNativeProtocolWorker({
        task: makeTask({ output: 'S04.png' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => replayFake,
      });
      await replayWorker.inspect();
      await replayWorker.submit(null, []);
      const replayNid = String(replayFake.streamPayloads[0]?.node_id ?? '');

      // Late historical presentation arrives with empty device_id BEFORE our nodeId's first event
      replayFake.events.push(
        {
          seq: 10,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: '' },
            data: { images: [{ path: 'sandbox://workspace/imagine_media/old_replayed.webp', mime: 'image/webp' }] },
          },
        },
        {
          seq: 11,
          event: 'message.user',
          payload: { chat_context: { device_id: replayNid } },
        },
        {
          seq: 12,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: replayNid },
            data: { images: [{ path: 'sandbox://workspace/imagine_media/fresh_new.webp', mime: 'image/webp' }] },
          },
        },
        {
          seq: 13,
          event: 'delta.message_done',
          payload: { chat_context: { device_id: replayNid }, status: 'completed' },
        },
      );
      const replayDone = await replayWorker.read();
      expect(replayDone.progress).toBe(100);
      await replayWorker.collect(replayDone.sample);
      expect(replayDownloaded).toEqual(['sandbox://workspace/imagine_media/fresh_new.webp']);
      replayWorker.close();

      // 5) Colloquial Chinese weekly quota ("生视频的周额度还是用完了") -> quota + 6h cooldown
      const zhQuotaFake = new FakeProtocolClient();
      const zhQuotaWorker = createNativeProtocolWorker({
        task: makeTask(),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => zhQuotaFake,
      });
      await zhQuotaWorker.inspect();
      await zhQuotaWorker.submit(null, []);
      const qNid = String(zhQuotaFake.streamPayloads[0]?.node_id ?? '');
      zhQuotaFake.events.push(
        {
          seq: 1,
          event: 'delta.text_append',
          payload: {
            chat_context: { device_id: qNid },
            text: '还是没做出来，生视频的周额度还是用完了，明天重置后再试。',
          },
        },
        {
          seq: 2,
          event: 'delta.message_done',
          payload: { chat_context: { device_id: qNid }, status: 'completed' },
        },
      );
      const zhRep = await zhQuotaWorker.read();
      expect(zhRep.failure).toBe('quota');
      expect(zhRep.errorText).toContain('周额度');
      zhQuotaWorker.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('surfaces protocol approval cards, interactive options, and plain-text advice instead of stalling at 45%/85%', async () => {
    vi.useFakeTimers();
    try {
      // 1) Approval requested mid-turn -> immediately emits approval sample & supports reveal() -> clears after user approves & delivers MP4
      const appFake = new FakeProtocolClient();
      const openedPages: number[] = [];
      const appWorker = createNativeProtocolWorker({
        task: makeTask({ output: 'EP03_VO_Act1_v1.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        openAccountPage: () => { openedPages.push(1); },
        clientFactory: () => appFake,
      });
      await appWorker.inspect();
      await appWorker.submit(null, []);
      const appNid = String(appFake.streamPayloads[0]?.node_id ?? '');

      appFake.events.push(
        { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: appNid }, text: '已开工，准备上传...' } },
        { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: appNid }, message_id: 'm1', status: 'completed' } },
        {
          seq: 3,
          event: 'egress.approval.requested',
          payload: { file: 'EP03_VO_Act1_v1.mp4', size: 45627349, expires: '48小时' },
        },
      );
      const approvalRep = await appWorker.read();
      expect(approvalRep.sample).toMatchObject({
        approval: {
          file: 'EP03_VO_Act1_v1.mp4',
          size: '43.5 MB',
          expires: '48小时',
          requestedAt: expect.any(String),
        },
      });
      expect(appWorker.canReveal?.()).toBe(true);
      appWorker.reveal?.();
      expect(openedPages).toHaveLength(1);

      // User clicks Allow on webpage -> approval resolves & video arrives
      appFake.events.push(
        { seq: 4, event: 'egress.approval.resolved', payload: { decision: 'allow_once' } },
        {
          seq: 5,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: appNid },
            data: { videos: [{ path: 'sandbox://workspace/out/EP03_VO_Act1_v1.mp4', mime: 'video/mp4' }] },
          },
        },
      );
      const finishedRep = await appWorker.read();
      expect(finishedRep.progress).toBe(100);
      expect(finishedRep.sample && 'media' in finishedRep.sample ? finishedRep.sample.media : []).toEqual([
        { kind: 'video', label: '视频' },
      ]);
      appWorker.close();

      // 2) Muse responds with working(45%) -> options -> idle (no media): must NOT stay stuck at 45%!
      const optFake = new FakeProtocolClient();
      const optWorker = createNativeProtocolWorker({
        task: makeTask({ output: 'clip.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => optFake,
      });
      await optWorker.inspect();
      await optWorker.submit(null, []);
      const optNid = String(optFake.streamPayloads[0]?.node_id ?? '');

      optFake.events.push(
        { seq: 1, event: 'agent.status', payload: { activity_code: 'working' } },
        { seq: 2, event: 'delta.text_append', payload: { chat_context: { device_id: optNid }, text: '现在就生成这条蓝橙视频吗？' } },
        {
          seq: 3,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: optNid },
            data: { options: [{ label: '生成蓝橙视频' }, { label: '先不做' }] },
          },
        },
        { seq: 4, event: 'delta.message_done', payload: { chat_context: { device_id: optNid }, status: 'completed' } },
        { seq: 5, event: 'agent.status', payload: { activity_code: 'idle', count: 0 } },
      );
      const optRep = await optWorker.read();
      expect(optRep.settled).toBe(true);
      expect(optRep.sample).toMatchObject({
        text: '现在就生成这条蓝橙视频吗？',
        options: ['生成蓝橙视频', '先不做'],
        media: [],
      });
      expect(nextDialogue(undefined, optRep.sample, 'muse')?.state).toBe('awaiting_decision');
      optWorker.close();

      // 3) Muse gives plain-text advice with NO options and NO media, then goes idle -> returns noMediaReply after 6s settle grace
      const txtFake = new FakeProtocolClient();
      const txtWorker = createNativeProtocolWorker({
        task: makeTask({ output: 'VO_LaoPei.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => txtFake,
      });
      await txtWorker.inspect();
      await txtWorker.submit(null, []);
      const txtNid = String(txtFake.streamPayloads[0]?.node_id ?? '');

      txtFake.events.push(
        { seq: 1, event: 'agent.status', payload: { activity_code: 'responding' } },
        { seq: 2, event: 'delta.text_append', payload: { chat_context: { device_id: txtNid }, text: '建议先确认老裴音色参考样本，再开始录制全片 26 句干声。' } },
        { seq: 3, event: 'delta.message_done', payload: { chat_context: { device_id: txtNid }, status: 'completed' } },
        { seq: 4, event: 'agent.status', payload: { activity_code: 'idle', count: 0 } },
      );
      // Immediately after idle (<6s grace): still gives trailing presentation a brief window
      expect((await txtWorker.read()).noMediaReply).toBeUndefined();
      vi.advanceTimersByTime(6_500);
      const txtRep = await txtWorker.read();
      expect(txtRep.noMediaReply).toBe(true);
      expect(txtRep.settled).toBe(true);
      expect(txtRep.sample).toMatchObject({
        text: '建议先确认老裴音色参考样本，再开始录制全片 26 句干声。',
        media: [],
      });
      txtWorker.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('forwards noMediaReply text & options to receipt, notifies host onAttention, and exposes museReply via muse.mjs --wait', async () => {
    const cli = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-reply-e2e-'));
    const db = openAppDatabase(':memory:');
    const attentions: Array<{ kind: string; summary: string; accountName: string }> = [];
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => (id === 'acc-1' ? 'Muse-01' : undefined),
      onAttention: (evt) => attentions.push({ kind: evt.kind, summary: evt.summary, accountName: evt.accountName }),
      open: async () => ({
        inspect: async () => ({ state: 'ready', preview: null }),
        submit: async () => ({ state: 'sent' }),
        read: async () => ({
          settled: true,
          noMediaReply: true,
          progress: 45,
          sample: {
            text: '建议分成两段录，第一段 12 句，第二段 14 句，确认后我就开录。',
            options: [],
            expires: [],
            media: [],
            streaming: false,
          },
        }),
        collect: async () => null,
        close: () => {},
      }),
    });

    try {
      await desk.connect(tmpRoot, {
        name: '建议回传测试',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-1'], parallel: 1 });
      const draftPath = path.join(tmpRoot, 'draft.json');
      await fs.writeFile(
        draftPath,
        JSON.stringify({
          id: 'VO01',
          version: 1,
          agent: 'Antigravity',
          title: '老裴干声',
          prompt: '录制老裴 26 句纯干声',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'VO01.mp4',
          references: [],
        }),
      );

      const waitPromise = new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, [cli, 'task', 'submit', draftPath, '--root', tmpRoot, '--wait', '--timeout', '10'], (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout) });
        });
      });

      await new Promise((r) => setTimeout(r, 200));
      for (let i = 0; i < 6; i++) {
        await desk.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 30));
      }

      const waitRes = await waitPromise;
      expect(waitRes.code).toBe(2);
      expect(waitRes.result.reason).toContain('建议或说明');
      expect((waitRes.result.museReply as { text: string }).text).toContain('建议分成两段录');
      expect(attentions).toHaveLength(1);
      expect(attentions[0]).toMatchObject({ kind: 'reply_no_media', accountName: 'Muse-01' });
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports direct Sentinel card approval, resets settle grace after slow approval, and wakes muse.mjs --after-approval immediately upon delivery', async () => {
    const cli = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-approval-e2e-'));
    const db = openAppDatabase(':memory:');
    const mp4Bytes = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32', 'hex');

    // 1) Unit check: slow user approval (> 60s after message_done) must reset grace instead of emitting premature noMediaReply
    vi.useFakeTimers();
    try {
      const slowFake = new FakeProtocolClient();
      const decidedCalls: Array<{ id: string; decision: string }> = [];
      let sentinelRows = [
        {
          id: 'apr_slow_1',
          title: '创建公开链接',
          summary: '上传 EP03_VO_Act2_v1.mp4',
          file: 'EP03_VO_Act2_v1.mp4',
          size: '42.1 MB',
          expires: '48小时',
          requestedAtMs: Date.now(),
          messageRevision: 3,
          decisionOptions: [{ kind: 'allow_once' }, { kind: 'deny' }],
        },
      ];
      slowFake.listPendingApprovals = async () => [...sentinelRows];
      slowFake.decideApproval = async (id, decision) => {
        decidedCalls.push({ id, decision });
        sentinelRows = sentinelRows.filter((r) => r.id !== id);
        return { ok: true, status: 200 };
      };
      const slowWorker = createNativeProtocolWorker({
        task: makeTask({ output: 'EP03_VO_Act2_v1.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => slowFake,
      });
      await slowWorker.inspect();
      // Submit baseline check sees NO pre-existing approvals (simulate approval appearing right after submit)
      const savedRows = sentinelRows;
      sentinelRows = [];
      await slowWorker.submit(null, []);
      const nid = String(slowFake.streamPayloads[0]?.node_id ?? '');
      sentinelRows = savedRows;

      slowFake.events.push(
        { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: nid }, text: '已生成音频，等待授权上传' } },
        { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, message_id: 'm-slow', status: 'completed' } },
        { seq: 3, event: 'approvals.snapshot', payload: { pending_approvals: [{ approval_id: 'apr_slow_1', status: 'pending', requested_at_ms: Date.now(), display: { title: '创建公开链接' }, file: 'EP03_VO_Act2_v1.mp4', size: '42.1 MB', expires: '48小时' }] } },
      );
      const rep1 = await slowWorker.read();
      expect(rep1.sample).toMatchObject({
        approval: {
          approvalId: 'apr_slow_1',
          file: 'EP03_VO_Act2_v1.mp4',
          canDecide: true,
        },
      });

      // User takes 90 seconds before clicking Allow directly on the workbench card
      vi.advanceTimersByTime(90_000);
      const decRes = await slowWorker.decideApproval?.('allow_once', 'apr_slow_1');
      expect(decRes).toEqual({ decided: 1, remaining: 0 });
      expect(decidedCalls).toEqual([{ id: 'apr_slow_1', decision: 'allow_once' }]);

      // Right after Allow, video hasn't landed yet: must wait cleanly (userTurn), NOT prematurely declare noMediaReply!
      const repAfterAllow = await slowWorker.read();
      expect(repAfterAllow.noMediaReply).toBeUndefined();
      expect(repAfterAllow.sample).toEqual({ userTurn: true });

      // Video presentation arrives 5s later
      vi.advanceTimersByTime(5_000);
      slowFake.events.push({
        seq: 4,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: nid },
          data: { videos: [{ path: 'sandbox://workspace/out/EP03_VO_Act2_v1.mp4', mime: 'video/mp4' }] },
        },
      });
      const repDone = await slowWorker.read();
      expect(repDone.progress).toBe(100);
      slowWorker.close();
    } finally {
      vi.useRealTimers();
    }

    // 2) Full ProjectDesk + muse.mjs --after-approval end-to-end verification
    let approved = false;
    let mediaReady = false;
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => (id === 'acc-4' ? 'Muse-04' : undefined),
      open: async () => ({
        inspect: async () => ({ state: 'ready', preview: null }),
        submit: async () => ({ state: 'sent' }),
        read: async () => {
          if (!approved) {
            return {
              progress: 85,
              sample: {
                approval: {
                  file: 'EP03_VO_Act2_v1.mp4',
                  size: '42.1 MB',
                  expires: '48小时',
                  approvalId: 'apr_e2e_1',
                  title: '创建公开链接',
                  canDecide: true,
                },
              },
            };
          }
          if (!mediaReady) {
            return { progress: 90, sample: { userTurn: true } };
          }
          return {
            progress: 100,
            settled: true,
            sample: {
              text: '成片已完成',
              options: [],
              expires: [],
              streaming: false,
              media: [{ kind: 'video', label: '视频' }],
            },
          };
        },
        decideApproval: async (decision) => {
          expect(decision).toBe('allow_once');
          approved = true;
          return { decided: 1, remaining: 0 };
        },
        collect: async () => new Uint8Array(mp4Bytes),
        close: () => {},
      }),
    });

    try {
      await desk.connect(tmpRoot, {
        name: '直批续等测试',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-4'], parallel: 1 });
      const draftPath = path.join(tmpRoot, 'draft_vo.json');
      await fs.writeFile(
        draftPath,
        JSON.stringify({
          id: 'VO_Act2',
          version: 1,
          agent: 'Antigravity',
          title: '旁白 Act2',
          prompt: '录制干声，再把原片上传到 Muse 临时存储，给我48小时下载链接。',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'EP03_VO_Act2_v1.mp4',
          references: [],
        }),
      );

      // Step A: submit --wait notifies approval immediately (exit 2) and emits non-blocking 48h warning
      const submitPromise = new Promise<{ code: number; result: Record<string, unknown>; stderr: string }>((resolve, reject) => {
        execFile(process.execPath, [cli, 'task', 'submit', draftPath, '--root', tmpRoot, '--wait', '--timeout', '10'], (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout), stderr });
        });
      });

      await new Promise((r) => setTimeout(r, 150));
      let taskKey = '';
      for (let i = 0; i < 6; i++) {
        const state = await desk.scan(async () => null, async () => 'sent');
        taskKey = state.projects[0]?.tasks[0]?.key ?? taskKey;
        await new Promise((r) => setTimeout(r, 30));
      }
      const submitRes = await submitPromise;
      expect(submitRes.code).toBe(2);
      expect(submitRes.result.state).toBe('needs_approval');
      expect((submitRes.result.museApproval as { canDecide?: boolean }).canDecide).toBe(true);
      expect((submitRes.result.warnings as string[] | undefined)?.[0]).toContain('48小时');

      // Step B: Agent launches background `task wait --after-approval` (must NOT exit prematurely on needs_approval OR approval_closed!)
      const followPromise = new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
        execFile(
          process.execPath,
          [cli, 'task', 'wait', 'VO_Act2', '1', '--root', tmpRoot, '--after-approval', '--timeout', '10'],
          (err, stdout, stderr) => {
            if (!stdout) return reject(new Error(stderr || String(err)));
            resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout) });
          },
        );
      });

      // Let --after-approval spin across needs_approval for 500ms, then user clicks Allow on workbench card
      await new Promise((r) => setTimeout(r, 500));
      const dec = await desk.decideApproval(tmpRoot, taskKey, 'allow_once', 'apr_e2e_1');
      expect(dec).toEqual({ decided: 1, remaining: 0 });
      await desk.scan(async () => null, async () => 'sent');
      // Let --after-approval spin across approval_closed for 500ms before media arrives
      await new Promise((r) => setTimeout(r, 500));
      mediaReady = true;
      for (let i = 0; i < 8; i++) {
        await desk.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 40));
      }

      const followRes = await followPromise;
      expect(followRes.code).toBe(4);
      expect(followRes.result.state).toBe('review');
      expect(followRes.result.needsAnswer).toBe(true);
      expect(String(followRes.result.file)).toContain('EP03_VO_Act2_v1.mp4');
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('supports native audio deliverables (.wav/.mp3/.m4a/.ogg/.flac) across magic bytes, protocol worker, ProjectDesk, and muse.mjs', async () => {
    const wavBytes = Buffer.from('524946462400000057415645666d7420100000000100010080bb000000770100020010006461746100000000', 'hex');
    const mp3Id3Bytes = Buffer.from('49443303000000000000fffb90640000', 'hex');
    const mp3FrameBytes = Buffer.from('fffb906400000000', 'hex');
    const m4aBytes = Buffer.from('00000018667479704d344120000000004d34412069736f6d', 'hex');
    const oggBytes = Buffer.from('4f67675300020000000000000000', 'hex');
    const flacBytes = Buffer.from('664c61430000002210001000', 'hex');
    const jpegBytes = Buffer.from('ffd8ffe000104a4649460001', 'hex');

    expect(detectMediaFromMagicBytes(wavBytes)).toEqual({ mimeType: 'audio/wav', ext: '.wav' });
    expect(detectMediaFromMagicBytes(mp3Id3Bytes)).toEqual({ mimeType: 'audio/mpeg', ext: '.mp3' });
    expect(detectMediaFromMagicBytes(mp3FrameBytes)).toEqual({ mimeType: 'audio/mpeg', ext: '.mp3' });
    expect(detectMediaFromMagicBytes(m4aBytes)).toEqual({ mimeType: 'audio/mp4', ext: '.m4a' });
    expect(detectMediaFromMagicBytes(oggBytes)).toEqual({ mimeType: 'audio/ogg', ext: '.ogg' });
    expect(detectMediaFromMagicBytes(flacBytes)).toEqual({ mimeType: 'audio/flac', ext: '.flac' });
    expect(detectMediaFromMagicBytes(jpegBytes)).toEqual({ mimeType: 'image/jpeg', ext: '.jpg' });

    // Protocol extraction recognizes sandbox audio deliverables
    const extracted = extractGeneratedMediaCandidates({
      data: {
        files: [
          { path: 'sandbox://workspace/out/EP03_VO_Act1.wav', mime: 'audio/wav' },
          { path: 'sandbox://workspace/user/ref.wav', mime: 'audio/wav' },
        ],
      },
    });
    expect(extracted).toEqual([{ path: 'sandbox://workspace/out/EP03_VO_Act1.wav', kind: 'audio', mime: 'audio/wav' }]);

    // Protocol worker delivers native .wav audio
    const audioFake = new FakeProtocolClient();
    audioFake.downloadData = new Uint8Array(wavBytes);
    const audioWorker = createNativeProtocolWorker({
      task: makeTask({ output: 'EP03_VO_Act1.wav', duration: 15 }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => audioFake,
    });
    await audioWorker.inspect();
    await audioWorker.submit(null, []);
    const nid = String(audioFake.streamPayloads[0]?.node_id ?? '');
    audioFake.events.push(
      {
        seq: 1,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: nid },
          data: { audio_path: 'sandbox://workspace/out/EP03_VO_Act1.wav', mime: 'audio/wav' },
        },
      },
      { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, status: 'completed' } },
    );
    const rep = await audioWorker.read();
    expect(rep.progress).toBe(100);
    expect(rep.sample && 'media' in rep.sample ? rep.sample.media : []).toEqual([{ kind: 'audio', label: '音频' }]);
    const bytes = await audioWorker.collect(rep.sample);
    expect(Buffer.from(bytes!)).toEqual(wavBytes);
    audioWorker.close();

    // Full ProjectDesk + muse.mjs submission & delivery for .wav audio
    const cli = fileURLToPath(new URL('../../scripts/muse.mjs', import.meta.url));
    const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-audio-e2e-'));
    const db = openAppDatabase(':memory:');
    const desk = new ProjectDesk(db, undefined, {
      name: (id) => (id === 'acc-1' ? 'Muse-01' : undefined),
      open: async () => ({
        inspect: async () => ({ state: 'ready', preview: null }),
        submit: async () => ({ state: 'sent' }),
        read: async () => ({
          progress: 100,
          settled: true,
          sample: {
            text: '干声录制完成',
            options: [],
            expires: [],
            streaming: false,
            media: [{ kind: 'audio', label: '音频' }],
          },
        }),
        collect: async () => new Uint8Array(wavBytes),
        close: () => {},
      }),
    });

    try {
      await desk.connect(tmpRoot, {
        name: '音频成品测试',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk.setPool(tmpRoot, { members: ['acc-1'], parallel: 1 });

      // Reject aspect_ratio on audio deliverables
      const badAudioDraft = path.join(tmpRoot, 'bad_audio.json');
      await fs.writeFile(
        badAudioDraft,
        JSON.stringify({
          id: 'VO_Bad',
          version: 1,
          agent: 'Antigravity',
          title: '错误画幅音频',
          prompt: '录制干声',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'VO_Bad.wav',
          aspect_ratio: '9:16',
          references: [],
        }),
      );
      const badRes = await new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, [cli, 'task', 'submit', badAudioDraft, '--root', tmpRoot], (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout) });
        });
      });
      expect(badRes.code).toBe(1);
      expect(String(badRes.result.error)).toContain('画幅');

      // Valid native .wav audio task with duration succeeds end-to-end
      const audioDraft = path.join(tmpRoot, 'audio.json');
      await fs.writeFile(
        audioDraft,
        JSON.stringify({
          id: 'VO_Wav',
          version: 1,
          agent: 'Antigravity',
          title: '纯干声 WAV',
          prompt: '输出 48kHz 纯干声 WAV',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'VO_Wav.wav',
          duration: 12,
          references: [],
        }),
      );
      const submitPromise = new Promise<{ code: number; result: Record<string, unknown> }>((resolve, reject) => {
        execFile(process.execPath, [cli, 'task', 'submit', audioDraft, '--root', tmpRoot, '--wait', '--timeout', '10'], (err, stdout, stderr) => {
          if (!stdout) return reject(new Error(stderr || String(err)));
          resolve({ code: Number(err?.code ?? 0), result: JSON.parse(stdout) });
        });
      });

      await new Promise((r) => setTimeout(r, 150));
      for (let i = 0; i < 8; i++) {
        await desk.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 30));
      }
      const res = await submitPromise;
      expect(res.code).toBe(4);
      expect(res.result.state).toBe('review');
      expect(String(res.result.file)).toContain('VO_Wav.wav');
      const saved = await fs.readFile(String(res.result.file));
      expect(saved).toEqual(wavBytes);
    } finally {
      desk.dispose();
      db.close();
      await fs.rm(tmpRoot, { recursive: true, force: true });
    }
  });

  it('preserves Sentinel approval across task.status running and poll errors, parses multilingual/outgoing_media payloads, guards prompts, and formats task times', async () => {
    const { parseSentinelApprovalsResponse } = await import('../../src/main/protocol/noiseClient');
    const { generationPrompt, NO_PUBLIC_UPLOAD_GUARD } = await import('../../src/shared/generation');
    const { museLimitKind } = await import('../../src/shared/collaboration');
    const { formatMusePausedStatusLabel } = await import('../../src/main/browser/museTaskMonitor');
    const { formatTaskShortTime, formatTaskFullTime } = await import('../../src/renderer/src/utils/formatTime');

    // 1) Sentinel parser: empty pending_approvals falls through to pending, unwraps result/data, reads outgoing_media_payload & multilingual rows
    const parsedFromFallback = parseSentinelApprovalsResponse({
      ok: true,
      result: {
        pending_approvals: [],
        pending: [
          {
            approval_id: 'apr_upload_jp_1',
            status: 'pending',
            requested_at_ms: 1798855320, // 10-digit seconds normalized to ms
            approval_type: 'outgoing_media',
            display: {
              permission_question: { text: 'Museにこのファイルをアップロードして公開リンクを作成を許可しますか？' },
              detail_rows: [
                { label: 'ファイル', value: 'EP03_M02_anchor_v1.png' },
                { label: 'サイズ', value: '3045289B' },
                { label: '有効期限', value: '48時間後' },
              ],
            },
            payload: {
              type: 'outgoing_media',
              outgoing_media_payload: {
                filename: 'EP03_M02_anchor_v1.png',
                size_bytes: 3045289,
                expires_in_seconds: 172800,
              },
            },
          },
          {
            approval_id: 'apr_upload_ko_2',
            status: 'pending',
            display: {
              title: '파일 업로드 허용',
              detail_rows: [
                { label: '파일', value: 'clip_kr.mp4' },
                { label: '크기', value: '12 MB' },
                { label: '유효기간', value: '48시간' },
              ],
            },
          },
          {
            approval_id: 'apr_upload_de_3',
            status: 'pending',
            payload: {
              outgoing_media_payload: {
                filename: 'voice_de.wav',
                size_bytes: 2048000,
                ttl_seconds: 172800,
              },
            },
          },
        ],
      },
    });
    expect(parsedFromFallback).toHaveLength(3);
    expect(parsedFromFallback[0]).toMatchObject({
      id: 'apr_upload_jp_1',
      file: 'EP03_M02_anchor_v1.png',
      size: '3045289B',
      expires: '48時間後',
      requestedAtMs: 1798855320 * 1000,
    });
    expect(parsedFromFallback[1]).toMatchObject({
      id: 'apr_upload_ko_2',
      file: 'clip_kr.mp4',
      size: '12 MB',
      expires: '48시간',
    });
    expect(parsedFromFallback[2]).toMatchObject({
      id: 'apr_upload_de_3',
      file: 'voice_de.wav',
      size: '2.0 MB',
      expires: '2 天',
    });

    // 2) protocolWorker: task.status running & failed Sentinel poll must NEVER wipe active approval
    const fake = new FakeProtocolClient();
    let pollMode: 'error' | 'pending' | 'empty' = 'error';
    fake.listPendingApprovalsResult = async () => {
      if (pollMode === 'error') return { ok: false, error: 'timeout' };
      if (pollMode === 'pending') {
        return {
          ok: true,
          items: [
            {
              id: 'apr_m02_live',
              title: 'Museにこのファイルをアップロードして公開リンクを作成を許可しますか？',
              summary: 'EP03_M02_anchor_v1.png',
              file: 'EP03_M02_anchor_v1.png',
              size: '2.9 MB',
              expires: '48時間後',
              requestedAtMs: Date.now(),
              decisionOptions: [{ kind: 'allow_once' }, { kind: 'deny' }],
            },
          ],
        };
      }
      return { ok: true, items: [] };
    };
    fake.decideApproval = async () => ({ ok: true, status: 200 });

    const worker = createNativeProtocolWorker({
      task: makeTask({ output: 'EP03_M02_anchor_v1.png' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'ja-JP',
      clientFactory: () => fake,
    });
    await worker.inspect();
    await worker.submit(null, []);

    // Japanese approval activity + concurrent task.status: running + Sentinel timeout
    fake.events.push(
      { seq: 1, event: 'agent.status', payload: { activity_code: 'pending_review', activity_text: '承認が必要です' } },
      { seq: 2, event: 'task.status', payload: { status: 'running', active_subagent_count: 0 } },
    );
    const firstRead = await worker.read();
    expect(firstRead.sample && 'approval' in firstRead.sample).toBe(true);

    // Sentinel recovers and upgrades approval with real approvalId + canDecide: true
    pollMode = 'pending';
    fake.events.push({ seq: 3, event: 'task.status', payload: { status: 'running' } });
    const upgraded = await worker.read();
    expect(upgraded.sample && 'approval' in upgraded.sample).toBe(true);
    if (upgraded.sample && 'approval' in upgraded.sample) {
      expect(upgraded.sample.approval.approvalId).toBe('apr_m02_live');
      expect(upgraded.sample.approval.file).toBe('EP03_M02_anchor_v1.png');
      expect(upgraded.sample.approval.canDecide).toBe(true);
      expect(upgraded.sample.approval.requestedAt).toBeTruthy();
    }

    // Subsequent Sentinel poll error must STILL preserve the approval card
    pollMode = 'error';
    fake.events.push({ seq: 4, event: 'task.status', payload: { status: 'running' } });
    const keptOnError = await worker.read();
    expect(keptOnError.sample && 'approval' in keptOnError.sample).toBe(true);

    // Authoritative empty after decision clears approval
    pollMode = 'empty';
    fake.events.push({ seq: 5, event: 'agent.status', payload: { activity_code: 'making_something' } });
    const cleared = await worker.read();
    expect(cleared.sample).toEqual({ userTurn: true });

    // Foreground external approval fallback surfaces immediately when reported
    worker.reportExternalApproval?.({ file: 'EP03_M02_anchor_v1.png', size: '3045289B', expires: '48時間後' });
    pollMode = 'error';
    const fromBrowser = await worker.read();
    expect(fromBrowser.sample && 'approval' in fromBrowser.sample).toBe(true);
    worker.close();

    // 3) generationPrompt anti-upload guard & multilingual opt-out
    const plainTask = makeTask({ pool: 'accounts', aspect_ratio: undefined, duration: undefined, resolution: undefined, prompt: '画一幅盛唐长安夜色' });
    const guarded = generationPrompt(plainTask);
    expect(guarded).toContain(NO_PUBLIC_UPLOAD_GUARD);
    expect(guarded.endsWith(plainTask.prompt)).toBe(true);

    const optOutEn = generationPrompt(makeTask({ pool: 'accounts', prompt: 'Upload to temporary storage with a public download link' }));
    expect(optOutEn).not.toContain(NO_PUBLIC_UPLOAD_GUARD);
    const optOutJa = generationPrompt(makeTask({ pool: 'accounts', prompt: '一時ストレージにアップロードして公開リンクを作成してください' }));
    expect(optOutJa).not.toContain(NO_PUBLIC_UPLOAD_GUARD);

    // 4) Multilingual limit & paused label recognition
    expect(museLimitKind('주간 동영상 생성 한도에 도달했습니다')).toBe('quota');
    expect(museLimitKind('Zu viele Anfragen, bitte warten')).toBe('rate');
    expect(museLimitKind('Crédits insuffisants pour générer')).toBe('quota');
    expect(museLimitKind('Лимит генерации видео исчерпан')).toBe('quota');
    expect(formatMusePausedStatusLabel('承認が必要です')).toBe('待你授权');
    expect(formatMusePausedStatusLabel('승인 필요')).toBe('待你授权');
    expect(formatMusePausedStatusLabel('Genehmigung erforderlich')).toBe('待你授权');
    expect(formatMusePausedStatusLabel('Autorisation requise')).toBe('待你授权');

    // 6) Verbatim Muse-05 plain-text 7-day video quota window full reply -> immediate failure: 'quota' (never noMediaReply)
    const qFake = new FakeProtocolClient();
    const qWorker = createNativeProtocolWorker({
      task: makeTask({ output: 'EP03_S03_cand_v1.mp4' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => qFake,
    });
    await qWorker.inspect();
    await qWorker.submit(null, []);
    const qNid = String(qFake.streamPayloads[0]?.node_id ?? '');
    qFake.events.push(
      {
        seq: 1,
        event: 'delta.text_append',
        payload: {
          chat_context: { device_id: qNid },
          text: '已开始生成 **EP03_S03_cand_v1_720p_24fps_6s.mp4**。**EP03_S03_cand_v1 同样没能生成——还是同一个过去 7 天视频额度窗口已满**，只尝试一次、服务端直接拒绝，没有产出 take，也没有重试。',
        },
      },
      {
        seq: 2,
        event: 'delta.message_done',
        payload: { chat_context: { device_id: qNid }, message_id: 'm_q1', status: 'completed' },
      },
    );
    const qRep = await qWorker.read();
    expect(qRep.failure).toBe('quota');
    expect(qRep.noMediaReply).toBeUndefined();
    expect(qRep.errorText).toContain('过去 7 天视频额度窗口已满');
    qWorker.close();

    // 7) Multi-MB image uses file_ref (>1 MiB), upload network error -> offline (not attachment),
    //    incomplete Noise send -> offline, post-send timeout -> reconnect & recover via node_id replay,
    //    and region restriction with options -> failure: 'region' (not awaiting_decision)
    const { MuseProtocolError } = await import('../../src/main/protocol/noiseClient');
    const tmpDirV7 = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-v017-'));
    const bigPngPath = path.join(tmpDirV7, 'big_ref.png');
    // >1 MiB valid PNG header payload triggers chunked file_ref upload instead of inline /chat/stream
    const bigPng = Buffer.alloc(1_200_000, 0x11);
    Buffer.from('89504e470d0a1a0a', 'hex').copy(bigPng, 0);
    await fs.writeFile(bigPngPath, bigPng);
    try {
      // 7a) file_ref network error before /chat/stream -> offline (100% not sent, safe auto-requeue)
      const failUploadFake = new FakeProtocolClient();
      failUploadFake.uploadFileRef = async () => {
        throw new MuseProtocolError('fs.write timeout');
      };
      const wUploadFail = createNativeProtocolWorker({
        task: makeTask({ output: 'S25.mp4', references: ['big_ref.png'] }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        submitVerifyWaitMs: 20,
        clientFactory: () => failUploadFake,
      });
      await wUploadFail.inspect();
      expect(await wUploadFail.submit(null, [bigPngPath])).toEqual({ state: 'offline' });
      expect(failUploadFake.streamPayloads).toHaveLength(0);
      wUploadFail.close();

      // 7b) Incomplete Noise frames before full send -> offline
      const incompleteFake = new FakeProtocolClient();
      incompleteFake.request = async (method, reqPath) => {
        if (method === 'POST' && reqPath === '/chat/stream') {
          throw new MuseProtocolError('WebSocket 发送失败', { framesSentComplete: false });
        }
        return { status: 200, body: Buffer.from('{}') };
      };
      const wIncomplete = createNativeProtocolWorker({
        task: makeTask({ output: 'S25.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        submitVerifyWaitMs: 20,
        clientFactory: () => incompleteFake,
      });
      await wIncomplete.inspect();
      expect(await wIncomplete.submit(null, [])).toEqual({ state: 'offline' });
      wIncomplete.close();

      // 7c) /chat/stream times out AFTER frames sent -> reconnects, sees node_id in replay, recovers to sent & delivers video!
      let capturedNodeId = '';
      let clientCreationCount = 0;
      const firstClient = new FakeProtocolClient();
      firstClient.request = async (method, reqPath, body) => {
        if (method === 'POST' && reqPath === '/chat/stream') {
          capturedNodeId = String((body as { node_id?: string })?.node_id ?? '');
          firstClient.close();
          throw new MuseProtocolError('Hatch 请求超时 (/chat/stream)');
        }
        return { status: 200, body: Buffer.from('{}') };
      };
      const recoveredClient = new FakeProtocolClient();
      recoveredClient.downloadData = Buffer.from('000000186674797069736f6d', 'hex');
      const origConnect = recoveredClient.connect.bind(recoveredClient);
      recoveredClient.connect = async () => {
        await origConnect();
        // Replay includes an older historical video BEFORE our node_id turn (must be ignored!) plus our recovered turn!
        recoveredClient.events.push(
          {
            seq: 10,
            event: 'delta.presentation',
            payload: {
              chat_context: { device_id: 'old-foreign-turn' },
              data: { videos: [{ path: 'sandbox://workspace/out/old.mp4', mime: 'video/mp4' }] },
            },
          },
          {
            seq: 11,
            event: 'delta.text_append',
            payload: { chat_context: { device_id: capturedNodeId }, text: '已生成完毕' },
          },
          {
            seq: 12,
            event: 'delta.presentation',
            payload: {
              chat_context: { device_id: capturedNodeId },
              data: { videos: [{ path: 'sandbox://workspace/out/S25_recovered.mp4', mime: 'video/mp4' }] },
            },
          },
          {
            seq: 13,
            event: 'delta.message_done',
            payload: { chat_context: { device_id: capturedNodeId }, status: 'completed' },
          },
        );
      };
      const wRecover = createNativeProtocolWorker({
        task: makeTask({ output: 'S25.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        submitVerifyWaitMs: 30,
        clientFactory: () => {
          clientCreationCount += 1;
          return clientCreationCount === 1 ? firstClient : recoveredClient;
        },
      });
      await wRecover.inspect();
      expect(await wRecover.submit(null, [])).toMatchObject({ state: 'sent' });
      const recRep = await wRecover.read();
      expect(recRep.progress).toBe(100);
      expect(recRep.sample && 'media' in recRep.sample ? recRep.sample.media : []).toEqual([
        { kind: 'video', label: '视频' },
      ]);
      const dl = await wRecover.collect(recRep.sample);
      expect(dl?.length).toBeGreaterThan(0);
      wRecover.close();

      // 7d) /chat/stream times out and replay does NOT contain node_id -> conservatively stays uncertain
      let missCount = 0;
      const miss1 = new FakeProtocolClient();
      miss1.request = async (method, reqPath) => {
        if (method === 'POST' && reqPath === '/chat/stream') {
          miss1.close();
          throw new MuseProtocolError('Hatch 请求超时 (/chat/stream)');
        }
        return { status: 200, body: Buffer.from('{}') };
      };
      const miss2 = new FakeProtocolClient();
      const wMiss = createNativeProtocolWorker({
        task: makeTask({ output: 'S25.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        submitVerifyWaitMs: 30,
        clientFactory: () => {
          missCount += 1;
          return missCount === 1 ? miss1 : miss2;
        },
      });
      await wMiss.inspect();
      expect(await wMiss.submit(null, [])).toEqual({ state: 'uncertain' });
      wMiss.close();

      // 7e) Verbatim Muse-16 region restriction WITH options -> failure: 'region' (overrides options!)
      const regFake = new FakeProtocolClient();
      const wReg = createNativeProtocolWorker({
        task: makeTask({ output: 'EP03_S28_cand_v1.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => regFake,
      });
      await wReg.inspect();
      await wReg.submit(null, []);
      const rNid = String(regFake.streamPayloads[0]?.node_id ?? '');
      regFake.events.push(
        {
          seq: 1,
          event: 'delta.text_append',
          payload: {
            chat_context: { device_id: rNid },
            text: '这段没生成出来，如实报卡点：视频生成工具返回了明确的地区限制，当前账号所在国家/地区无法使用视频生成功能，不是临时故障，重试也不会恢复。',
          },
        },
        {
          seq: 2,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: rNid },
            data: { options: [{ label: '先按同一构图生成一张静态关键帧图' }, { label: '把视频生成不可用反馈给 Muse 团队' }] },
          },
        },
        {
          seq: 3,
          event: 'delta.message_done',
          payload: { chat_context: { device_id: rNid }, message_id: 'm_r1', status: 'completed' },
        },
      );
      const regRep = await wReg.read();
      expect(regRep.failure).toBe('region');
      expect(regRep.errorText).toContain('地区限制');
      wReg.close();

      // 8a) v0.1.10: read() automatically reconnects with backoff after mid-generation WS/subscribe drops and recovers video
      let rcIdx = 0;
      const rc1 = new FakeProtocolClient();
      const rc2 = new FakeProtocolClient();
      rc2.connectError = new MuseProtocolError('proxy transient drop');
      const rc3 = new FakeProtocolClient();
      rc3.downloadData = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32]);
      const wRc = createNativeProtocolWorker({
        task: makeTask({ output: 'EP03_S43_macro_v2.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        maxReadReconnects: 4,
        readReconnectDelayMs: 15,
        clientFactory: () => {
          rcIdx += 1;
          if (rcIdx === 1) return rc1;
          if (rcIdx === 2) return rc2;
          return rc3;
        },
      });
      await wRc.inspect();
      expect(await wRc.submit(null, [])).toMatchObject({ state: 'sent' });
      const rcNid = String(rc1.streamPayloads[0]?.node_id ?? '');
      rc1.events.push(
        { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: rcNid }, text: '已按规格开始生成 EP03_S43_macro_v2' } },
        { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: rcNid }, message_id: 'm1', status: 'completed' } },
      );
      const firstTick = await wRc.read();
      expect(firstTick.progress).toBe(85);
      rc1.closed = true;
      const dropTick1 = await wRc.read();
      expect(dropTick1.failure).toBeUndefined();
      await new Promise((r) => setTimeout(r, 25));
      rc3.events.push(
        {
          seq: 10,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: rcNid },
            resources: [{ path: 'sandbox://workspace/out/EP03_S43_macro_v2.mp4', mime: 'video/mp4' }],
          },
        },
        { seq: 11, event: 'delta.message_done', payload: { chat_context: { device_id: rcNid }, message_id: 'm2', status: 'completed' } },
      );
      const recoveredTick = await wRc.read();
      expect(recoveredTick.progress).toBe(100);
      expect(recoveredTick.sample && 'media' in recoveredTick.sample && recoveredTick.sample.media[0]?.kind).toBe('video');
      expect(rcIdx).toBe(3);
      const rcBytes = await wRc.collect(recoveredTick.sample);
      expect(rcBytes).toEqual(rc3.downloadData);
      wRc.close();

      // 8b) v0.1.10: Verbatim Muse-17 "视频生成服务当前繁忙，本次没能完成" + anchor image + regenerate option -> service_busy
      const busyText =
        '已按图1鼓面木槌、图2破晓晨光的规格开始生成 EP03_S43_macro_v2（3秒、9:16、720p、24fps），只在对话里返回成品。\n' +
        '这一条没生成出来：视频生成服务当前繁忙，本次没能完成，整段 3 秒击鼓镜头（0.8s 与 2.0s 两次重砸鼓心）还缺失，最终文件还不存在。准备工作已经做好并保留：首帧锚点已按图1鼓面肌理与图2破晓晨光合成。';
      expect(isMuseServiceBusyText(busyText)).toBe(true);
      expect(hasMuseNonDeliveryFailureCue(busyText)).toBe(true);
      expect(isPreGenerationStatusText(busyText)).toBe(false);
      expect(isMuseServiceBusyText('The video generation service is currently busy, could not complete this render.')).toBe(true);
      expect(isMuseServiceBusyText('サービスが混み合っているため生成できませんでした')).toBe(true);
      expect(isMuseServiceBusyText('当前系统不繁忙，视频已生成完成')).toBe(false);
      expect(
        confirmedServiceBusyFailure({
          state: 'awaiting_decision',
          replies: [
            {
              text: busyText,
              options: ['好，重新生成 EP03_S43_macro_v2'],
              expires: [],
              media: [],
              source: 'muse',
              at: new Date().toISOString(),
            },
          ],
        }),
      ).toBe(true);

      const busyClient = new FakeProtocolClient();
      const wBusy = createNativeProtocolWorker({
        task: makeTask({ output: 'EP03_S43_macro_v2.mp4' }),
        loadCookies: async () => ({ cookies: { hatch_sess: 'sess' }, cookiesExp: {} }),
        saveCookies: async () => {},
        resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
        userAgent: 'TestUA',
        acceptLanguage: 'zh-CN',
        clientFactory: () => busyClient,
      });
      await wBusy.inspect();
      await wBusy.submit(null, []);
      const bNid = String(busyClient.streamPayloads[0]?.node_id ?? '');
      busyClient.events.push(
        { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: bNid }, text: busyText } },
        {
          seq: 2,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: bNid },
            resources: [{ path: 'sandbox://workspace/out/anchor_frame.png', mime: 'image/png' }],
            data: { options: [{ label: '好，重新生成 EP03_S43_macro_v2' }] },
          },
        },
        { seq: 3, event: 'delta.message_done', payload: { chat_context: { device_id: bNid }, message_id: 'm_b1', status: 'completed' } },
      );
      const busyRep = await wBusy.read();
      expect(busyRep.failure).toBe('service_busy');
      expect(busyRep.sample && 'options' in busyRep.sample ? busyRep.sample.options : []).toEqual([
        '好，重新生成 EP03_S43_macro_v2',
      ]);

      // 8c) v0.1.10: Direct pure-protocol replyOption() sends follow-up option text on same session and delivers new video
      expect(await wBusy.replyOption?.('好，重新生成 EP03_S43_macro_v2')).toMatchObject({ state: 'sent' });
      expect(busyClient.streamPayloads).toHaveLength(2);
      const followNid = String(busyClient.streamPayloads[1]?.node_id ?? '');
      expect(followNid).not.toBe(bNid);
      expect(busyClient.streamPayloads[1]?.items).toEqual([
        { type: 'text', text: '好，重新生成 EP03_S43_macro_v2' },
      ]);
      busyClient.events.push(
        {
          seq: 4,
          event: 'delta.presentation',
          payload: {
            chat_context: { device_id: followNid },
            resources: [{ path: 'sandbox://workspace/out/EP03_S43_macro_v2_final.mp4', mime: 'video/mp4' }],
          },
        },
        { seq: 5, event: 'delta.message_done', payload: { chat_context: { device_id: followNid }, message_id: 'm_b2', status: 'completed' } },
      );
      const followRep = await wBusy.read();
      expect(followRep.progress).toBe(100);
      expect(followRep.sample && 'media' in followRep.sample && followRep.sample.media[0]?.kind).toBe('video');
      wBusy.close();

      // 8d) v0.1.10 ProjectDesk E2E: service_busy with backup triggers rebuild + short rate cooldown (NOT quota),
      // while single-account service_busy with option enables direct desk.replyOption() -> video delivery!
      const deskTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-v10-desk-'));
      try {
        const db = openAppDatabase(path.join(deskTmp, 'app.db'));
        const projMulti = path.join(deskTmp, 'proj-multi');
        const projSingle = path.join(deskTmp, 'proj-single');
        await fs.mkdir(projMulti, { recursive: true });
        await fs.mkdir(projSingle, { recursive: true });

        const clientsByAcc = new Map<string, FakeProtocolClient[]>();
        const makeClientFor = (accId: string): FakeProtocolClient => {
          const fc = new FakeProtocolClient();
          fc.downloadData = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x6d, 0x70, 0x34, 0x32, 0x01, 0x02]);
          const list = clientsByAcc.get(accId) ?? [];
          list.push(fc);
          clientsByAcc.set(accId, list);
          return fc;
        };
        const names: Record<string, string> = { 'acc-17': 'Muse-17', 'acc-18': 'Muse-18' };
        const desk = new ProjectDesk(db, undefined, {
          name: (id) => names[id],
          open: async (id, task) =>
            createNativeProtocolWorker({
              task,
              loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
              saveCookies: async () => {},
              resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
              userAgent: 'TestUA',
              acceptLanguage: 'zh-CN',
              clientFactory: () => makeClientFor(id),
            }),
        });

        // Case 1: 2 accounts in pool -> service_busy on Muse-17 short-cools (rate) and triggers rebuild!
        await desk.connect(projMulti, {
          name: 'MultiPool',
          groupsDir: '',
          tasksDir: 'tasks',
          resultsDir: 'results',
          downloadsDir: 'downloads',
        });
        await desk.setPool(projMulti, { members: ['acc-17', 'acc-18'], parallel: 1 });
        await fs.writeFile(
          path.join(projMulti, 'tasks', 'S43.v1.json'),
          JSON.stringify({
            schema: 'muse-task-1',
            id: 'S43',
            version: 1,
            agent: 'Antigravity',
            title: '击鼓微距',
            prompt: '生成3秒击鼓微距视频',
            pool: 'accounts',
            context: 'portable',
            dispatch: 'send',
            output: 'S43_v1.mp4',
            references: [],
          }),
        );
        let pushedMulti = false;
        for (let i = 0; i < 16; i++) {
          await desk.scan(async () => null, async () => 'sent');
          await new Promise((r) => setTimeout(r, 30));
          const c = clientsByAcc.get('acc-17')?.[0];
          if (c && c.streamPayloads.length > 0 && !pushedMulti) {
            pushedMulti = true;
            const nid = String(c.streamPayloads[0]!.node_id);
            c.events.push(
              { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: nid }, text: busyText } },
              {
                seq: 2,
                event: 'delta.presentation',
                payload: {
                  chat_context: { device_id: nid },
                  data: { options: [{ label: '好，重新生成 EP03_S43_macro_v2' }] },
                },
              },
              { seq: 3, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, message_id: 'mb1', status: 'completed' } },
            );
          }
          const rec = JSON.parse(await fs.readFile(path.join(projMulti, 'results', 'S43.v1.json'), 'utf8').catch(() => '{}'));
          if (rec?.workflow?.phase === 'rebuild') break;
        }
        const multiReceipt = JSON.parse(await fs.readFile(path.join(projMulti, 'results', 'S43.v1.json'), 'utf8'));
        expect(multiReceipt.workflow?.phase).toBe('rebuild');
        expect(multiReceipt.muse?.replies?.[0]?.text).toContain('视频生成服务当前繁忙');
        const multiView = (await desk.scan()).projects.find((p) => p.root === projMulti)!;
        expect(multiView.members?.['acc-17']?.state).toBe('rate');
        expect(multiView.members?.['acc-17']?.quotaHits).toBeUndefined();

        // Case 2: Single account in pool -> service_busy with option preserves awaiting_decision -> desk.replyOption() delivers video!
        clientsByAcc.clear();
        await desk.connect(projSingle, {
          name: 'SinglePool',
          groupsDir: '',
          tasksDir: 'tasks',
          resultsDir: 'results',
          downloadsDir: 'downloads',
        });
        await desk.setPool(projSingle, { members: ['acc-18'], parallel: 1 });
        await fs.writeFile(
          path.join(projSingle, 'tasks', 'S44.v1.json'),
          JSON.stringify({
            schema: 'muse-task-1',
            id: 'S44',
            version: 1,
            agent: 'Antigravity',
            title: '单号重生成测试',
            prompt: '生成3秒单号视频',
            pool: 'accounts',
            context: 'portable',
            dispatch: 'send',
            output: 'S44_v1.mp4',
            references: [],
          }),
        );
        let taskKey = '';
        let pushedSingle = false;
        for (let i = 0; i < 16; i++) {
          const state = await desk.scan(async () => null, async () => 'sent');
          const proj = state.projects.find((p) => p.root === projSingle)!;
          taskKey = proj.tasks[0]?.key ?? taskKey;
          await new Promise((r) => setTimeout(r, 30));
          const c = clientsByAcc.get('acc-18')?.[0];
          if (c && c.streamPayloads.length > 0 && !pushedSingle) {
            pushedSingle = true;
            const nid = String(c.streamPayloads[0]!.node_id);
            c.events.push(
              { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: nid }, text: busyText } },
              {
                seq: 2,
                event: 'delta.presentation',
                payload: {
                  chat_context: { device_id: nid },
                  data: { options: [{ label: '好，重新生成 EP03_S43_macro_v2' }] },
                },
              },
              { seq: 3, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, message_id: 'ms1', status: 'completed' } },
            );
          }
          const rec = JSON.parse(await fs.readFile(path.join(projSingle, 'results', 'S44.v1.json'), 'utf8').catch(() => '{}'));
          if (rec?.muse?.state === 'awaiting_decision') break;
        }
        const beforeClick = JSON.parse(await fs.readFile(path.join(projSingle, 'results', 'S44.v1.json'), 'utf8'));
        expect(beforeClick.muse?.state).toBe('awaiting_decision');
        expect(beforeClick.workflow).toBeUndefined();

        // User clicks the option directly inside the ProjectDesk card (no browser tab needed!)
        await desk.replyOption(projSingle, taskKey, '好，重新生成 EP03_S43_macro_v2');
        const replyClient = clientsByAcc.get('acc-18')!.at(-1)!;
        const replyNid = String(replyClient.streamPayloads.at(-1)!.node_id);
        replyClient.events.push(
          {
            seq: 20,
            event: 'delta.presentation',
            payload: {
              chat_context: { device_id: replyNid },
              resources: [{ path: 'sandbox://workspace/out/S44_v1.mp4', mime: 'video/mp4' }],
            },
          },
          { seq: 21, event: 'delta.message_done', payload: { chat_context: { device_id: replyNid }, message_id: 'ms2', status: 'completed' } },
        );
        for (let i = 0; i < 16; i++) {
          await desk.scan(async () => null, async () => 'sent');
          await new Promise((r) => setTimeout(r, 30));
          const rec = JSON.parse(await fs.readFile(path.join(projSingle, 'results', 'S44.v1.json'), 'utf8'));
          if (rec.status === 'delivered') break;
        }
        const afterClick = JSON.parse(await fs.readFile(path.join(projSingle, 'results', 'S44.v1.json'), 'utf8'));
        expect(afterClick.status).toBe('delivered');
        expect(afterClick.file).toBe('downloads/S44_v1.mp4');
        expect(afterClick.workflow?.phase).toBe('review');

        // Case 3: Permanent disconnect after partial text preserves Muse's partial reply into receipt.muse
        const projPartial = path.join(deskTmp, 'proj-partial');
        await fs.mkdir(projPartial, { recursive: true });
        let partialCalls = 0;
        const partialFirst = new FakeProtocolClient();
        const partialDesk = new ProjectDesk(db, undefined, {
          name: (id) => names[id],
          open: async (_id, task) =>
            createNativeProtocolWorker({
              task,
              loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
              saveCookies: async () => {},
              resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
              userAgent: 'TestUA',
              acceptLanguage: 'zh-CN',
              maxReadReconnects: 1,
              readReconnectDelayMs: 5,
              clientFactory: () => {
                partialCalls += 1;
                if (partialCalls === 1) return partialFirst;
                const broken = new FakeProtocolClient();
                broken.connectError = new MuseProtocolError('proxy permanently down');
                return broken;
              },
            }),
        });
        await partialDesk.connect(projPartial, {
          name: 'PartialProj',
          groupsDir: '',
          tasksDir: 'tasks',
          resultsDir: 'results',
          downloadsDir: 'downloads',
        });
        await partialDesk.setPool(projPartial, { members: ['acc-18'], parallel: 1 });
        await fs.writeFile(
          path.join(projPartial, 'tasks', 'S45.v1.json'),
          JSON.stringify({
            schema: 'muse-task-1',
            id: 'S45',
            version: 1,
            agent: 'Antigravity',
            title: '断连保留回复测试',
            prompt: '生成测试视频',
            pool: 'accounts',
            context: 'portable',
            dispatch: 'send',
            output: 'S45_v1.mp4',
            references: [],
          }),
        );
        for (let i = 0; i < 20; i++) {
          await partialDesk.scan(async () => null, async () => 'sent');
          await new Promise((r) => setTimeout(r, 25));
          if (partialFirst.streamPayloads.length > 0 && !partialFirst.closed) {
            const pNid = String(partialFirst.streamPayloads[0]!.node_id);
            partialFirst.events.push({
              seq: 1,
              event: 'delta.text_append',
              payload: { chat_context: { device_id: pNid }, text: '已合成首帧锚点，准备启动视频渲染' },
            });
            await partialDesk.scan(async () => null, async () => 'sent');
            await new Promise((r) => setTimeout(r, 25));
            partialFirst.closed = true;
          }
          const rec = JSON.parse(await fs.readFile(path.join(projPartial, 'results', 'S45.v1.json'), 'utf8').catch(() => '{}'));
          if (rec?.submission?.reason) break;
        }
        const partialReceipt = JSON.parse(await fs.readFile(path.join(projPartial, 'results', 'S45.v1.json'), 'utf8'));
        expect(partialReceipt.submission?.reason).toContain('读取或下载中断');
        expect(partialReceipt.muse?.replies?.[0]?.text).toContain('已合成首帧锚点');
        partialDesk.dispose();

        desk.dispose();
        db.close();
      } finally {
        await fs.rm(deskTmp, { recursive: true, force: true });
      }
    } finally {
      await fs.rm(tmpDirV7, { recursive: true, force: true });
    }

    // 5) Timestamp formatting helper
    const refNow = new Date(2027, 0, 2, 12, 0, 0);
    const sameDayIso = new Date(2027, 0, 2, 10, 2, 49).toISOString();
    const prevDayIso = new Date(2027, 0, 1, 18, 24, 5).toISOString();
    const prevYearIso = new Date(2026, 11, 30, 9, 5, 1).toISOString();
    expect(formatTaskShortTime(sameDayIso, refNow)).toBe('10:02');
    expect(formatTaskShortTime(prevDayIso, refNow)).toBe('01/01 18:24');
    expect(formatTaskShortTime(prevYearIso, refNow)).toBe('2026/12/30 09:05');
    expect(formatTaskFullTime(sameDayIso)).toBe('2027/01/02 10:02:49');
  });

  it('v0.1.11 hardening: colloquial busy, chunk download resume, reconnect timeout guard, JPEG transcode, replyOption rebuild refs, restart-recovery by remoteId, and upstream status errors', async () => {
    // 1) Colloquial V2_S43_macro.v3 busy text & negative negation test
    const colloquialBusy = '这次没做出来，视频模型那边说现在太忙了，让过几分钟再试。';
    expect(isMuseServiceBusyText(colloquialBusy)).toBe(true);
    expect(hasMuseNonDeliveryFailureCue(colloquialBusy)).toBe(true);
    expect(isPreGenerationStatusText(colloquialBusy)).toBe(false);

    const regionNegation = '视频生成工具返回了明确的地区限制（当前地区暂不支持视频生成），这不是临时故障，重试也不会恢复。';
    expect(isMuseServiceBusyText(regionNegation)).toBe(false);

    // 2) Chunk-level download resume across disconnect (zero duplicate bytes)
    const fullVideo = Buffer.from('000000186674797069736f6d0000020069736f6d69736f32deadbeef', 'hex');
    const splitAt = 12;
    const downloadOffsets: number[] = [];
    const dlClients: FakeProtocolClient[] = [];
    const dlWorker2 = createNativeProtocolWorker({
      task: makeTask({ output: 'resume_chunk2.mp4' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      readReconnectDelayMs: 5,
      clientFactory: () => {
        const fc = new FakeProtocolClient();
        const idx = dlClients.length;
        dlClients.push(fc);
        fc.downloadBytes = async (_path, _max, startOffset = 0, onChunk) => {
          downloadOffsets.push(startOffset);
          if (idx === 0) {
            const c1 = fullVideo.subarray(0, splitAt);
            onChunk?.(c1, splitAt);
            throw new MuseProtocolError('chunk 2 dropped');
          }
          const c2 = fullVideo.subarray(startOffset);
          if (c2.length > 0) onChunk?.(c2, startOffset + c2.length);
          return new Uint8Array(0);
        };
        return fc;
      },
    });
    await dlWorker2.inspect();
    const dlSub2 = await dlWorker2.submit(null, []);
    expect(dlSub2.state).toBe('sent');
    expect(dlSub2.remoteId?.length).toBeGreaterThan(8);
    dlClients[0]!.events.push(
      {
        seq: 1,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: dlSub2.remoteId },
          resources: [{ path: 'sandbox://workspace/out/resume_chunk2.mp4', mime: 'video/mp4' }],
        },
      },
      { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: dlSub2.remoteId }, status: 'completed' } },
    );
    const dlRep = await dlWorker2.read();
    expect(dlRep.progress).toBe(100);
    const collected = await dlWorker2.collect(dlRep.sample);
    expect(downloadOffsets).toEqual([0, splitAt]);
    expect(Buffer.from(collected!).equals(fullVideo)).toBe(true);
    dlWorker2.close();

    // 3) read() reconnect timeout guard (40s cap tested at 30ms) + wakeVm: false passed on reconnect
    const wakeVmLog: Array<boolean | undefined> = [];
    let toAttempt = 0;
    const toFirst = new FakeProtocolClient();
    const toThird = new FakeProtocolClient();
    const toWorker = createNativeProtocolWorker({
      task: makeTask({ output: 'timeout_guard.mp4' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      readReconnectDelayMs: 5,
      readReconnectConnectTimeoutMs: 30,
      maxReadReconnects: 4,
      clientFactory: (factoryOpts) => {
        wakeVmLog.push(factoryOpts.wakeVm);
        toAttempt += 1;
        if (toAttempt === 1) return toFirst;
        if (toAttempt === 2) {
          const hanging = new FakeProtocolClient();
          hanging.connect = () => new Promise<void>(() => {});
          return hanging;
        }
        return toThird;
      },
    });
    await toWorker.inspect();
    const toSub = await toWorker.submit(null, []);
    const toNid = toSub.remoteId!;
    toFirst.closed = true;
    // First reconnect attempt hangs -> bounded by 30ms timeout -> returns userTurn + schedules backoff
    const rTimeout = await toWorker.read();
    expect(rTimeout.sample).toEqual({ userTurn: true });
    expect(wakeVmLog).toEqual([undefined, false]);
    await new Promise((r) => setTimeout(r, 20));
    toThird.events.push(
      {
        seq: 9,
        event: 'delta.presentation',
        payload: {
          chat_context: { device_id: toNid },
          resources: [{ path: 'sandbox://workspace/out/timeout_guard.mp4', mime: 'video/mp4' }],
        },
      },
      { seq: 10, event: 'delta.message_done', payload: { chat_context: { device_id: toNid }, status: 'completed' } },
    );
    const rRecovered = await toWorker.read();
    expect(rRecovered.progress).toBe(100);
    expect(wakeVmLog).toEqual([undefined, false, false]);
    toWorker.close();

    // 4) Upstream status !== 'completed': transient 502 -> service_busy; non-transient -> failed + preserves error text
    const errFake1 = new FakeProtocolClient();
    const errWorker1 = createNativeProtocolWorker({
      task: makeTask({ output: 'err502.mp4' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => errFake1,
    });
    await errWorker1.inspect();
    const errSub1 = await errWorker1.submit(null, []);
    errFake1.events.push({
      seq: 1,
      event: 'delta.message_done',
      payload: { chat_context: { device_id: errSub1.remoteId }, status: 'failed', error: '502 Bad Gateway upstream timeout' },
    });
    const errRep1 = await errWorker1.read();
    expect(errRep1.failure).toBe('service_busy');
    expect(errRep1.sample && 'text' in errRep1.sample ? errRep1.sample.text : '').toContain('502 Bad Gateway');
    errWorker1.close();

    const errFake2 = new FakeProtocolClient();
    const errWorker2 = createNativeProtocolWorker({
      task: makeTask({ output: 'errCustom.mp4' }),
      loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
      saveCookies: async () => {},
      resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
      userAgent: 'TestUA',
      acceptLanguage: 'zh-CN',
      clientFactory: () => errFake2,
    });
    await errWorker2.inspect();
    const errSub2 = await errWorker2.submit(null, []);
    errFake2.events.push({
      seq: 1,
      event: 'delta.message_done',
      payload: { chat_context: { device_id: errSub2.remoteId }, status: 'failed', error: 'Prompt rejected by safety policy' },
    });
    const errRep2 = await errWorker2.read();
    expect(errRep2.failure).toBe('failed');
    expect(errRep2.sample && 'text' in errRep2.sample ? errRep2.sample.text : '').toContain('Prompt rejected by safety policy');
    errWorker2.close();

    // 5) asJpeg converts PNG bytes into valid JPEG on macOS
    const tinyPng = Buffer.from(
      '89504e470d0a1a0a0000000d4948445200000001000000010802000000907753de0000000c49444154789c63f8dfe00000044101c00cd1ed910000000049454e44ae426082',
      'hex',
    );
    const convertedJpg = await asJpeg(tinyPng);
    expect(detectMediaFromMagicBytes(convertedJpg)?.ext).toBe('.jpg');

    // 6) ProjectDesk E2E:
    //    (a) .jpg output accepts PNG bytes from Muse via asJpeg transcode
    //    (b) replyOption() populates job.references so subsequent service_busy -> rebuild succeeds without '参考文件已变更'
    //    (c) App restart recovery for pool: 'accounts' via persisted remoteId (read-only resume, zero re-submit, ignores old history!)
    const e2eTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'muse-v11-e2e-'));
    try {
      const dbPath = path.join(e2eTmp, 'app.db');
      const projDir = path.join(e2eTmp, 'proj');
      await fs.mkdir(projDir, { recursive: true });
      await fs.writeFile(path.join(projDir, 'ref.png'), tinyPng);

      const names: Record<string, string> = { 'acc-1': 'Muse-01', 'acc-2': 'Muse-02' };
      const allClients: Array<{ accId: string; client: FakeProtocolClient }> = [];
      let totalStreamSubmits = 0;

      const makeHost = (opts?: { zeroQuota?: boolean }) => ({
        name: (id: string) => names[id],
        quotaOf: opts?.zeroQuota
          ? (id: string) => ({
              accountId: id,
              success: true,
              stale: false,
              fetchedAt: Date.now(),
              subscription: {
                tier: { tierId: 'free', name: 'Muse Free', tierCode: 'FREE', isPaid: false, rank: 0 },
                usage: {
                  state: 'METERED' as const,
                  percentUsed: 100,
                  resetsAt: Math.floor((Date.now() + 86_400_000) / 1000),
                  quotaStatus: 'EXHAUSTED' as const,
                },
                statusSubtitle: null,
                usageRowLabel: null,
                usageRowValueLabel: null,
                usageRowFooter: null,
                billingSubtitle: null,
                topupBalance: null,
                topupTotal: null,
                topupRowLabel: null,
                topupRowValueLabel: null,
                topupEligible: null,
                entryPointCtaLabel: null,
              },
            })
          : undefined,
        open: async (id: string, task: ProjectTask) =>
          createNativeProtocolWorker({
            task,
            loadCookies: async () => ({ cookies: { hatch_sess: 's' }, cookiesExp: {} }),
            saveCookies: async () => {},
            resolveProxyPort: () => ({ ok: true, port: 18080, requireProxy: true }),
            userAgent: 'TestUA',
            acceptLanguage: 'zh-CN',
            readReconnectDelayMs: 5,
            clientFactory: () => {
              const fc = new FakeProtocolClient();
              fc.downloadData = task.output.endsWith('.jpg') ? new Uint8Array(tinyPng) : new Uint8Array(fullVideo);
              const origReq = fc.request.bind(fc);
              fc.request = async (method, reqPath, body) => {
                if (reqPath === '/chat/stream') totalStreamSubmits += 1;
                return origReq(method, reqPath, body);
              };
              allClients.push({ accId: id, client: fc });
              return fc;
            },
          }),
      });

      const db1 = openAppDatabase(dbPath);
      let desk1 = new ProjectDesk(db1, undefined, makeHost());
      await desk1.connect(projDir, {
        name: 'V11E2E',
        groupsDir: '',
        tasksDir: 'tasks',
        resultsDir: 'results',
        downloadsDir: 'downloads',
      });
      await desk1.setPool(projDir, { members: ['acc-1', 'acc-2'], parallel: 2 });

      // (a) .jpg output receives PNG bytes -> transcoded cleanly to downloads/shot.jpg
      await fs.writeFile(
        path.join(projDir, 'tasks', 'J01.v1.json'),
        JSON.stringify({
          schema: 'muse-task-1',
          id: 'J01',
          version: 1,
          agent: 'Antigravity',
          title: 'JPG转码测试',
          prompt: '画一张夕阳海报',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'shot.jpg',
          references: [],
        }),
      );
      let pushedJpg = false;
      for (let i = 0; i < 16; i++) {
        await desk1.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 25));
        const entry = allClients.find((c) => c.client.streamPayloads.length > 0);
        if (entry && !pushedJpg) {
          pushedJpg = true;
          const nid = String(entry.client.streamPayloads[0]!.node_id);
          entry.client.events.push(
            {
              seq: 1,
              event: 'delta.presentation',
              payload: {
                chat_context: { device_id: nid },
                resources: [{ path: 'sandbox://workspace/out/shot.png', mime: 'image/png' }],
              },
            },
            { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, status: 'completed' } },
          );
        }
        const rec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'J01.v1.json'), 'utf8').catch(() => '{}'));
        if (rec.status === 'delivered') break;
      }
      const jpgRec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'J01.v1.json'), 'utf8'));
      expect(jpgRec.status).toBe('delivered');
      const savedJpgBytes = await fs.readFile(path.join(projDir, 'downloads', 'shot.jpg'));
      expect(detectMediaFromMagicBytes(savedJpgBytes)?.ext).toBe('.jpg');

      // (c) Restart recovery for pool: 'accounts' via persisted remoteId
      allClients.length = 0;
      totalStreamSubmits = 0;
      await fs.writeFile(
        path.join(projDir, 'tasks', 'R01.v1.json'),
        JSON.stringify({
          schema: 'muse-task-1',
          id: 'R01',
          version: 1,
          agent: 'Antigravity',
          title: '重启续追测试',
          prompt: '生成重启续追视频',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'R01_v1.mp4',
          references: ['ref.png'],
        }),
      );
      let savedRemoteId = '';
      for (let i = 0; i < 12; i++) {
        await desk1.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 25));
        const rec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'R01.v1.json'), 'utf8').catch(() => '{}'));
        if (rec.submission?.state === 'sent' && rec.submission?.remoteId) {
          savedRemoteId = rec.submission.remoteId;
          break;
        }
      }
      expect(savedRemoteId.length).toBeGreaterThan(8);
      expect(totalStreamSubmits).toBe(1);

      // Simulate app restart/upgrade while R01 is still rendering AND account weekly quota dropped to 0%!
      desk1.dispose();
      db1.close();

      allClients.length = 0;
      const db2 = openAppDatabase(dbPath);
      const desk2 = new ProjectDesk(db2, undefined, makeHost({ zeroQuota: true }));
      let pushedReplay = false;
      for (let i = 0; i < 20; i++) {
        await desk2.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 25));
        const resumedEntry = allClients.at(-1);
        if (resumedEntry && !pushedReplay) {
          pushedReplay = true;
          // Push an OLD turn's video first (must be ignored!), then our savedRemoteId's completed video!
          resumedEntry.client.events.push(
            {
              seq: 100,
              event: 'delta.presentation',
              payload: {
                chat_context: { device_id: 'older-turn-id' },
                resources: [{ path: 'sandbox://workspace/out/old_video.mp4', mime: 'video/mp4' }],
              },
            },
            {
              seq: 101,
              event: 'delta.presentation',
              payload: {
                chat_context: { device_id: savedRemoteId },
                resources: [{ path: 'sandbox://workspace/out/R01_v1.mp4', mime: 'video/mp4' }],
              },
            },
            { seq: 102, event: 'delta.message_done', payload: { chat_context: { device_id: savedRemoteId }, status: 'completed' } },
          );
        }
        const rec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'R01.v1.json'), 'utf8').catch(() => '{}'));
        if (rec.status === 'delivered') break;
      }
      const resumedRec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'R01.v1.json'), 'utf8'));
      expect(totalStreamSubmits).toBe(1); // STRICTLY ZERO RE-SUBMISSION!
      expect(resumedRec.status).toBe('delivered');
      expect(resumedRec.file).toBe('downloads/R01_v1.mp4');

      // (b) replyOption() populates job.references -> subsequent colloquial service_busy -> rebuild -> v2 succeeds!
      allClients.length = 0;
      await fs.writeFile(
        path.join(projDir, 'tasks', 'O01.v1.json'),
        JSON.stringify({
          schema: 'muse-task-1',
          id: 'O01',
          version: 1,
          agent: 'Antigravity',
          title: '选项重派校验测试',
          prompt: '生成选项测试视频',
          pool: 'accounts',
          context: 'portable',
          dispatch: 'send',
          output: 'O01_v1.mp4',
          references: ['ref.png'],
        }),
      );
      desk2.dispose();
      db2.close();

      // Fresh desk (normal quota) to test replyOption after restart (when existingJob is empty!)
      const db3 = openAppDatabase(dbPath);
      const desk3 = new ProjectDesk(db3, undefined, makeHost());
      let oKey = '';
      let pushedOpt = false;
      for (let i = 0; i < 16; i++) {
        const st = await desk3.scan(async () => null, async () => 'sent');
        oKey = st.projects[0]?.tasks.find((t) => t.id === 'O01')?.key ?? oKey;
        await new Promise((r) => setTimeout(r, 25));
        const entry = allClients.at(-1);
        if (entry && entry.client.streamPayloads.length > 0 && !pushedOpt) {
          pushedOpt = true;
          const nid = String(entry.client.streamPayloads[0]!.node_id);
          entry.client.events.push(
            { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: nid }, text: '要先做首帧还是直接生成视频？' } },
            { seq: 2, event: 'delta.presentation', payload: { chat_context: { device_id: nid }, data: { options: [{ label: '直接生成视频' }] } } },
            { seq: 3, event: 'delta.message_done', payload: { chat_context: { device_id: nid }, status: 'completed' } },
            { seq: 4, event: 'agent.status', payload: { activity_code: 'idle', count: 0 } },
          );
        }
        const rec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'O01.v1.json'), 'utf8').catch(() => '{}'));
        if (rec.muse?.state === 'awaiting_decision') break;
      }
      // Restart desk3 so activeJobs does NOT have O01 before replyOption!
      desk3.dispose();
      db3.close();

      const db4 = openAppDatabase(dbPath);
      const desk4 = new ProjectDesk(db4, undefined, makeHost());
      await desk4.scan(async () => null, async () => 'sent');
      allClients.length = 0;
      await desk4.replyOption(projDir, oKey, '直接生成视频');
      const optClient = allClients.at(-1)!.client;
      const optNid = String(optClient.streamPayloads.at(-1)!.node_id);
      // Now Muse replies with colloquial busy text (no options) -> triggers rebuild!
      optClient.events.push(
        { seq: 1, event: 'delta.text_append', payload: { chat_context: { device_id: optNid }, text: colloquialBusy } },
        { seq: 2, event: 'delta.message_done', payload: { chat_context: { device_id: optNid }, status: 'completed' } },
        { seq: 3, event: 'agent.status', payload: { activity_code: 'idle', count: 0 } },
      );
      let rebuildTicket = '';
      for (let i = 0; i < 16; i++) {
        await desk4.scan(async () => null, async () => 'sent');
        await new Promise((r) => setTimeout(r, 25));
        const rec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'O01.v1.json'), 'utf8').catch(() => '{}'));
        if (rec.workflow?.phase === 'rebuild') {
          rebuildTicket = rec.workflow.ticket;
          break;
        }
      }
      expect(rebuildTicket.length).toBeGreaterThan(4);
      // Write rebuild answer -> must succeed and create O01.v2 (NOT fail with '参考文件已变更')!
      await fs.writeFile(
        path.join(projDir, 'results', `O01.v1.${rebuildTicket}.answer.json`),
        JSON.stringify({
          ticket: rebuildTicket,
          action: 'rebuild',
          standalone: true,
          reason: '原号视频服务繁忙，换备用号续跑',
          prompt: '备用号重建：生成选项测试视频',
          references: ['ref.png'],
        }),
      );
      await desk4.scan(async () => null, async () => 'sent');
      const movedRec = JSON.parse(await fs.readFile(path.join(projDir, 'results', 'O01.v1.json'), 'utf8'));
      expect(movedRec.workflow?.phase).toBe('moved');
      expect(movedRec.workflow?.next).toBe(2);

      desk4.dispose();
      db4.close();
    } finally {
      await fs.rm(e2eTmp, { recursive: true, force: true });
    }
  });
});
