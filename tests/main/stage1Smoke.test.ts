import { describe, expect, it } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { IPC_CHANNELS } from '../../src/shared/ipc';
import { resolveMihomoAssetUrl } from '../../scripts/fetch-mihomo';

describe('Stage 1 environment and shared contracts', () => {
  it('supports built-in node:sqlite in memory', () => {
    const db = new DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY)');
    db.close();
    expect(true).toBe(true);
  });

  it('exposes core IPC channel groups', () => {
    expect(IPC_CHANNELS.ACCOUNTS_LIST).toBe('accounts:list');
    expect(IPC_CHANNELS.NODES_IMPORT_YAML).toBe('nodes:import-yaml');
    expect(IPC_CHANNELS.ASSETS_EXPORT_BATCH).toBe('assets:export-batch');
  });

  it('selects darwin-arm64 non-compatible gzip asset from GitHub release metadata', () => {
    const fakeRelease = {
      assets: [
        { name: 'mihomo-darwin-amd64-v1.19.0.gz', browser_download_url: 'https://example.com/amd64.gz' },
        { name: 'mihomo-darwin-arm64-v1.19.0.gz', browser_download_url: 'https://example.com/arm64.gz' },
        { name: 'mihomo-darwin-arm64-go120-v1.19.0.gz', browser_download_url: 'https://example.com/go120.gz' },
      ],
    };
    const picked = resolveMihomoAssetUrl(fakeRelease);
    expect(picked.name).toBe('mihomo-darwin-arm64-v1.19.0.gz');
  });
});
