import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import type { ProjectTask } from '../../src/shared/collaboration';
import type { PoolWorker } from '../../src/main/collaboration/pool';
import { ProjectDesk } from '../../src/main/collaboration/projects';
import { openAppDatabase } from '../../src/main/storage/database';
import {
  MuseCvmUnsupportedError,
  MuseProtocolAuthError,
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
import { nextDialogue } from '../../src/main/collaboration/dialogue';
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
  async downloadBytes(_resourcePath: string): Promise<Uint8Array> {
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
    // 1) Non-media sandbox paths (.json/.txt/.wav) must NOT be misclassified as images
    const filtered = extractGeneratedMediaCandidates({
      resources: [
        { path: 'sandbox://workspace/out/meta.json' },
        { path: 'sandbox://workspace/out/audio.wav', mime: 'audio/wav' },
        { path: 'sandbox://workspace/out/real.png', mime: 'image/png' },
      ],
    });
    expect(filtered).toEqual([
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
      expect(approvalRep.sample).toEqual({
        approval: { file: 'EP03_VO_Act1_v1.mp4', size: '43.5 MB', expires: '48小时' },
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
});
