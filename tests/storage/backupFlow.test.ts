import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { InvalidPassphraseError } from '../../src/main/storage/backupCrypto';
import { exportConfigToFile, importConfigFromFile } from '../../src/main/storage/backupService';
import { openAppDatabase } from '../../src/main/storage/database';
import { AppRepositories } from '../../src/main/storage/repositories';
import { SecretVault } from '../../src/main/storage/vault';

function makeEnv(prefix: string) {
  const db = openAppDatabase(':memory:');
  const vault = new SecretVault({
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(`${prefix}:${s}`, 'utf8'),
    decryptString: (b) => {
      const text = b.toString('utf8');
      if (!text.startsWith(`${prefix}:`)) throw new Error('wrong key');
      return text.slice(prefix.length + 1);
    },
  });
  return { db, repos: new AppRepositories(db, vault) };
}

describe('backupService', () => {
  it('exports plain readable JSON without secrets and imports account metadata', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-backup-'));
    const src = makeEnv('macA');
    const dst = makeEnv('macB');

    try {
      src.repos.saveNodeSource({
        kind: 'subscription',
        name: '机场A',
        subscriptionUrl: 'https://sub.secret.example/token=XYZ999',
        rawYaml: 'proxies:\n  - name: "US-01"\n    type: vless\n    server: a.example\n    port: 443\n    uuid: secret-uuid',
        nodeCount: 1,
      });
      const mp = src.repos.upsertManualProxy({
        name: '住宅1',
        protocol: 'socks5',
        host: '1.2.3.4',
        port: 1080,
        username: 'u1',
        password: 'manual-secret-password',
      });
      src.repos.upsertAccount({
        name: 'Muse-01',
        groupName: '美区',
        proxyMode: 'node',
        boundNodeName: 'US-01',
      });
      src.repos.upsertAccount({
        name: 'Muse-02',
        groupName: '住宅',
        proxyMode: 'manual',
        manualProxyId: mp.id,
      });

      const plainPath = path.join(dir, 'plain.json');
      await exportConfigToFile({ repos: src.repos }, { targetPath: plainPath, includeSecrets: false });
      const rawPlain = fs.readFileSync(plainPath, 'utf8');
      expect(rawPlain).not.toContain('XYZ999');
      expect(rawPlain).not.toContain('secret-uuid');
      expect(rawPlain).not.toContain('manual-secret-password');

      const imported = await importConfigFromFile({ repos: dst.repos }, { sourcePath: plainPath });
      expect(imported.importedAccounts).toBe(2);
      expect(imported.importedNodeSource).toBe(false);
      expect(dst.repos.listAccounts().map((a) => a.name)).toEqual(['Muse-01', 'Muse-02']);

      // Encrypted .musebackup requires non-empty passphrase
      const encPath = path.join(dir, 'full.musebackup');
      await expect(
        exportConfigToFile({ repos: src.repos }, { targetPath: encPath, includeSecrets: true }),
      ).rejects.toThrow();

      await exportConfigToFile(
        { repos: src.repos },
        { targetPath: encPath, includeSecrets: true, passphrase: 'mac-migration-pass' },
      );
      const rawEnc = fs.readFileSync(encPath, 'utf8');
      expect(rawEnc).not.toContain('XYZ999');
      expect(rawEnc).not.toContain('secret-uuid');
      expect(rawEnc).not.toContain('manual-secret-password');

      // Wrong passphrase rejected
      await expect(
        importConfigFromFile({ repos: dst.repos }, { sourcePath: encPath, passphrase: 'wrong' }),
      ).rejects.toThrow(InvalidPassphraseError);

      // Correct passphrase restores full node source + manual proxy secrets into a fresh Mac vault
      const dst2 = makeEnv('macC');
      try {
        const encImported = await importConfigFromFile(
          { repos: dst2.repos },
          { sourcePath: encPath, passphrase: 'mac-migration-pass' },
        );
        expect(encImported.importedAccounts).toBe(2);
        expect(encImported.importedNodeSource).toBe(true);
        expect(encImported.importedManualProxies).toBe(1);

        const nodeRaw = dst2.repos.getActiveNodeSourceRaw();
        expect(nodeRaw?.yamlResult).toEqual({
          ok: true,
          value: expect.stringContaining('secret-uuid'),
        });
        const manualRestored = dst2.repos.listManualProxiesWithSecrets();
        expect(manualRestored[0]?.passwordResult).toEqual({ ok: true, value: 'manual-secret-password' });
      } finally {
        dst2.db.close();
      }
    } finally {
      src.db.close();
      dst.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('refuses silent secret loss when vault decryption fails during encrypted export, and does not overwrite valid node_sources with malformed backup YAML', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-backup-guard-'));
    const db = openAppDatabase(':memory:');
    const goodVault = new SecretVault({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`k1:${s}`, 'utf8'),
      decryptString: (b) => {
        const t = b.toString('utf8');
        if (!t.startsWith('k1:')) throw new Error('keychain ACL mismatch');
        return t.slice(3);
      },
    });
    const brokenVault = new SecretVault({
      isEncryptionAvailable: () => true,
      encryptString: (s) => Buffer.from(`k2:${s}`, 'utf8'),
      decryptString: () => {
        throw new Error('keychain ACL mismatch');
      },
    });

    try {
      const reposGood = new AppRepositories(db, goodVault);
      reposGood.saveNodeSource({
        kind: 'yaml',
        name: 'ValidPool',
        rawYaml: 'proxies:\n  - name: "US-01"\n    type: vless\n    server: a.example\n    port: 443',
        subscriptionUrl: null,
        nodeCount: 1,
      });

      // Reading same DB with broken keychain vault: exporting includeSecrets must reject loudly
      const reposBroken = new AppRepositories(db, brokenVault);
      const outPath = path.join(dir, 'fail.musebackup');
      await expect(
        exportConfigToFile({ repos: reposBroken }, { targetPath: outPath, includeSecrets: true, passphrase: 'pw' }),
      ).rejects.toThrow(/解密|钥匙串/);

      // Importing a backup with malformed YAML must reject and preserve existing valid node_sources
      const { encryptBackupPayload } = await import('../../src/main/storage/backupCrypto');
      const badBackupPath = path.join(dir, 'bad-yaml.musebackup');
      const encryptedBad = encryptBackupPayload(
        {
          exportedAt: new Date().toISOString(),
          accounts: [],
          nodeSource: {
            kind: 'yaml',
            name: 'CorruptPool',
            subscriptionUrl: null,
            rawYaml: 'proxies: [broken',
          },
          manualProxies: [],
        },
        'pw',
      );
      fs.writeFileSync(badBackupPath, encryptedBad, 'utf8');

      await expect(
        importConfigFromFile({ repos: reposGood }, { sourcePath: badBackupPath, passphrase: 'pw' }),
      ).rejects.toThrow(/YAML/);
      expect(reposGood.getActiveNodeSourceMeta()?.name).toBe('ValidPool');
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('exports and restores multiple subscription node sources cleanly in encrypted backups', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-backup-multi-'));
    const src = makeEnv('mac1');
    const dst = makeEnv('mac2');

    try {
      src.repos.saveNodeSource({
        kind: 'subscription',
        name: '主力订阅',
        subscriptionUrl: 'https://sub1.example/a',
        rawYaml: 'proxies:\n  - name: "US-01"\n    type: vless\n    server: a.example\n    port: 443',
        nodeCount: 1,
      });
      src.repos.saveNodeSource({
        kind: 'subscription',
        name: '备用订阅',
        subscriptionUrl: 'https://sub2.example/b',
        rawYaml: 'proxies:\n  - name: "JP-01"\n    type: vless\n    server: b.example\n    port: 443',
        nodeCount: 1,
      });

      const encPath = path.join(dir, 'multi.musebackup');
      await exportConfigToFile(
        { repos: src.repos },
        { targetPath: encPath, includeSecrets: true, passphrase: 'pw' },
      );

      const res = await importConfigFromFile(
        { repos: dst.repos },
        { sourcePath: encPath, passphrase: 'pw' },
      );
      expect(res.importedNodeSource).toBe(true);
      expect(dst.repos.listNodeSourcesMeta().map((s) => s.name)).toEqual(['主力订阅', '备用订阅']);
    } finally {
      src.db.close();
      dst.db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
