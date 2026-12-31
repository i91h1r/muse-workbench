import type { AccountRecord } from '../../shared/types';

export function autoAssignDistinctNodes(
  accountIds: string[],
  candidateNodeNames: string[],
  existingBindings: Map<string, string | null>,
): Map<string, string> {
  const result = new Map<string, string>();
  const uniqueCandidates = Array.from(new Set(candidateNodeNames.filter(Boolean)));
  if (uniqueCandidates.length === 0 || accountIds.length === 0) {
    return result;
  }

  const targetSet = new Set(accountIds);
  const usedByOthers = new Set<string>();
  for (const [accId, nodeName] of existingBindings.entries()) {
    if (!targetSet.has(accId) && nodeName) {
      usedByOthers.add(nodeName);
    }
  }

  const unusedFirst = [
    ...uniqueCandidates.filter((n) => !usedByOthers.has(n)),
    ...uniqueCandidates.filter((n) => usedByOthers.has(n)),
  ];

  accountIds.forEach((accId, idx) => {
    const picked = unusedFirst[idx % unusedFirst.length];
    if (picked) {
      result.set(accId, picked);
    }
  });

  return result;
}

export function findDuplicateNodeBindings(accounts: AccountRecord[]): Map<string, string[]> {
  const grouped = new Map<string, string[]>();
  for (const acc of accounts) {
    if (acc.proxyMode === 'node' && acc.boundNodeName) {
      const list = grouped.get(acc.boundNodeName) ?? [];
      list.push(acc.id);
      grouped.set(acc.boundNodeName, list);
    }
  }
  const dupes = new Map<string, string[]>();
  for (const [nodeName, ids] of grouped.entries()) {
    if (ids.length > 1) {
      dupes.set(nodeName, ids);
    }
  }
  return dupes;
}
