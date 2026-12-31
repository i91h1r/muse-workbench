import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  pruneOrphanedAccountPartitions,
  removeAccountPartitionDir,
  resolveAccountPartitionDir,
} from '../../src/main/browser/partitionCleanup';

const tempDirs: string[] = [];

function makeTempUserData(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-partition-cleanup-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('partitionCleanup', () => {
  it('completely removes a deleted account partition folder while keeping sibling accounts untouched', () => {
    const userData = makeTempUserData();
    const keepDir = path.join(userData, 'Partitions', 'account-11111111-aaaa-4bbb-8ccc-000000000001');
    const delDir = path.join(userData, 'Partitions', 'account-22222222-aaaa-4bbb-8ccc-000000000002');
    fs.mkdirSync(path.join(keepDir, 'Local Storage', 'leveldb'), { recursive: true });
    fs.mkdirSync(path.join(delDir, 'Local Storage', 'leveldb'), { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'Cookies'), 'keep-cookie');
    fs.writeFileSync(path.join(delDir, 'Cookies'), 'del-cookie');
    fs.writeFileSync(path.join(delDir, 'Local Storage', 'leveldb', '000003.log'), 'data');

    const removed = removeAccountPartitionDir(userData, '22222222-aaaa-4bbb-8ccc-000000000002');
    expect(removed).toBe(true);
    expect(fs.existsSync(delDir)).toBe(false);
    expect(fs.existsSync(path.join(keepDir, 'Cookies'))).toBe(true);
  });

  it('rejects path-traversal account IDs and unsafe storagePath overrides', () => {
    const userData = makeTempUserData();
    const outsideFile = path.join(userData, 'muse-workbench.db');
    fs.writeFileSync(outsideFile, 'precious-db');

    expect(resolveAccountPartitionDir(userData, '../muse-workbench.db')).toBeNull();
    expect(resolveAccountPartitionDir(userData, 'a/b')).toBeNull();
    expect(removeAccountPartitionDir(userData, '../muse-workbench.db')).toBe(false);
    expect(removeAccountPartitionDir(userData, 'valid-id', userData)).toBe(false);
    expect(fs.existsSync(outsideFile)).toBe(true);
  });

  it('prunes all orphaned account-* partition directories while preserving active accounts and non-account folders', () => {
    const userData = makeTempUserData();
    const partitionsRoot = path.join(userData, 'Partitions');
    const activeId = 'aaaa1111-2222-3333-4444-555566667777';
    const orphan1 = 'bbbb1111-2222-3333-4444-555566667777';
    const orphan2 = 'cccc1111-2222-3333-4444-555566667777';

    for (const folder of [`account-${activeId}`, `account-${orphan1}`, `account-${orphan2}`, 'other-cache']) {
      const dir = path.join(partitionsRoot, folder);
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(path.join(dir, 'marker.txt'), folder);
    }

    const pruned = pruneOrphanedAccountPartitions(userData, [activeId]);
    expect(pruned.sort()).toEqual([`account-${orphan1}`, `account-${orphan2}`]);
    expect(fs.existsSync(path.join(partitionsRoot, `account-${activeId}`))).toBe(true);
    expect(fs.existsSync(path.join(partitionsRoot, `account-${orphan1}`))).toBe(false);
    expect(fs.existsSync(path.join(partitionsRoot, `account-${orphan2}`))).toBe(false);
    expect(fs.existsSync(path.join(partitionsRoot, 'other-cache'))).toBe(true);
  });
});
