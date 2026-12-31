import { describe, expect, it } from 'vitest';
import {
  AccountMediaSniffer,
  classifyCapturedResponse,
  type ResponseStartedDetailsLike,
  type SessionMediaSniffLike,
} from '../../src/main/downloads/mediaSniffer';
import {
  detectMediaFromMagicBytes,
  isStaticSiteChromeUrl,
  normalizeScannedPageMedia,
} from '../../src/main/downloads/pageMediaScanner';

class FakeWebRequestSession implements SessionMediaSniffLike {
  listeners: Array<(details: ResponseStartedDetailsLike) => void> = [];

  webRequest = {
    onResponseStarted: (listener: (details: ResponseStartedDetailsLike) => void) => {
      this.listeners.push(listener);
    },
  };

  emitResponse(details: ResponseStartedDetailsLike): void {
    for (const fn of this.listeners) {
      fn(details);
    }
  }
}

describe('mediaSniffer', () => {
  it('captures HTML5 206 Partial Content videos with full Content-Range size and deduplicates repeated range requests', () => {
    const changes: Array<{ accountId: string; count: number }> = [];
    const sniffer = new AccountMediaSniffer((accountId, items) => {
      changes.push({ accountId, count: items.length });
    });

    const ses = new FakeWebRequestSession();
    sniffer.attachToSession('acc-1', ses);
    sniffer.attachToSession('acc-1', ses); // Idempotent: only binds once
    expect(ses.listeners).toHaveLength(1);

    ses.emitResponse({
      url: 'https://cdn.muse.ai/gen/clip-01.mp4?token=abc',
      statusCode: 206,
      referrer: 'https://muse.ai/chat/123',
      responseHeaders: {
        'Content-Type': ['video/mp4'],
        'Content-Length': ['65536'],
        'Content-Range': ['bytes 0-65535/15728640'],
      },
    });

    // Subsequent video chunk on same URL must deduplicate and not spam change events
    ses.emitResponse({
      url: 'https://cdn.muse.ai/gen/clip-01.mp4?token=abc',
      statusCode: 206,
      referrer: 'https://muse.ai/chat/123',
      responseHeaders: {
        'Content-Type': ['video/mp4'],
        'Content-Length': ['65536'],
        'Content-Range': ['bytes 65536-131071/15728640'],
      },
    });

    const list = sniffer.listCaptured('acc-1');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      accountId: 'acc-1',
      url: 'https://cdn.muse.ai/gen/clip-01.mp4?token=abc',
      filename: 'clip-01.mp4',
      mimeType: 'video/mp4',
      mediaType: 'video',
      sizeBytes: 15728640,
      referer: 'https://muse.ai/chat/123',
    });
    expect(changes).toHaveLength(1);
  });

  it('extracts UTF-8 filenames from Content-Disposition and filters out tiny UI icons, SVGs, favicons, HLS segments, and non-http URLs', () => {
    const utf8Img = classifyCapturedResponse({
      url: 'https://cdn.muse.ai/download/999',
      statusCode: 200,
      responseHeaders: {
        'content-type': ['image/webp'],
        'content-length': ['1280000'],
        'content-disposition': [
          "attachment; filename=\"fallback.webp\"; filename*=UTF-8''%E5%9C%A3%E8%AF%9E%E5%8D%A1.webp",
        ],
      },
    });
    expect(utf8Img).not.toBeNull();
    expect(utf8Img?.filename).toBe('圣诞卡.webp');
    expect(utf8Img?.mediaType).toBe('image');
    expect(utf8Img?.sizeBytes).toBe(1280000);

    // Tiny UI icon (< 20KB, not attachment) -> ignored
    expect(
      classifyCapturedResponse({
        url: 'https://muse.ai/static/icon.png',
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/png'], 'content-length': ['4096'] },
      }),
    ).toBeNull();

    // SVG / favicon / HLS ts / blob / non-200 -> ignored
    expect(
      classifyCapturedResponse({
        url: 'https://muse.ai/logo.svg',
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/svg+xml'], 'content-length': ['50000'] },
      }),
    ).toBeNull();
    expect(
      classifyCapturedResponse({
        url: 'https://muse.ai/favicon.ico',
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/x-icon'], 'content-length': ['32000'] },
      }),
    ).toBeNull();
    expect(
      classifyCapturedResponse({
        url: 'https://cdn.muse.ai/seg-001.ts',
        statusCode: 200,
        responseHeaders: { 'content-type': ['video/mp2t'], 'content-length': ['500000'] },
      }),
    ).toBeNull();
    expect(
      classifyCapturedResponse({
        url: 'blob:https://muse.ai/abc-123',
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/webp'], 'content-length': ['500000'] },
      }),
    ).toBeNull();
    expect(
      classifyCapturedResponse({
        url: 'https://cdn.muse.ai/gen/a.mp4',
        statusCode: 403,
        responseHeaders: { 'content-type': ['video/mp4'], 'content-length': ['500000'] },
      }),
    ).toBeNull();

    // Large octet-stream binary media (e.g. signed R2/S3 URL) -> captured
    const binaryAsset = classifyCapturedResponse({
      url: 'https://r2.muse.ai/objects/8f7a6b?X-Amz-Signature=xyz',
      statusCode: 200,
      responseHeaders: {
        'content-type': ['application/octet-stream'],
        'content-length': ['2097152'],
      },
    });
    expect(binaryAsset).not.toBeNull();
    expect(binaryAsset?.sizeBytes).toBe(2097152);
  });

  it('isolates captured resources per account, caps history at 100 items, and supports clear()', () => {
    const sniffer = new AccountMediaSniffer();
    const sesA = new FakeWebRequestSession();
    const sesB = new FakeWebRequestSession();
    sniffer.attachToSession('acc-A', sesA);
    sniffer.attachToSession('acc-B', sesB);

    for (let i = 1; i <= 105; i++) {
      sesA.emitResponse({
        url: `https://cdn.muse.ai/img-${i}.png`,
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/png'], 'content-length': ['50000'] },
      });
    }

    sesB.emitResponse({
      url: 'https://cdn.muse.ai/b-video.mp4',
      statusCode: 200,
      responseHeaders: { 'content-type': ['video/mp4'], 'content-length': ['3000000'] },
    });

    const listA = sniffer.listCaptured('acc-A');
    const listB = sniffer.listCaptured('acc-B');
    expect(listA).toHaveLength(100);
    expect(listA[0]?.filename).toBe('img-105.png');
    expect(listB).toHaveLength(1);
    expect(listB[0]?.filename).toBe('b-video.mp4');

    sniffer.clear('acc-A');
    expect(sniffer.listCaptured('acc-A')).toHaveLength(0);
    expect(sniffer.listCaptured('acc-B')).toHaveLength(1);
  });

  it('filters out Muse static site chrome while capturing blob: Noise media and cached scontent assets via page scanner', () => {
    expect(isStaticSiteChromeUrl('https://muse.ai/images/landing/hero-platforms-dark@3x.webp')).toBe(true);
    expect(isStaticSiteChromeUrl('https://muse.ai/videos/avatars/hatch_connecting.mp4')).toBe(true);
    expect(isStaticSiteChromeUrl('https://muse.ai/_next/static/immutable/media/x.png')).toBe(true);
    expect(
      isStaticSiteChromeUrl('https://scontent.xx.fbcdn.net/o1/v/t6/f2/m421/AQMeKoc123'),
    ).toBe(false);

    // Network sniffer should also ignore Muse landing/mascot assets
    expect(
      classifyCapturedResponse({
        url: 'https://muse.ai/images/landing/hero-platforms-dark@3x.webp',
        statusCode: 200,
        responseHeaders: { 'content-type': ['image/webp'], 'content-length': ['45156'] },
      }),
    ).toBeNull();

    // Page scanner normalizes blob: chat images/videos and cached fbcdn images
    const scanned = normalizeScannedPageMedia('acc-5', [
      {
        url: 'blob:https://muse.ai/2d4c1eff-0e1f-4ba8-ab1f-003ae141dd6b',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 1225312,
        label: '蛋挞、包子和泡芙的圣诞卡',
        width: 1024,
        height: 1024,
        referer: 'https://muse.ai/',
        previewDataUrl: 'data:image/jpeg;base64,abc',
      },
      {
        url: 'blob:https://muse.ai/video-uuid-01',
        sourceKind: 'blob',
        tag: 'video',
        mimeType: 'video/mp4',
        sizeBytes: 8400000,
        label: '雪夜动画',
        width: 1280,
        height: 720,
        durationSec: 6.4,
        referer: 'https://muse.ai/',
      },
      {
        // Large dimension flat-art WebP that compresses well (<15KB) -> MUST be kept!
        url: 'blob:https://muse.ai/flat-poster',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 9500,
        label: '极简海报',
        width: 1024,
        height: 1024,
        referer: 'https://muse.ai/',
      },
      {
        // Tiny blob icon -> filtered out
        url: 'blob:https://muse.ai/tiny-icon',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/png',
        sizeBytes: 2048,
        width: 32,
        height: 32,
        referer: 'https://muse.ai/',
      },
      {
        // Static landing image -> filtered out
        url: 'https://muse.ai/images/landing/hero-platforms@2x.webp',
        sourceKind: 'dom',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 25720,
        width: 600,
        height: 400,
        referer: 'https://muse.ai/',
      },
      {
        // Cached scontent image -> captured!
        url: 'https://scontent.xx.fbcdn.net/o1/v/t6/f2/m421/AQMeKoc5kDec',
        sourceKind: 'dom',
        tag: 'img',
        mimeType: 'application/octet-stream',
        sizeBytes: 855106,
        width: 1024,
        height: 1024,
        referer: 'https://muse.ai/',
      },
    ]);

    expect(scanned).toHaveLength(4);
    expect(scanned[0]).toMatchObject({
      accountId: 'acc-5',
      filename: '蛋挞、包子和泡芙的圣诞卡.webp',
      mediaType: 'image',
      sourceKind: 'blob',
      sizeBytes: 1225312,
      width: 1024,
      height: 1024,
      previewDataUrl: 'data:image/jpeg;base64,abc',
    });
    expect(scanned[1]).toMatchObject({
      filename: '雪夜动画.mp4',
      mediaType: 'video',
      sourceKind: 'blob',
      durationSec: 6.4,
    });
    expect(scanned[2]).toMatchObject({
      filename: '极简海报.webp',
      mediaType: 'image',
      sourceKind: 'blob',
      width: 1024,
      height: 1024,
    });
    expect(scanned[3]).toMatchObject({
      mediaType: 'image',
      sourceKind: 'dom',
    });

    // Merging into AccountMediaSniffer preserves deduplication
    const sniffer = new AccountMediaSniffer();
    sniffer.mergeScannedItems('acc-5', scanned);
    sniffer.mergeScannedItems('acc-5', scanned);
    expect(sniffer.listCaptured('acc-5')).toHaveLength(4);
  });

  it('detects WEBP, PNG, JPEG, GIF, MP4, and WebM formats from magic bytes', () => {
    expect(detectMediaFromMagicBytes(Buffer.from('RIFF\x24\x00\x00\x00WEBPVP8 ', 'latin1'))).toEqual({
      mimeType: 'image/webp',
      ext: '.webp',
    });
    expect(detectMediaFromMagicBytes(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toEqual({
      mimeType: 'image/png',
      ext: '.png',
    });
    expect(detectMediaFromMagicBytes(Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]))).toEqual({
      mimeType: 'image/jpeg',
      ext: '.jpg',
    });
    expect(detectMediaFromMagicBytes(Buffer.from('\x00\x00\x00\x18ftypmp42', 'latin1'))).toEqual({
      mimeType: 'video/mp4',
      ext: '.mp4',
    });
    expect(detectMediaFromMagicBytes(Buffer.from([0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42]))).toEqual({
      mimeType: 'video/webm',
      ext: '.webm',
    });
    expect(detectMediaFromMagicBytes(Buffer.from('hello plain text'))).toBeNull();
  });

  it('filters out decorative Muse mascot videos, deduplicates identical blob content across new UUIDs, and separates primary assets from small preview frames', () => {
    const scanned = normalizeScannedPageMedia('acc-5', [
      {
        // Muse plush mascot looping 480x480 avatar video -> dropped!
        url: 'blob:https://muse.ai/mascot-uuid-1',
        sourceKind: 'blob',
        tag: 'video',
        mimeType: 'video/mp4',
        sizeBytes: 161800,
        width: 480,
        height: 480,
        durationSec: 5,
        isDecorative: true,
        referer: 'https://muse.ai/',
      },
      {
        // Real full-res generated video -> primary!
        url: 'blob:https://muse.ai/real-video-uuid',
        sourceKind: 'blob',
        tag: 'video',
        mimeType: 'video/mp4',
        sizeBytes: 14649631,
        width: 1080,
        height: 1920,
        durationSec: 10,
        referer: 'https://muse.ai/',
      },
      {
        // Small video preview frame -> secondary!
        url: 'blob:https://muse.ai/frame-uuid-a',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 35737,
        width: 498,
        height: 885,
        previewDataUrl: 'data:image/jpeg;base64,identicalFramePayload1234567890',
        referer: 'https://muse.ai/',
      },
      {
        // Exact same frame under a different blob: UUID -> deduplicated!
        url: 'blob:https://muse.ai/frame-uuid-b',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 35737,
        width: 498,
        height: 885,
        previewDataUrl: 'data:image/jpeg;base64,identicalFramePayload1234567890',
        referer: 'https://muse.ai/',
      },
      {
        // Real high-res generated image -> primary!
        url: 'blob:https://muse.ai/christmas-card-uuid',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 1225312,
        width: 1024,
        height: 1024,
        label: '圣诞卡',
        referer: 'https://muse.ai/',
      },
    ]);

    expect(scanned).toHaveLength(3);
    expect(scanned.find((s) => s.url.includes('mascot'))).toBeUndefined();

    const video = scanned.find((s) => s.mediaType === 'video');
    const card = scanned.find((s) => s.filename === '圣诞卡.webp');
    const frame = scanned.find((s) => s.width === 498);

    expect(video?.precisionTier).toBe('primary');
    expect(card?.precisionTier).toBe('primary');
    expect(frame?.precisionTier).toBe('secondary');

    // Re-scanning with a brand-new blob UUID for the exact same frame must replace, NOT duplicate
    const sniffer = new AccountMediaSniffer();
    sniffer.mergeScannedItems('acc-5', scanned);
    const rescan = normalizeScannedPageMedia('acc-5', [
      {
        url: 'blob:https://muse.ai/frame-uuid-c-fresh',
        sourceKind: 'blob',
        tag: 'img',
        mimeType: 'image/webp',
        sizeBytes: 35737,
        width: 498,
        height: 885,
        previewDataUrl: 'data:image/jpeg;base64,identicalFramePayload1234567890',
        referer: 'https://muse.ai/',
      },
    ]);
    const merged = sniffer.mergeScannedItems('acc-5', rescan);
    expect(merged.filter((m) => m.width === 498)).toHaveLength(1);
    expect(merged.find((m) => m.width === 498)?.url).toBe('blob:https://muse.ai/frame-uuid-c-fresh');
  });
});
