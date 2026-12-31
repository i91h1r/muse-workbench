import fs from 'node:fs';
import path from 'node:path';
import type { AppRepositories } from '../storage/repositories';
import type { AssetRecord, ExportNamingMode } from '../../shared/types';
import { sanitizeFilenamePreservingExt, sanitizePathSegment } from './pathResolver';

export class AssetMaintenanceService {
  constructor(
    private readonly deps: {
      repos: AppRepositories;
      trashFile: (filePath: string) => Promise<void>;
    },
  ) {}

  async scanMissingFiles(): Promise<string[]> {
    const assets = this.deps.repos.listAssets();
    const missingIds: string[] = [];

    for (const asset of assets) {
      const exists = fs.existsSync(asset.filePath);
      if (!exists) {
        missingIds.push(asset.id);
      }
      if (asset.missingOnDisk !== !exists) {
        this.deps.repos.updateAsset(asset.id, { missingOnDisk: !exists });
      }
    }
    return missingIds;
  }

  async renameAsset(assetId: string, newFilename: string): Promise<AssetRecord> {
    const asset = this.deps.repos.getAsset(assetId);
    if (!asset) {
      throw new Error('素材记录不存在');
    }

    const trimmed = newFilename.trim();
    if (!trimmed || trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('..') || trimmed.includes(':')) {
      throw new Error('文件名包含非法字符或路径符号');
    }

    const dir = path.dirname(asset.filePath);
    const nextPath = path.resolve(dir, trimmed);
    if (path.dirname(nextPath) !== path.resolve(dir)) {
      throw new Error('文件名越界');
    }
    if (nextPath !== asset.filePath && fs.existsSync(nextPath)) {
      throw new Error('同目录下已存在同名文件');
    }

    if (fs.existsSync(asset.filePath) && nextPath !== asset.filePath) {
      fs.renameSync(asset.filePath, nextPath);
    }

    const updated = this.deps.repos.updateAsset(asset.id, {
      filename: trimmed,
      filePath: nextPath,
      missingOnDisk: !fs.existsSync(nextPath),
    });
    if (!updated) {
      throw new Error('更新素材索引失败');
    }
    return updated;
  }

  async deleteAsset(assetId: string, moveFileToTrash: boolean): Promise<void> {
    const asset = this.deps.repos.getAsset(assetId);
    if (!asset) return;

    if (moveFileToTrash && fs.existsSync(asset.filePath)) {
      await this.deps.trashFile(asset.filePath);
    }

    if (asset.thumbnailPath && fs.existsSync(asset.thumbnailPath)) {
      try {
        fs.rmSync(asset.thumbnailPath, { force: true });
      } catch {
        // ignore thumbnail cleanup failure
      }
    }

    this.deps.repos.deleteAssetRecord(assetId);
  }

  async batchDeleteAssets(
    assetIds: string[],
    moveFileToTrash: boolean,
  ): Promise<{ deleted: number; failed: number }> {
    let deleted = 0;
    let failed = 0;
    for (const id of assetIds) {
      if (!id) continue;
      try {
        await this.deleteAsset(id, moveFileToTrash);
        deleted += 1;
      } catch {
        failed += 1;
      }
    }
    return { deleted, failed };
  }

  async batchExportAssets(
    assetIds: string[],
    destinationDir: string,
    namingMode: ExportNamingMode,
    removeSourceAfterExport = false,
  ): Promise<{ exported: number; removedSources: number; skippedMissing: string[] }> {
    fs.mkdirSync(destinationDir, { recursive: true });
    let exported = 0;
    let removedSources = 0;
    const skippedMissing: string[] = [];

    for (const id of assetIds) {
      const asset = this.deps.repos.getAsset(id);
      if (!asset) continue;
      if (!fs.existsSync(asset.filePath)) {
        skippedMissing.push(id);
        this.deps.repos.updateAsset(id, { missingOnDisk: true });
        continue;
      }

      const rawBase =
        namingMode === 'account_prefix'
          ? `${sanitizePathSegment(asset.accountNameSnapshot, 'account').slice(0, 28)}_${asset.filename}`
          : asset.filename;
      const { safeName: safeBase, stem, ext } = sanitizeFilenamePreservingExt(rawBase, 'muse-asset');

      let candidate = path.join(destinationDir, safeBase);
      let idx = 1;
      while (fs.existsSync(candidate)) {
        idx += 1;
        candidate = path.join(destinationDir, `${stem} (${idx})${ext}`);
      }

      const srcSize = fs.statSync(asset.filePath).size;
      fs.copyFileSync(asset.filePath, candidate);
      const dstSize = fs.statSync(candidate).size;
      if (dstSize !== srcSize) {
        try {
          fs.rmSync(candidate, { force: true });
        } catch {
          // ignore
        }
        throw new Error(`导出校验失败（文件大小不一致）：${asset.filename}`);
      }

      exported += 1;

      if (removeSourceAfterExport) {
        const isSameFile = path.resolve(asset.filePath) === path.resolve(candidate);
        if (!isSameFile && fs.existsSync(asset.filePath)) {
          fs.rmSync(asset.filePath, { force: true });
        }
        if (asset.thumbnailPath && fs.existsSync(asset.thumbnailPath)) {
          try {
            fs.rmSync(asset.thumbnailPath, { force: true });
          } catch {
            // ignore thumbnail cleanup failure
          }
        }
        this.deps.repos.deleteAssetRecord(asset.id);
        removedSources += 1;
      }
    }

    return { exported, removedSources, skippedMissing };
  }
}
