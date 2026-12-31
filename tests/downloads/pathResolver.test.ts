import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ArchivePathResolver,
  inferExtensionFromMime,
  inferMediaType,
  sanitizePathSegment,
} from '../../src/main/downloads/pathResolver';

describe('ArchivePathResolver', () => {
  it('sanitizes traversal and illegal macOS path chars in account names', () => {
    expect(sanitizePathSegment('../../etc:passwd/evil')).toBe('etc_passwd_evil');
    expect(sanitizePathSegment('   ')).toBe('account');
    expect(sanitizePathSegment('账号 A | 美国08')).toBe('账号 A _ 美国08');
  });

  it('prevents overwrite across concurrent same-name downloads and infers extension for blob downloads', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-assets-'));
    try {
      const resolver = new ArchivePathResolver();
      const fixedDate = new Date('2026-12-26T10:00:00Z');

      const first = resolver.resolveUniquePath({
        archiveRoot: root,
        layout: 'date_account',
        accountName: '../../账号01',
        rawFilename: 'video.mp4',
        mimeType: 'video/mp4',
        now: fixedDate,
      });
      const second = resolver.resolveUniquePath({
        archiveRoot: root,
        layout: 'date_account',
        accountName: '../../账号01',
        rawFilename: 'video.mp4',
        mimeType: 'video/mp4',
        now: fixedDate,
      });

      expect(path.resolve(first.finalPath).startsWith(path.resolve(root) + path.sep)).toBe(true);
      expect(first.finalFilename).toBe('video.mp4');
      expect(second.finalFilename).toBe('video (2).mp4');
      expect(first.tempPath.endsWith('.downloading')).toBe(true);

      const blob = resolver.resolveUniquePath({
        archiveRoot: root,
        layout: 'flat',
        accountName: '账号01',
        rawFilename: 'blob',
        mimeType: 'video/mp4',
        now: fixedDate,
      });
      expect(blob.finalFilename.endsWith('.mp4')).toBe(true);
      expect(inferExtensionFromMime('image/webp')).toBe('.webp');
      expect(inferMediaType('video/mp4', 'a.mp4')).toBe('video');
      expect(inferMediaType('application/octet-stream', 'clip.mov')).toBe('video');
      expect(inferMediaType('image/png', 'pic.png')).toBe('image');

      // Long >80-char filename must preserve extension instead of truncating .mp4 off
      const longName = `${'very_long_muse_generated_video_segment_'.repeat(3)}final.mp4`;
      const longResolved = resolver.resolveUniquePath({
        archiveRoot: root,
        layout: 'flat',
        accountName: '账号01',
        rawFilename: longName,
        mimeType: 'video/mp4',
        now: fixedDate,
      });
      expect(longResolved.finalFilename.endsWith('.mp4')).toBe(true);
      expect(longResolved.finalFilename.length).toBeLessThanOrEqual(84);

      resolver.releaseReservation(first.finalPath);
      resolver.releaseReservation(second.finalPath);
      resolver.releaseReservation(longResolved.finalPath);
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});
