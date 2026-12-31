import { describe, expect, it } from 'vitest';
import { SecretVault } from '../../src/main/storage/vault';

describe('SecretVault', () => {
  it('round-trips encrypted secrets via adapter', () => {
    const adapter = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(`enc:${s}`, 'utf8'),
      decryptString: (b: Buffer) => b.toString('utf8').replace(/^enc:/, ''),
    };
    const vault = new SecretVault(adapter);
    const cipher = vault.encrypt('vless-secret-uuid');
    expect(cipher).not.toContain('vless-secret-uuid');
    expect(vault.decrypt(cipher)).toEqual({ ok: true, value: 'vless-secret-uuid' });
  });

  it('returns decrypt_failed instead of throwing when Keychain ACL changes', () => {
    const adapter = {
      isEncryptionAvailable: () => true,
      encryptString: (s: string) => Buffer.from(s, 'utf8'),
      decryptString: () => {
        throw new Error('Error while decrypting the ciphertext provided to safeStorage.decryptString.');
      },
    };
    const vault = new SecretVault(adapter);
    const result = vault.decrypt(Buffer.from('stale').toString('base64'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('decrypt_failed');
      expect(result.errorMessage).not.toContain('stale');
    }
  });

  it('returns unavailable when OS encryption is unavailable', () => {
    const adapter = {
      isEncryptionAvailable: () => false,
      encryptString: () => Buffer.alloc(0),
      decryptString: () => '',
    };
    const vault = new SecretVault(adapter);
    expect(() => vault.encrypt('secret')).toThrow();
    const result = vault.decrypt(Buffer.from('x').toString('base64'));
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.reason).toBe('unavailable');
    }
  });
});
