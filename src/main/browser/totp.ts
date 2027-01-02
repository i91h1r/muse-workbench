import { createHmac } from 'node:crypto';
import { normalizeBase32Secret } from '../../shared/museBatchImport';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/**
 * 将规范化后的 Base32 密钥解码为原始字节（RFC 4648）。
 * 仅在本地内存中用于离线计算 RFC 6238 TOTP，绝不上传至任何第三方网站。
 */
export function decodeBase32(rawSecret: string): Buffer {
  const normalized = normalizeBase32Secret(rawSecret);
  if (!normalized) {
    throw new Error('无效的 Base32 2FA 密钥');
  }
  const clean = normalized.replace(/=+$/, '');
  const bytes: number[] = [];
  let bits = 0;
  let value = 0;

  for (let i = 0; i < clean.length; i++) {
    const idx = BASE32_ALPHABET.indexOf(clean[i]!);
    if (idx < 0) {
      throw new Error('无效的 Base32 字符');
    }
    value = (value << 5) | idx;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/**
 * 计算 RFC 6238 / RFC 4226 TOTP 动态验证码（HMAC-SHA1，默认 30 秒周期、6 位数字）。
 */
export function generateTotpCode(
  rawSecret: string,
  nowMs: number = Date.now(),
  stepSec: number = 30,
  digits: number = 6,
): string {
  const key = decodeBase32(rawSecret);
  const counter = BigInt(Math.floor(nowMs / 1000 / stepSec));
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(counter, 0);

  const hmac = createHmac('sha1', key).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary =
    ((hmac[offset]! & 0x7f) << 24) |
    ((hmac[offset + 1]! & 0xff) << 16) |
    ((hmac[offset + 2]! & 0xff) << 8) |
    (hmac[offset + 3]! & 0xff);
  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, '0');
}

/** 当前 30 秒 TOTP 窗口剩余有效秒数（范围 1..stepSec）。 */
export function totpSecondsRemaining(nowMs: number = Date.now(), stepSec: number = 30): number {
  const elapsed = Math.floor(nowMs / 1000) % stepSec;
  return stepSec - elapsed;
}
