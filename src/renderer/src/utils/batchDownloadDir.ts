export type BatchDownloadDirMode = 'per_account_subdir' | 'shared_folder' | 'reset_global';

export interface BatchDownloadDirUpdate {
  accountId: string;
  downloadDir: string | null;
}

function sanitizeSubdirSegment(rawName: string): string {
  const cleaned = rawName
    .replace(/\.\./g, '')
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/^\.+|\.+$/g, '')
    .replace(/^_+|_+$/g, '')
    .replace(/_{2,}/g, '_')
    .trim();
  return cleaned ? cleaned.slice(0, 80) : 'account';
}

function trimTrailingSlashes(dir: string): string {
  const trimmed = dir.trim();
  if (trimmed === '/') return '/';
  return trimmed.replace(/\/+$/, '');
}

/**
 * 批量生成账号下载目录更新清单：
 * - per_account_subdir：在所选父目录下按安全账号名自动拼接独立子文件夹
 * - shared_folder：所有勾选账号共用同一个指定文件夹
 * - reset_global：清空所选账号专属目录，恢复跟随全局设置
 */
export function buildBatchDownloadDirUpdates(
  selectedAccounts: Array<{ id: string; name: string }>,
  baseDir: string,
  mode: BatchDownloadDirMode,
): BatchDownloadDirUpdate[] {
  if (mode === 'reset_global') {
    return selectedAccounts.map((acc) => ({ accountId: acc.id, downloadDir: null }));
  }

  const normalizedBase = trimTrailingSlashes(baseDir);
  if (!normalizedBase) {
    return [];
  }

  if (mode === 'shared_folder') {
    return selectedAccounts.map((acc) => ({
      accountId: acc.id,
      downloadDir: normalizedBase,
    }));
  }

  return selectedAccounts.map((acc) => {
    const seg = sanitizeSubdirSegment(acc.name);
    const joined = normalizedBase === '/' ? `/${seg}` : `${normalizedBase}/${seg}`;
    return {
      accountId: acc.id,
      downloadDir: joined,
    };
  });
}
