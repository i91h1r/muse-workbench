import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ProtocolHandler = (request: Request) => Response | Promise<Response>;
let registeredHandler: ProtocolHandler | null = null;

vi.mock('electron', () => ({
  protocol: {
    registerSchemesAsPrivileged: vi.fn(),
    handle: vi.fn((_scheme: string, handler: ProtocolHandler) => {
      registeredHandler = handler;
    }),
  },
}));

import {
  guessContentType,
  registerMediaProtocol,
  resolveProjectMediaPath,
} from '../../src/main/downloads/mediaProtocol';
import type { AppRepositories } from '../../src/main/storage/repositories';

describe('mediaProtocol', () => {
  let tmpDir: string;
  let projectRoot: string;
  let outsideDir: string;

  beforeEach(() => {
    registeredHandler = null;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-media-proto-'));
    projectRoot = path.join(tmpDir, 'project-a');
    outsideDir = path.join(tmpDir, 'outside');
    fs.mkdirSync(path.join(projectRoot, 'downloads'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });
  });

  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('guesses content types for image, video, and native audio formats', () => {
    expect(guessContentType('frame.png')).toBe('image/png');
    expect(guessContentType('photo.JPG')).toBe('image/jpeg');
    expect(guessContentType('shot.webp')).toBe('image/webp');
    expect(guessContentType('still.avif')).toBe('image/avif');
    expect(guessContentType('clip.mp4')).toBe('video/mp4');
    expect(guessContentType('clip.webm')).toBe('video/webm');
    expect(guessContentType('clip.mov')).toBe('video/quicktime');
    expect(guessContentType('voice.wav')).toBe('audio/wav');
    expect(guessContentType('bgm.mp3')).toBe('audio/mpeg');
    expect(guessContentType('voice.m4a')).toBe('audio/mp4');
    expect(guessContentType('sfx.ogg')).toBe('audio/ogg');
    expect(guessContentType('master.flac')).toBe('audio/flac');
    expect(guessContentType('track.aac')).toBe('audio/aac');
  });

  it('allows media files inside connected project roots and blocks traversal, symlinks, and non-media', () => {
    const validWav = path.join(projectRoot, 'downloads', 'voice.wav');
    const validPng = path.join(projectRoot, 'downloads', 'frame.png');
    const secretEnv = path.join(projectRoot, '.env');
    const outsidePng = path.join(outsideDir, 'leak.png');
    const escapingLink = path.join(projectRoot, 'downloads', 'escape.png');
    const maskedSecretLink = path.join(projectRoot, 'downloads', 'masked.png');

    fs.writeFileSync(validWav, 'RIFF1234WAVE');
    fs.writeFileSync(validPng, 'PNGDATA');
    fs.writeFileSync(secretEnv, 'API_KEY=secret');
    fs.writeFileSync(outsidePng, 'OUTSIDE');
    fs.symlinkSync(outsidePng, escapingLink);
    fs.symlinkSync(secretEnv, maskedSecretLink);

    expect(resolveProjectMediaPath(validWav, [projectRoot])).toEqual({
      ok: true,
      filePath: fs.realpathSync(validWav),
    });
    expect(resolveProjectMediaPath(validPng, [projectRoot])).toEqual({
      ok: true,
      filePath: fs.realpathSync(validPng),
    });

    // Relative / empty paths -> 400
    expect(resolveProjectMediaPath('', [projectRoot])).toMatchObject({ ok: false, status: 400 });
    expect(resolveProjectMediaPath('downloads/voice.wav', [projectRoot])).toMatchObject({ ok: false, status: 400 });

    // Non-media file inside project -> 403
    expect(resolveProjectMediaPath(secretEnv, [projectRoot])).toMatchObject({ ok: false, status: 403 });

    // Missing media file -> 404
    expect(resolveProjectMediaPath(path.join(projectRoot, 'downloads', 'missing.mp4'), [projectRoot])).toMatchObject({
      ok: false,
      status: 404,
    });

    // Outside project / path traversal -> 403
    expect(resolveProjectMediaPath(outsidePng, [projectRoot])).toMatchObject({ ok: false, status: 403 });
    expect(resolveProjectMediaPath(path.join(projectRoot, '..', 'outside', 'leak.png'), [projectRoot])).toMatchObject({
      ok: false,
      status: 403,
    });

    // Symlink escaping project root -> 403
    expect(resolveProjectMediaPath(escapingLink, [projectRoot])).toMatchObject({ ok: false, status: 403 });

    // Symlink named .png pointing to non-media .env -> 403
    expect(resolveProjectMediaPath(maskedSecretLink, [projectRoot])).toMatchObject({ ok: false, status: 403 });
  });

  it('serves project media over muse-media://project with full, HEAD, and 206 Range responses', async () => {
    const audioPath = path.join(projectRoot, 'downloads', 'EP03_VO.wav');
    const payload = Buffer.from('RIFF0123WAVEfmt ');
    fs.writeFileSync(audioPath, payload);

    const fakeRepos = {
      getAsset: vi.fn(() => null),
    } as unknown as AppRepositories;

    registerMediaProtocol(fakeRepos, () => [projectRoot]);
    expect(registeredHandler).toBeTypeOf('function');

    const url = `muse-media://project?path=${encodeURIComponent(audioPath)}&v=123`;

    // Full 200 GET
    const resFull = await registeredHandler!(new Request(url));
    expect(resFull.status).toBe(200);
    expect(resFull.headers.get('Content-Type')).toBe('audio/wav');
    expect(resFull.headers.get('Accept-Ranges')).toBe('bytes');
    expect(resFull.headers.get('Content-Length')).toBe(String(payload.length));
    expect(Buffer.from(await resFull.arrayBuffer()).toString()).toBe(payload.toString());

    // 206 Range GET (required for video/audio seek bar)
    const resRange = await registeredHandler!(new Request(url, { headers: { range: 'bytes=0-3' } }));
    expect(resRange.status).toBe(206);
    expect(resRange.headers.get('Content-Range')).toBe(`bytes 0-3/${payload.length}`);
    expect(resRange.headers.get('Content-Length')).toBe('4');
    expect(Buffer.from(await resRange.arrayBuffer()).toString()).toBe('RIFF');

    // HEAD
    const resHead = await registeredHandler!(new Request(url, { method: 'HEAD' }));
    expect(resHead.status).toBe(200);
    expect(resHead.headers.get('Content-Length')).toBe(String(payload.length));

    // Outside connected project -> 403
    const outsideFile = path.join(outsideDir, 'x.mp4');
    fs.writeFileSync(outsideFile, 'nope');
    const resDenied = await registeredHandler!(
      new Request(`muse-media://project?path=${encodeURIComponent(outsideFile)}`),
    );
    expect(resDenied.status).toBe(403);
  });
});
