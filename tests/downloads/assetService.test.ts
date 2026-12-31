import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { AssetMaintenanceService } from '../../src/main/downloads/assetService';
import { openAppDatabase } from '../../src/main/storage/database';
import { AppRepositories } from '../../src/main/storage/repositories';
import { SecretVault } from '../../src/main/storage/vault';

function makeRepos() {
  const db = openAppDatabase(':memory:');
  const vault = new SecretVault({
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from(s),
    decryptString: (b) => b.toString(),
  });
  return { db, repos: new AppRepositories(db, vault) };
}

describe('AssetMaintenanceService', () => {
  it('scans missing files, renames safely syncing disk+DB, trashes via injected trashFile, and batch-exports with collision-safe account prefixes', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-asset-svc-'));
    const exportDir = path.join(dir, 'exported');
    fs.mkdirSync(exportDir, { recursive: true });
    const { db, repos } = makeRepos();
    const trashed: string[] = [];

    try {
      const f1 = path.join(dir, 'clip.mp4');
      const f2 = path.join(dir, 'clip2.mp4');
      const fMissing = path.join(dir, 'gone.mp4');
      fs.writeFileSync(f1, 'video-bytes-1');
      fs.writeFileSync(f2, 'video-bytes-2');

      const a1 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-US01',
        groupNameSnapshot: '美区',
        filename: 'clip.mp4',
        filePath: f1,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 13,
        sourceUrl: 'https://muse.ai/1',
      });
      const a2 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-US01',
        groupNameSnapshot: '美区',
        filename: 'clip.mp4',
        filePath: f2,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 13,
        sourceUrl: 'https://muse.ai/2',
      });
      const a3 = repos.insertAsset({
        accountId: 'acc-2',
        accountNameSnapshot: 'Muse-JP01',
        groupNameSnapshot: '日区',
        filename: 'gone.mp4',
        filePath: fMissing,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 10,
        sourceUrl: 'https://muse.ai/3',
      });

      const svc = new AssetMaintenanceService({
        repos,
        trashFile: async (p) => {
          trashed.push(p);
          if (fs.existsSync(p)) fs.rmSync(p);
        },
      });

      // 1) Scan missing
      const missingIds = await svc.scanMissingFiles();
      expect(missingIds).toEqual([a3.id]);
      expect(repos.getAsset(a3.id)?.missingOnDisk).toBe(true);

      // 2) Safe rename (rejects traversal, syncs disk + DB)
      await expect(svc.renameAsset(a1.id, '../evil.mp4')).rejects.toThrow();
      const renamed = await svc.renameAsset(a1.id, 'hero-shot.mp4');
      expect(renamed.filename).toBe('hero-shot.mp4');
      expect(fs.existsSync(renamed.filePath)).toBe(true);
      expect(fs.existsSync(f1)).toBe(false);

      // 3) Batch export with account prefix and collision handling + skips missing
      const exportRes = await svc.batchExportAssets([a1.id, a2.id, a3.id], exportDir, 'account_prefix');
      expect(exportRes.exported).toBe(2);
      expect(exportRes.skippedMissing).toEqual([a3.id]);
      expect(fs.existsSync(path.join(exportDir, 'Muse-US01_hero-shot.mp4'))).toBe(true);
      expect(fs.existsSync(path.join(exportDir, 'Muse-US01_clip.mp4'))).toBe(true);

      // Second export into same folder must NOT overwrite -> increments (2)
      const exportRes2 = await svc.batchExportAssets([a2.id], exportDir, 'account_prefix');
      expect(exportRes2.exported).toBe(1);
      expect(fs.existsSync(path.join(exportDir, 'Muse-US01_clip (2).mp4'))).toBe(true);

      // Long account_prefix + long filename must still preserve .mp4 extension
      const fLong = path.join(dir, 'long.mp4');
      fs.writeFileSync(fLong, 'video-bytes-long');
      const aLong = repos.insertAsset({
        accountId: 'acc-long',
        accountNameSnapshot: 'Muse-VeryLongAccountNameForExportPrefixTesting',
        groupNameSnapshot: '美区',
        filename: `${'generated_clip_segment_'.repeat(4)}end.mp4`,
        filePath: fLong,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 16,
        sourceUrl: 'https://muse.ai/long',
      });
      const exportLong = await svc.batchExportAssets([aLong.id], exportDir, 'account_prefix');
      expect(exportLong.exported).toBe(1);
      const exportedFiles = fs.readdirSync(exportDir).filter((f) => f.startsWith('Muse-VeryLong'));
      expect(exportedFiles).toHaveLength(1);
      expect(exportedFiles[0].endsWith('.mp4')).toBe(true);

      // 4) Delete with moveFileToTrash = true calls trashFile; false preserves file on disk
      await svc.deleteAsset(a2.id, false);
      expect(repos.getAsset(a2.id)).toBeNull();
      expect(fs.existsSync(f2)).toBe(true);

      await svc.deleteAsset(a1.id, true);
      expect(repos.getAsset(a1.id)).toBeNull();
      expect(trashed).toEqual([renamed.filePath]);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('batch-deletes multiple assets with trash option and cleans up thumbnails', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-asset-batch-del-'));
    const { db, repos } = makeRepos();
    const trashed: string[] = [];

    try {
      const f1 = path.join(dir, 'v1.mp4');
      const f2 = path.join(dir, 'v2.mp4');
      const f3 = path.join(dir, 'keep.png');
      const t1 = path.join(dir, 'v1.jpg');
      fs.writeFileSync(f1, 'v1');
      fs.writeFileSync(f2, 'v2');
      fs.writeFileSync(f3, 'keep');
      fs.writeFileSync(t1, 'thumb1');

      const a1 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-01',
        groupNameSnapshot: '默认分组',
        filename: 'v1.mp4',
        filePath: f1,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 2,
        sourceUrl: 'blob:1',
        thumbnailPath: t1,
      });
      const a2 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-01',
        groupNameSnapshot: '默认分组',
        filename: 'v2.mp4',
        filePath: f2,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 2,
        sourceUrl: 'blob:2',
      });
      const a3 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-01',
        groupNameSnapshot: '默认分组',
        filename: 'keep.png',
        filePath: f3,
        mimeType: 'image/png',
        mediaType: 'image',
        fileSizeBytes: 4,
        sourceUrl: 'blob:3',
      });

      const svc = new AssetMaintenanceService({
        repos,
        trashFile: async (p) => {
          trashed.push(p);
          if (fs.existsSync(p)) fs.rmSync(p);
        },
      });

      const res = await svc.batchDeleteAssets([a1.id, a2.id], true);
      expect(res).toEqual({ deleted: 2, failed: 0 });
      expect(repos.listAssets().map((a) => a.id)).toEqual([a3.id]);
      expect(trashed).toEqual([f1, f2]);
      expect(fs.existsSync(t1)).toBe(false);
      expect(fs.existsSync(f3)).toBe(true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports move-export (removeSourceAfterExport=true): verifies exported bytes, removes original archived file, thumbnail, and DB record, while leaving missing files untouched', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'muse-asset-move-export-'));
    const exportDir = path.join(dir, 'exported');
    const { db, repos } = makeRepos();

    try {
      const f1 = path.join(dir, 'clip.mp4');
      const t1 = path.join(dir, 'clip.jpg');
      const fMissing = path.join(dir, 'missing.mp4');
      const payload = Buffer.from('verified-video-payload-123456');
      fs.writeFileSync(f1, payload);
      fs.writeFileSync(t1, 'thumb-bytes');

      const a1 = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-05',
        groupNameSnapshot: '默认分组',
        filename: 'clip.mp4',
        filePath: f1,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: payload.length,
        sourceUrl: 'blob:1',
        thumbnailPath: t1,
      });
      const aMissing = repos.insertAsset({
        accountId: 'acc-1',
        accountNameSnapshot: 'Muse-05',
        groupNameSnapshot: '默认分组',
        filename: 'missing.mp4',
        filePath: fMissing,
        mimeType: 'video/mp4',
        mediaType: 'video',
        fileSizeBytes: 100,
        sourceUrl: 'blob:2',
      });

      const svc = new AssetMaintenanceService({
        repos,
        trashFile: async () => {},
      });

      const res = await svc.batchExportAssets([a1.id, aMissing.id], exportDir, 'account_prefix', true);
      expect(res.exported).toBe(1);
      expect(res.removedSources).toBe(1);
      expect(res.skippedMissing).toEqual([aMissing.id]);

      const exportedPath = path.join(exportDir, 'Muse-05_clip.mp4');
      expect(fs.existsSync(exportedPath)).toBe(true);
      expect(fs.readFileSync(exportedPath).equals(payload)).toBe(true);

      // Original file, thumbnail, and DB record must be gone
      expect(fs.existsSync(f1)).toBe(false);
      expect(fs.existsSync(t1)).toBe(false);
      expect(repos.getAsset(a1.id)).toBeNull();

      // Skipped missing asset record stays in DB marked missingOnDisk so user isn't surprised
      expect(repos.getAsset(aMissing.id)?.missingOnDisk).toBe(true);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
