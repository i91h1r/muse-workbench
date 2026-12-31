import { describe, expect, it } from 'vitest';
import {
  formatMuseErrorStatusLabel,
  formatMusePausedStatusLabel,
  formatMuseWorkStatusLabel,
  isMuseMonitorableUrl,
  MuseTaskTracker,
} from '../../src/main/browser/museTaskMonitor';

describe('MuseTaskTracker & helpers', () => {
  it.each([
    ['这个视频请求已达到6个视频的生成上限', '本次请求达上限'],
    ['這個影片請求已達到 6 部影片的生成上限', '本次请求达上限'],
    ['このリクエストでは動画生成の上限に達しました。', '本次请求达上限'],
    ['You have reached the limit of 6 videos for this request.', '本次请求达上限'],
    ['视频生成额度不足', '额度不足'],
    ['您的點數已用盡，請稍後再試。', '额度不足'],
    ['影片生成額度已經用完', '额度不足'],
    ['動画生成に必要なクレジットが不足しています。', '额度不足'],
    ['クレジットが足りません', '额度不足'],
    ['Insufficient credits for this video', '额度不足'],
    ['Rate limit exceeded', '请求过于频繁'],
    ['已達到上限', '生成受限'],
  ])('classifies %s without assuming the whole account ran out', (text, expected) => {
    expect(formatMuseErrorStatusLabel(text)).toBe(expected);
  });
  it('keeps a public link request visible while another tab is generating, without reporting completion', () => {
    const tracker = new MuseTaskTracker();
    const base = { url: 'https://muse.ai/', isMusePage: true, isWorking: true, isExplicitIdle: false,
      statusLabel: 'Generating', mediaCount: 0, videoCount: 0 };
    const current = { isViewedNow: false, tabId: 'A' };
    tracker.ingest('acc', base, current);
    tracker.ingest('acc', base, { ...current, tabId: 'B' });
    const output = tracker.ingest('acc', {
      ...base, isWorking: false, isPaused: true, statusLabel: '待你授权 · 公开链接',
      approval: { file: 'clip.mp4', size: '1890456 B', expires: 'In 48 hr' },
    }, current);
    expect(output.completedEvent).toBeNull();
    expect(tracker.getState('acc')).toMatchObject({ phase: 'paused', statusText: '待你授权 · 公开链接' });
    tracker.ingest('acc', { ...base, isWorking: false }, current);
    expect(tracker.getState('acc')?.phase).toBe('working');
  });

  it('identifies muse.ai URLs only and ignores other sites', () => {
    expect(isMuseMonitorableUrl('https://muse.ai/')).toBe(true);
    expect(isMuseMonitorableUrl('https://app.muse.ai/chat/123')).toBe(true);
    expect(isMuseMonitorableUrl('https://mail.google.com/')).toBe(false);
    expect(isMuseMonitorableUrl('about:blank')).toBe(false);
  });

  it('localizes common Muse status text into concise Chinese labels', () => {
    expect(formatMuseWorkStatusLabel('Preparing video project')).toBe('准备视频项目中');
    expect(formatMuseWorkStatusLabel('Rendering 17-second animation')).toBe('视频渲染中');
    expect(formatMuseWorkStatusLabel('Generating scene frames')).toBe('内容生成中');
    expect(formatMuseWorkStatusLabel('Thinking...')).toBe('深度思考中');
    expect(formatMuseWorkStatusLabel(null)).toBe('Muse 工作中');
    for (const status of ['视频生成中', '正在產生影片', '動画を生成しています', 'Generating video']) {
      expect(formatMuseWorkStatusLabel(status)).toBe('内容生成中');
    }
    for (const status of ['等待确认', '等待確認', '承認待ち', 'Awaiting confirmation']) {
      expect(formatMusePausedStatusLabel(status)).toBe('等待确认中');
    }
    for (const status of ['连接断开', '已斷線', '接続が切れました', 'Connection lost']) {
      expect(formatMuseErrorStatusLabel(status)).toBe('连接已断开');
    }
  });

  it('does not false-trigger completion when opening an account with historical videos', () => {
    const tracker = new MuseTaskTracker();
    const res = tracker.ingest('acc-1', {
      url: 'https://muse.ai/chat/abc',
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 5,
      videoCount: 3,
    }, { isViewedNow: false });

    expect(res.completedEvent).toBeNull();
    expect(tracker.getState('acc-1')?.phase).toBe('idle');
    expect(tracker.getState('acc-1')?.unreadCompletedCount).toBe(0);
  });

  it('debounces working -> idle across 2 explicit idle polls and ignores single brief pause', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/chat/abc';

    // Baseline idle
    tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });

    // Enters working
    tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Preparing video project',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });
    expect(tracker.getState('acc-1')?.phase).toBe('working');
    expect(tracker.getState('acc-1')?.statusText).toBe('准备视频项目中');

    // Brief 1-poll idle blip -> must NOT fire completion yet
    const blip = tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });
    expect(blip.completedEvent).toBeNull();
    expect(tracker.getState('acc-1')?.phase).toBe('working');

    // Resumes working (multi-stage pipeline!)
    tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Rendering video',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });

    // 1st real idle poll after finishing -> still debouncing
    const idle1 = tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });
    expect(idle1.completedEvent).toBeNull();

    // 2nd consecutive explicit idle poll -> triggers completion + unread badge!
    const idle2 = tracker.ingest('acc-1', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });
    expect(idle2.completedEvent).not.toBeNull();
    expect(idle2.completedEvent?.shouldNotify).toBe(true);
    expect(tracker.getState('acc-1')?.phase).toBe('completed');
    expect(tracker.getState('acc-1')?.unreadCompletedCount).toBe(1);

    // User switches into the account -> clears unread badge cleanly
    const cleared = tracker.markAccountViewed('acc-1');
    expect(cleared).toBe(true);
    expect(tracker.getState('acc-1')?.unreadCompletedCount).toBe(0);
    expect(tracker.getState('acc-1')?.phase).toBe('idle');
  });

  it('triggers immediate completion when working stops and a new video arrives', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/chat/vid-1';

    tracker.ingest('acc-2', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Preparing video project',
      mediaCount: 1,
      videoCount: 0,
    }, { isViewedNow: false });

    const done = tracker.ingest('acc-2', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 2,
      videoCount: 1,
    }, { isViewedNow: false });

    expect(done.completedEvent).not.toBeNull();
    expect(done.completedEvent?.newVideoCount).toBe(1);
    expect(tracker.getState('acc-2')?.unreadCompletedCount).toBe(1);
  });

  it('resets baseline on URL switch so opening a chat with more videos never false-triggers', () => {
    const tracker = new MuseTaskTracker();
    tracker.ingest('acc-3', {
      url: 'https://muse.ai/chat/one',
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    const switched = tracker.ingest('acc-3', {
      url: 'https://muse.ai/chat/two',
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 6,
      videoCount: 4,
    }, { isViewedNow: false });

    expect(switched.completedEvent).toBeNull();
    expect(tracker.getState('acc-3')?.unreadCompletedCount).toBe(0);
  });

  it('suppresses unread badge and desktop notification when user is actively viewing that account', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/chat/live';

    tracker.ingest('acc-4', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Generating',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: true });

    const done = tracker.ingest('acc-4', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 1,
    }, { isViewedNow: true });

    expect(done.completedEvent?.shouldNotify).toBe(false);
    expect(tracker.getState('acc-4')?.unreadCompletedCount).toBe(0);
    expect(tracker.getState('acc-4')?.phase).toBe('idle');
  });

  it('tracks multiple muse.ai tabs on the same account independently without clobbering baselines', () => {
    const tracker = new MuseTaskTracker();

    // Tab 1 enters working on chat A
    tracker.ingest('acc-multi', {
      url: 'https://muse.ai/chat/a',
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Preparing video project',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false, tabId: 'tab-1' });

    // Tab 2 is idle on chat B with 3 historical videos
    const tab2Init = tracker.ingest('acc-multi', {
      url: 'https://muse.ai/chat/b',
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 3,
      videoCount: 3,
    }, { isViewedNow: true, tabId: 'tab-2' });

    expect(tab2Init.completedEvent).toBeNull();
    expect(tracker.getState('acc-multi')?.phase).toBe('working');
    expect(tracker.getState('acc-multi')?.statusText).toBe('准备视频项目中');

    // Tab 1 finishes with a new video while user is looking at Tab 2
    const tab1Done = tracker.ingest('acc-multi', {
      url: 'https://muse.ai/chat/a',
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'Connected',
      mediaCount: 1,
      videoCount: 1,
    }, { isViewedNow: false, tabId: 'tab-1' });

    expect(tab1Done.completedEvent).not.toBeNull();
    expect(tab1Done.completedEvent?.shouldNotify).toBe(true);
    expect(tab1Done.completedEvent?.tabId).toBe('tab-1');
    expect(tracker.getState('acc-multi')?.phase).toBe('completed');
    expect(tracker.getState('acc-multi')?.unreadCompletedCount).toBe(1);
  });

  it('clears working state when closed tabs are pruned and resets completely on account hibernate', () => {
    const tracker = new MuseTaskTracker();

    tracker.ingest('acc-prune', {
      url: 'https://muse.ai/chat/x',
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Rendering video',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false, tabId: 'tab-closed' });

    expect(tracker.getState('acc-prune')?.phase).toBe('working');

    const prunedChanged = tracker.pruneAccountTabs('acc-prune', new Set(['tab-other']));
    expect(prunedChanged).toBe(true);
    expect(tracker.getState('acc-prune')?.phase).toBe('idle');

    expect(tracker.resetAccount('acc-prune')).toBe(true);
    expect(tracker.getState('acc-prune')).toBeNull();
  });

  it('never false-triggers completion when historical chat videos hydrate asynchronously on https://muse.ai/ without prior working state', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/';

    // First poll right after SPA shell loads: 0 videos rendered yet
    const first = tracker.ingest('acc-hydrate', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'リンク済み',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false, tabId: 'tab-1' });
    expect(first.completedEvent).toBeNull();

    // 3s later: historical chat finishes rendering 1 old video (or user opens an old chat in SPA without URL change)
    const hydrated = tracker.ingest('acc-hydrate', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      statusLabel: 'リンク済み',
      mediaCount: 1,
      videoCount: 1,
    }, { isViewedNow: false, tabId: 'tab-1' });

    expect(hydrated.completedEvent).toBeNull();
    expect(tracker.getState('acc-hydrate')?.unreadCompletedCount).toBe(0);
    expect(tracker.getState('acc-hydrate')?.phase).toBe('idle');
  });

  it('tracks explicit page error state without firing a false completion notification', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/chat/err-1';

    tracker.ingest('acc-err', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Rendering video',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    const errored = tracker.ingest('acc-err', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: false,
      isError: true,
      errorLabel: 'Video quota limit reached',
      statusLabel: null,
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    expect(errored.changed).toBe(true);
    expect(errored.completedEvent).toBeNull();
    expect(tracker.getState('acc-err')?.phase).toBe('error');
    expect(tracker.getState('acc-err')?.statusText).toBe('额度不足');

    // Recovering to idle clears the error cleanly
    const recovered = tracker.ingest('acc-err', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: true,
      isError: false,
      statusLabel: 'Connected',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    expect(recovered.changed).toBe(true);
    expect(recovered.completedEvent).toBeNull();
    expect(tracker.getState('acc-err')?.phase).toBe('idle');
  });

  it('tracks explicit paused/waiting state and resumes cleanly into working without false completion', () => {
    const tracker = new MuseTaskTracker();
    const url = 'https://muse.ai/chat/pause-1';

    tracker.ingest('acc-pause', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      statusLabel: 'Preparing video project',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    const paused = tracker.ingest('acc-pause', {
      url,
      isMusePage: true,
      isWorking: false,
      isExplicitIdle: false,
      isPaused: true,
      statusLabel: 'Paused',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });

    expect(paused.changed).toBe(true);
    expect(paused.completedEvent).toBeNull();
    expect(tracker.getState('acc-pause')?.phase).toBe('paused');
    expect(tracker.getState('acc-pause')?.statusText).toBe('任务已暂停');

    // Resuming working clears paused and later finishes normally
    tracker.ingest('acc-pause', {
      url,
      isMusePage: true,
      isWorking: true,
      isExplicitIdle: false,
      isPaused: false,
      statusLabel: 'Rendering video',
      mediaCount: 0,
      videoCount: 0,
    }, { isViewedNow: false });
    expect(tracker.getState('acc-pause')?.phase).toBe('working');
  });
});
