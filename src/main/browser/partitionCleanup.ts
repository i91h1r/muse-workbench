import fs from 'node:fs';
import path from 'node:path';

const SAFE_ACCOUNT_ID_RE = /^[a-zA-Z0-9_-]+$/;
const ACCOUNT_DIR_PREFIX = 'account-';

/**
 * 校验并解析指定账号对应的 Chromium Partitions 磁盘目录，严格限定在 <userData>/Partitions/ 内。
 */
export function resolveAccountPartitionDir(userDataDir: string, accountId: string): string | null {
  if (!accountId || !SAFE_ACCOUNT_ID_RE.test(accountId)) {
    return null;
  }
  const partitionsRoot = path.resolve(userDataDir, 'Partitions');
  const candidate = path.resolve(partitionsRoot, `${ACCOUNT_DIR_PREFIX}${accountId}`);
  if (!candidate.startsWith(partitionsRoot + path.sep)) {
    return null;
  }
  return candidate;
}

/**
 * 物理删除单个账号的浏览器环境目录（仅允许删除位于 <userData>/Partitions/account-<id> 下的目录）。
 */
export function removeAccountPartitionDir(
  userDataDir: string,
  accountId: string,
  storagePath?: string | null,
): boolean {
  const expectedDir = resolveAccountPartitionDir(userDataDir, accountId);
  if (!expectedDir) return false;

  let targetDir = expectedDir;
  if (storagePath) {
    const resolvedStorage = path.resolve(storagePath);
    if (resolvedStorage !== expectedDir) {
      return false;
    }
    targetDir = resolvedStorage;
  }

  if (!fs.existsSync(targetDir)) {
    return false;
  }

  try {
    fs.rmSync(targetDir, { recursive: true, force: true });
    return !fs.existsSync(targetDir);
  } catch {
    return false;
  }
}

/**
 * 扫描并彻底清理 <userData>/Partitions/ 下所有已不属于任何现存账号的孤立 account-* 目录。
 */
export function pruneOrphanedAccountPartitions(
  userDataDir: string,
  validAccountIds: Iterable<string>,
): string[] {
  const partitionsRoot = path.resolve(userDataDir, 'Partitions');
  if (!fs.existsSync(partitionsRoot)) {
    return [];
  }

  const validSet = new Set(validAccountIds);
  const removed: string[] = [];

  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(partitionsRoot, { withFileTypes: true });
  } catch {
    return [];
  }

  for (const entry of entries) {
    if (!entry.isDirectory() || !entry.name.startsWith(ACCOUNT_DIR_PREFIX)) {
      continue;
    }
    const accountId = entry.name.slice(ACCOUNT_DIR_PREFIX.length);
    if (!accountId || validSet.has(accountId)) {
      continue;
    }
    const fullPath = path.resolve(partitionsRoot, entry.name);
    if (!fullPath.startsWith(partitionsRoot + path.sep)) {
      continue;
    }
    try {
      fs.rmSync(fullPath, { recursive: true, force: true });
      removed.push(entry.name);
    } catch {
      // 忽略单目录占用错误，下次启动会继续清理
    }
  }

  return removed;
}
