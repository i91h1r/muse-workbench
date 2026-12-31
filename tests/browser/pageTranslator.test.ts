import { describe, expect, it } from 'vitest';
import {
  classifyTranslationSource,
  PageTranslationService,
  parseGoogleGtxResponse,
  shouldTranslateText,
  type TranslateSourceLang,
  type TranslateTransport,
} from '../../src/main/browser/pageTranslator';

describe('pageTranslator', () => {
  it('filters out pure numbers, URLs, filenames, and code identifiers while keeping Japanese/English UI and dialog prose', () => {
    expect(shouldTranslateText('')).toBe(false);
    expect(shouldTranslateText('   \n\t  ')).toBe(false);
    expect(shouldTranslateText('12345')).toBe(false);
    expect(shouldTranslateText('1080×1920')).toBe(false);
    expect(shouldTranslateText('13.97 MB')).toBe(false);
    expect(shouldTranslateText('-36.6 dB')).toBe(false);
    expect(shouldTranslateText('https://muse.ai/chat/123')).toBe(false);
    expect(shouldTranslateText('contact1.jpg')).toBe(false);
    expect(shouldTranslateText('upload.txt')).toBe(false);
    expect(shouldTranslateText('media.generate_single_video')).toBe(false);
    expect(shouldTranslateText('invalid_arguments')).toBe(false);
    expect(shouldTranslateText('V_S09c')).toBe(false);

    expect(shouldTranslateText('進行中')).toBe(true);
    expect(shouldTranslateText('招待')).toBe(true);
    expect(shouldTranslateText('待機中')).toBe(true);
    expect(shouldTranslateText('144秒動画を生成')).toBe(true);
    expect(shouldTranslateText('サブエージェント 01')).toBe(true);
    expect(shouldTranslateText('音声検出：平均 -36.6 dB、最大 -9.8 dB')).toBe(true);
    expect(shouldTranslateText('prompt must be at most 4000 characters')).toBe(true);
    expect(shouldTranslateText(' を実行しましたが、引数が無効で失敗しました。')).toBe(true);
  });

  it('classifies Japanese Kana/Kanji UI separately from Simplified Chinese chat and English prose', () => {
    // Japanese Kana -> explicit 'ja'
    expect(classifyTranslationSource('チャット', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('リンク済み', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('予定タスク1件', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('エージェント機能の紹介', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('日時指定済みタスクをすべて見る', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('144秒動画を生成', 'zh-CN', true)).toBe('ja');

    // Japanese Kanji UI labels on Japanese page -> explicit 'ja'
    expect(classifyTranslationSource('進行中', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('作業中...', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('毎日', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('通話', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('招待', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('待機中', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('今日', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('本日17:21', 'zh-CN', true)).toBe('ja');
    expect(classifyTranslationSource('音声検出：平均 -36.6 dB、最大 -9.8 dB', 'zh-CN', true)).toBe('ja');

    // Simplified Chinese user chat messages -> 'skip' when translating to zh-CN!
    expect(
      classifyTranslationSource(
        '第二条 V_S09c 也好了：精确 13 秒、1080×1920、24fps，体和殿地下旧道出现克制的冷白微尘气流。',
        'zh-CN',
        true,
      ),
    ).toBe('skip');
    expect(
      classifyTranslationSource('要我重新生成第二条，重点修正退湿时机吗？', 'zh-CN', true),
    ).toBe('skip');
    expect(classifyTranslationSource('重新生成第二条，修正退湿时机', 'zh-CN', true)).toBe('skip');
    expect(classifyTranslationSource('可以', 'zh-CN', true)).toBe('skip');
    expect(classifyTranslationSource('好的', 'zh-CN', true)).toBe('skip');

    // English prose -> separate 'auto' bucket
    expect(
      classifyTranslationSource('prompt must be at most 4000 characters', 'zh-CN', true),
    ).toBe('auto');
  });

  it('parses Google GTX multi-segment JSON responses cleanly', () => {
    const raw = JSON.stringify([
      [
        ['进行中\n', '進行中\n', null, null, 3],
        ['生成 144 秒的视频', '144秒動画を生成', null, null, 3],
      ],
      null,
      'ja',
    ]);
    expect(parseGoogleGtxResponse(raw)).toBe('进行中\n生成 144 秒的视频');
  });

  it('isolates Japanese and English batches with explicit sourceLang, skips Chinese chat, caches hits, and recovers from mismatched line counts', async () => {
    const calls: Array<{ sl: TranslateSourceLang; tl: string; text: string }> = [];
    const transport: TranslateTransport = async (text, targetLang, _proxyPort, sourceLang = 'auto') => {
      calls.push({ sl: sourceLang, tl: targetLang, text });
      if (text.includes('BROKEN BATCH') && text.includes('\n')) {
        return 'ONLY_ONE_LINE';
      }
      return text
        .split('\n')
        .map((line) => `[${sourceLang}->${targetLang}]${line}`)
        .join('\n');
    };

    const svc = new PageTranslationService(transport);

    // Mix of Japanese UI + Simplified Chinese chat + English error + multi-line Japanese
    const res1 = await svc.translateBatch(
      [
        'チャット',
        '招待',
        '要我重新生成第二条，重点修正退湿时机吗？',
        'prompt must be at most 4000 characters',
        ' を実行しました ',
        'line1\nline2',
        'チャット',
      ],
      'zh-CN',
      { isJapanesePage: true },
    );

    expect(res1).toEqual([
      '[ja->zh-CN]チャット',
      '[ja->zh-CN]招待',
      '要我重新生成第二条，重点修正退湿时机吗？', // Simplified Chinese untouched!
      '[auto->zh-CN]prompt must be at most 4000 characters',
      ' [ja->zh-CN]を実行しました ',
      '[auto->zh-CN]line1\n[auto->zh-CN]line2',
      '[ja->zh-CN]チャット',
    ]);

    // Japanese strings must have been sent ONLY with sl='ja', NEVER mixed with English or Chinese!
    const jaCalls = calls.filter((c) => c.sl === 'ja');
    expect(jaCalls).toHaveLength(1);
    expect(jaCalls[0]?.text).toContain('チャット');
    expect(jaCalls[0]?.text).toContain('招待');
    expect(jaCalls[0]?.text).not.toContain('prompt must be');
    expect(jaCalls[0]?.text).not.toContain('重新生成');

    // Full cache hit -> 0 new transport calls
    const callsBeforeCache = calls.length;
    const res2 = await svc.translateBatch(['チャット', '招待', ' を実行しました '], 'zh-CN', {
      isJapanesePage: true,
    });
    expect(res2).toEqual(['[ja->zh-CN]チャット', '[ja->zh-CN]招待', ' [ja->zh-CN]を実行しました ']);
    expect(calls).toHaveLength(callsBeforeCache);

    // Mismatched line count automatically falls back to item-by-item translation
    const res3 = await svc.translateBatch(['BROKEN BATCH', 'Hello world'], 'zh-CN');
    expect(res3).toEqual(['[auto->zh-CN]BROKEN BATCH', '[auto->zh-CN]Hello world']);
  });
});
