export interface SafeStorageAdapter {
  isEncryptionAvailable(): boolean;
  encryptString(plain: string): Buffer;
  decryptString(buf: Buffer): string;
}

export type DecryptResult =
  | { ok: true; value: string }
  | { ok: false; reason: 'unavailable' | 'decrypt_failed'; errorMessage: string };

export class SecretVault {
  constructor(private readonly adapter: SafeStorageAdapter) {}

  isAvailable(): boolean {
    try {
      return this.adapter.isEncryptionAvailable();
    } catch {
      return false;
    }
  }

  encrypt(plain: string): string {
    if (!this.isAvailable()) {
      throw new Error('OS Keychain encryption is unavailable');
    }
    const encrypted = this.adapter.encryptString(plain);
    return encrypted.toString('base64');
  }

  decrypt(encoded: string): DecryptResult {
    if (!this.isAvailable()) {
      return {
        ok: false,
        reason: 'unavailable',
        errorMessage: '系统钥匙串加密服务当前不可用',
      };
    }
    try {
      const buf = Buffer.from(encoded, 'base64');
      const value = this.adapter.decryptString(buf);
      return { ok: true, value };
    } catch {
      // Never echo ciphertext or OS error payloads that may contain secret fragments
      return {
        ok: false,
        reason: 'decrypt_failed',
        errorMessage: '本地钥匙串无法解密旧凭证（可能因重新打包导致签名变化），请重新导入或从加密备份恢复',
      };
    }
  }
}
