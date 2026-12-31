import { describe, expect, it } from 'vitest';
import { openAppDatabase } from '../../src/main/storage/database';
import { AppRepositories } from '../../src/main/storage/repositories';
import { SecretVault } from '../../src/main/storage/vault';

function makeMemoryVault(failDecrypt = false): SecretVault {
  return new SecretVault({
    isEncryptionAvailable: () => true,
    encryptString: (s: string) => Buffer.from(`v1:${s}`, 'utf8'),
    decryptString: (b: Buffer) => {
      if (failDecrypt) throw new Error('Keychain ACL denied');
      return b.toString('utf8').replace(/^v1:/, '');
    },
  });
}

describe('AppRepositories', () => {
  it('creates, updates, and deletes accounts while preserving archived asset records', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());

    const acc = repos.upsertAccount({
      name: 'Muse-A',
      groupName: '默认分组',
      proxyMode: 'node',
      boundNodeName: '美国洛杉矶08 | 三网推荐',
    });

    repos.insertAsset({
      accountId: acc.id,
      accountNameSnapshot: acc.name,
      groupNameSnapshot: acc.groupName,
      filename: 'clip.mp4',
      filePath: '/tmp/clip.mp4',
      mimeType: 'video/mp4',
      mediaType: 'video',
      fileSizeBytes: 1024,
      sourceUrl: 'https://muse.ai/video/1',
    });

    repos.deleteAccount(acc.id);
    expect(repos.listAccounts()).toHaveLength(0);

    const assets = repos.listAssets();
    expect(assets).toHaveLength(1);
    expect(assets[0]?.accountNameSnapshot).toBe('Muse-A');
    expect(assets[0]?.filename).toBe('clip.mp4');
    db.close();
  });

  it('gracefully reports decrypt_failed on node source when Keychain ACL changes', () => {
    const db = openAppDatabase(':memory:');
    const writerRepos = new AppRepositories(db, makeMemoryVault(false));
    writerRepos.saveNodeSource({
      kind: 'yaml',
      name: '赔钱.yaml',
      rawYaml: 'proxies:\n  - name: US-1',
      nodeCount: 1,
    });

    const brokenRepos = new AppRepositories(db, makeMemoryVault(true));
    const rawResult = brokenRepos.getActiveNodeSourceRaw();
    expect(rawResult).not.toBeNull();
    expect(rawResult?.yamlResult.ok).toBe(false);
    if (rawResult && !rawResult.yamlResult.ok) {
      expect(rawResult.yamlResult.reason).toBe('decrypt_failed');
    }
    expect(brokenRepos.getActiveNodeSourceMeta()?.decryptFailed).toBe(true);
    db.close();
  });

  it('persists and updates settings with default archiveRoot', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());
    const defaults = repos.getSettings();
    expect(defaults.archiveRoot).toContain('MuseWorkbenchAssets');
    expect(defaults.archiveLayout).toBe('date_account');

    const updated = repos.updateSettings({ archiveLayout: 'account_date' });
    expect(updated.archiveLayout).toBe('account_date');
    expect(updated.downloadProxyNodeName).toBeNull();

    const withDownloadNode = repos.updateSettings({
      downloadProxyNodeName: '美国05 | 合适下载使用',
    });
    expect(withDownloadNode.downloadProxyNodeName).toBe('美国05 | 合适下载使用');

    const cleared = repos.updateSettings({ downloadProxyNodeName: null });
    expect(cleared.downloadProxyNodeName).toBeNull();
    db.close();
  });

  it('stores, updates, lists, and deletes multiple subscription and yaml node sources independently', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());

    const subA = repos.saveNodeSource({
      kind: 'subscription',
      name: '订阅A',
      subscriptionUrl: 'https://a.example/sub/1',
      rawYaml: 'proxies:\n  - name: US-01',
      nodeCount: 1,
    });
    const subB = repos.saveNodeSource({
      kind: 'subscription',
      name: '订阅B',
      subscriptionUrl: 'https://b.example/sub/2',
      rawYaml: 'proxies:\n  - name: JP-01',
      nodeCount: 1,
    });
    const yamlC = repos.saveNodeSource({
      kind: 'yaml',
      name: 'backup.yaml',
      rawYaml: 'proxies:\n  - name: SG-01',
      nodeCount: 1,
    });

    expect(subA.id).not.toBe(subB.id);
    expect(repos.listNodeSourcesMeta().map((s) => s.name)).toEqual(['订阅A', '订阅B', 'backup.yaml']);

    // Re-importing the exact same subscription URL updates in place instead of duplicating
    const subAUpdated = repos.saveNodeSource({
      kind: 'subscription',
      name: '订阅A-更新',
      subscriptionUrl: 'https://a.example/sub/1',
      rawYaml: 'proxies:\n  - name: US-01\n  - name: US-02',
      nodeCount: 2,
    });
    expect(subAUpdated.id).toBe(subA.id);
    expect(repos.listNodeSourcesMeta()).toHaveLength(3);
    expect(repos.getNodeSourceRaw(subA.id)?.meta.nodeCount).toBe(2);

    // Deleting one source keeps the others intact
    repos.deleteNodeSource(subB.id);
    expect(repos.listNodeSourcesMeta().map((s) => s.id)).toEqual([subA.id, yamlC.id]);
    db.close();
  });

  it('persists per-account downloadDir, preserves it on partial updates, and allows clearing back to null', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());

    const created = repos.upsertAccount({
      name: 'Muse-01',
      proxyMode: 'node',
      boundNodeName: 'JP-01',
      downloadDir: '/tmp/custom-muse-01',
    });
    expect(created.downloadDir).toBe('/tmp/custom-muse-01');

    // Partial update (e.g. auto-assign node) omitting downloadDir must preserve existing custom folder
    const reassigned = repos.upsertAccount({
      id: created.id,
      name: created.name,
      proxyMode: 'node',
      boundNodeName: 'US-02',
    });
    expect(reassigned.downloadDir).toBe('/tmp/custom-muse-01');

    // Explicitly passing null clears back to global default
    const cleared = repos.upsertAccount({
      id: created.id,
      name: created.name,
      proxyMode: 'node',
      boundNodeName: 'US-02',
      downloadDir: null,
    });
    expect(cleared.downloadDir).toBeNull();
    db.close();
  });

  it('batch-updates downloadDir for selected accounts without disturbing unselected ones', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());

    const a1 = repos.upsertAccount({ name: 'Muse-01', proxyMode: 'node', downloadDir: '/tmp/old-1' });
    const a2 = repos.upsertAccount({ name: 'Muse-02', proxyMode: 'node' });
    const a3 = repos.upsertAccount({ name: 'Muse-03', proxyMode: 'node', downloadDir: '/tmp/keep-3' });

    const count = repos.batchSetAccountDownloadDirs([
      { accountId: a1.id, downloadDir: '/tmp/project/Muse-01' },
      { accountId: a2.id, downloadDir: '/tmp/project/Muse-02' },
    ]);
    expect(count).toBe(2);
    expect(repos.getAccount(a1.id)?.downloadDir).toBe('/tmp/project/Muse-01');
    expect(repos.getAccount(a2.id)?.downloadDir).toBe('/tmp/project/Muse-02');
    expect(repos.getAccount(a3.id)?.downloadDir).toBe('/tmp/keep-3');

    const clearedCount = repos.batchSetAccountDownloadDirs([
      { accountId: a1.id, downloadDir: null },
    ]);
    expect(clearedCount).toBe(1);
    expect(repos.getAccount(a1.id)?.downloadDir).toBeNull();
    expect(repos.getAccount(a2.id)?.downloadDir).toBe('/tmp/project/Muse-02');
    db.close();
  });

  it('persists, normalizes, preserves, and clears per-account museEmail cleanly', () => {
    const db = openAppDatabase(':memory:');
    const repos = new AppRepositories(db, makeMemoryVault());

    const acc = repos.upsertAccount({ name: 'Muse-01', proxyMode: 'node', boundNodeName: 'JP-01' });
    expect(acc.museEmail).toBeNull();

    repos.updateAccountMuseEmail(acc.id, '  Alice.Creator@FexPost.COM ');
    expect(repos.getAccount(acc.id)?.museEmail).toBe('alice.creator@fexpost.com');

    // Unrelated upsertAccount updates must preserve existing museEmail
    const updated = repos.upsertAccount({
      id: acc.id,
      name: acc.name,
      proxyMode: 'node',
      boundNodeName: 'US-02',
    });
    expect(updated.museEmail).toBe('alice.creator@fexpost.com');

    // Clearing back to null works cleanly
    repos.updateAccountMuseEmail(acc.id, null);
    expect(repos.getAccount(acc.id)?.museEmail).toBeNull();
    db.close();
  });
});
