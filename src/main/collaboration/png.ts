import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { detectMediaFromMagicBytes } from '../downloads/pageMediaScanner';

const run = promisify(execFile);
const cap = 128 * 1024 * 1024;

// 校验整个文件的块边界和 CRC，截断的数据即使有 PNG 签名也不能交回。
function checkedPng(data: Buffer) {
  const invalid = new Error('PNG 成品损坏或不完整');
  if (data.length > cap || detectMediaFromMagicBytes(data)?.ext !== '.png') throw invalid;
  let pixels = false;
  for (let offset = 8; offset + 12 <= data.length;) {
    const size = data.readUInt32BE(offset);
    const end = offset + 8 + size;
    if (end + 4 > data.length || crc32(data.subarray(offset + 4, end)) !== data.readUInt32BE(end)) throw invalid;
    const kind = data.toString('ascii', offset + 4, offset + 8);
    if (offset === 8 && (kind !== 'IHDR' || size !== 13 || !data.readUInt32BE(16) || !data.readUInt32BE(20))) throw invalid;
    if (kind === 'IDAT' && size) pixels = true;
    if (kind === 'IEND') {
      if (size || !pixels || end + 4 !== data.length) throw invalid;
      return data;
    }
    offset = end + 4;
  }
  throw invalid;
}

// 移植 lichao199208/muse2api 4cbb627 的 _png_bytes 交付逻辑，使用 macOS 原生图像解码。
// MIT · Copyright (c) 2026 MUSE2API Authors，见 resources/LICENSE.muse2api。
export async function asPng(data: Buffer) {
  const ext = detectMediaFromMagicBytes(data)?.ext;
  if (ext === '.png') return checkedPng(data);
  if (data.length > cap || (ext !== '.webp' && ext !== '.jpg')) throw new Error('无法确认 PNG 成品的原图格式');
  const dir = await mkdtemp(join(tmpdir(), 'muse-png-'));
  try {
    const src = join(dir, 'input' + ext);
    const out = join(dir, 'image.png');
    await writeFile(src, data, { flag: 'wx', mode: 0o600 });
    const options = { cwd: dir, timeout: 30000, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin', LANG: 'C' } };
    const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', src], options);
    const width = Number(stdout.match(/pixelWidth: (\d+)/)?.[1]);
    const height = Number(stdout.match(/pixelHeight: (\d+)/)?.[1]);
    if (!width || !height || width * height * 4 > cap) throw new Error();
    await run('/usr/bin/sips', ['-s', 'format', 'png', src, '--out', out], options);
    if ((await stat(out)).size > cap) throw new Error();
    const result = checkedPng(await readFile(out));
    if (result.readUInt32BE(16) !== width || result.readUInt32BE(20) !== height) throw new Error();
    return result;
  } catch {
    throw new Error('原图无法完整转为 PNG，请核对格式、尺寸和文件大小');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function checkedJpeg(data: Buffer) {
  const invalid = new Error('JPEG 成品损坏或不完整');
  if (
    data.length < 4 ||
    data.length > cap ||
    detectMediaFromMagicBytes(data)?.ext !== '.jpg' ||
    data[data.length - 2] !== 0xff ||
    data[data.length - 1] !== 0xd9
  ) {
    throw invalid;
  }
  return data;
}

/** 目标为 .jpg/.jpeg 而 Muse 返回 PNG/WebP 时，自动通过 macOS 原生 sips 无损尺寸转码为高质量 JPEG。 */
export async function asJpeg(data: Buffer) {
  const ext = detectMediaFromMagicBytes(data)?.ext;
  if (ext === '.jpg') return checkedJpeg(data);
  if (data.length > cap || (ext !== '.png' && ext !== '.webp')) {
    throw new Error('无法确认 JPEG 成品的原图格式');
  }
  const dir = await mkdtemp(join(tmpdir(), 'muse-jpg-'));
  try {
    const src = join(dir, 'input' + ext);
    const out = join(dir, 'image.jpg');
    await writeFile(src, data, { flag: 'wx', mode: 0o600 });
    const options = { cwd: dir, timeout: 30000, maxBuffer: 65536, env: { PATH: '/usr/bin:/bin', LANG: 'C' } };
    const { stdout } = await run('/usr/bin/sips', ['-g', 'pixelWidth', '-g', 'pixelHeight', src], options);
    const width = Number(stdout.match(/pixelWidth: (\d+)/)?.[1]);
    const height = Number(stdout.match(/pixelHeight: (\d+)/)?.[1]);
    if (!width || !height || width * height * 4 > cap) throw new Error();
    await run('/usr/bin/sips', ['-s', 'format', 'jpeg', '-s', 'formatOptions', '92', src, '--out', out], options);
    if ((await stat(out)).size > cap) throw new Error();
    return checkedJpeg(await readFile(out));
  } catch {
    throw new Error('原图无法完整转为 JPEG，请核对格式、尺寸和文件大小');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
