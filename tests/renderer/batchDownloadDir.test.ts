import { describe, expect, it } from 'vitest';
import { buildBatchDownloadDirUpdates } from '../../src/renderer/src/utils/batchDownloadDir';

describe('buildBatchDownloadDirUpdates', () => {
  const sampleAccounts = [
    { id: 'a1', name: 'Muse-01' },
    { id: 'a2', name: 'Muse-02 / 视频组' },
    { id: 'a3', name: '  ..  ' },
  ];

  it('builds per-account subfolders safely under a shared base directory', () => {
    const updates = buildBatchDownloadDirUpdates(
      sampleAccounts,
      '/Users/demo/Desktop/项目A/',
      'per_account_subdir',
    );

    expect(updates).toEqual([
      { accountId: 'a1', downloadDir: '/Users/demo/Desktop/项目A/Muse-01' },
      { accountId: 'a2', downloadDir: '/Users/demo/Desktop/项目A/Muse-02 _ 视频组' },
      { accountId: 'a3', downloadDir: '/Users/demo/Desktop/项目A/account' },
    ]);
  });

  it('assigns the exact same folder to all selected accounts in shared mode', () => {
    const updates = buildBatchDownloadDirUpdates(
      sampleAccounts.slice(0, 2),
      '/Users/demo/Desktop/统一输出///',
      'shared_folder',
    );

    expect(updates).toEqual([
      { accountId: 'a1', downloadDir: '/Users/demo/Desktop/统一输出' },
      { accountId: 'a2', downloadDir: '/Users/demo/Desktop/统一输出' },
    ]);
  });

  it('clears all selected accounts back to null in reset_global mode', () => {
    const updates = buildBatchDownloadDirUpdates(sampleAccounts, '/ignored', 'reset_global');
    expect(updates).toEqual([
      { accountId: 'a1', downloadDir: null },
      { accountId: 'a2', downloadDir: null },
      { accountId: 'a3', downloadDir: null },
    ]);
  });
});
