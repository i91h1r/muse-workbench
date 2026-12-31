import { describe, expect, it } from 'vitest';
import {
  InvalidPassphraseError,
  decryptBackupPayload,
  encryptBackupPayload,
  sanitizeExportJson,
  type BackupPayload,
} from '../../src/main/storage/backupCrypto';

const samplePayload: BackupPayload = {
  exportedAt: '2026-12-26T10:00:00.000Z',
  accounts: [
    {
      name: 'Muse-01',
      groupName: 'US组',
      notes: '主力视频号',
      colorTag: '#3b82f6',
      proxyMode: 'node',
      boundNodeName: '美国洛杉矶08 | 三网推荐',
      manualProxyName: null,
    },
  ],
  nodeSource: {
    kind: 'subscription',
    name: '主订阅',
    subscriptionUrl: 'https://sub.example.com/clash?token=SUPER_SECRET_TOKEN',
    rawYaml: 'proxies:\n  - name: "美国洛杉矶08 | 三网推荐"\n    type: vless\n    uuid: secret-uuid-1234',
  },
  manualProxies: [
    {
      name: '住宅IP-1',
      protocol: 'socks5',
      host: '1.2.3.4',
      port: 1080,
      username: 'alice',
      password: 'top-secret-password',
    },
  ],
};

describe('backupCrypto', () => {
  it('encrypts with scrypt + AES-256-GCM without leaking secrets in plaintext', () => {
    const encrypted = encryptBackupPayload(samplePayload, 'my-strong-pass');
    expect(encrypted).not.toContain('SUPER_SECRET_TOKEN');
    expect(encrypted).not.toContain('secret-uuid-1234');
    expect(encrypted).not.toContain('top-secret-password');

    const envelope = JSON.parse(encrypted);
    expect(envelope.format).toBe('musebackup');
    expect(envelope.version).toBe(1);
    expect(envelope.kdf).toBe('scrypt');
    expect(envelope.cipher).toBe('aes-256-gcm');

    const restored = decryptBackupPayload(encrypted, 'my-strong-pass');
    expect(restored).toEqual(samplePayload);
  });

  it('rejects wrong passphrase with InvalidPassphraseError', () => {
    const encrypted = encryptBackupPayload(samplePayload, 'correct-pass');
    expect(() => decryptBackupPayload(encrypted, 'wrong-pass')).toThrow(InvalidPassphraseError);
  });

  it('strips all secrets in sanitizeExportJson', () => {
    const plain = sanitizeExportJson(samplePayload);
    const serialized = JSON.stringify(plain);
    expect(serialized).not.toContain('SUPER_SECRET_TOKEN');
    expect(serialized).not.toContain('secret-uuid-1234');
    expect(serialized).not.toContain('top-secret-password');
    expect(plain.accounts[0]?.boundNodeName).toBe('美国洛杉矶08 | 三网推荐');
    expect(plain.manualProxies[0]?.host).toBe('1.2.3.4');
  });
});
