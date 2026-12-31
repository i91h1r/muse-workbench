function escapeRegExp(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function formatSlotNumber(num: number): string {
  return num >= 100 ? String(num) : String(num).padStart(2, '0');
}

/**
 * Extracts used positive integer slot numbers for a given prefix (e.g. "Muse-").
 * Recognizes both exact numbered names ("Muse-03") and annotated names ("Muse-03 新加坡").
 */
export function collectUsedSlotNumbers(existingNames: string[], prefix: string): Set<number> {
  const used = new Set<number>();
  const trimmedPrefix = prefix.trim();
  const pattern = trimmedPrefix
    ? new RegExp(`^${escapeRegExp(trimmedPrefix)}(\\d+)(?:\\b|\\s|$|[^\\d])`, 'i')
    : /^(\d+)(?:\b|\s|$|[^\d])/;

  for (const raw of existingNames) {
    const name = raw.trim();
    const match = name.match(pattern);
    if (match) {
      const n = Number(match[1]);
      if (Number.isInteger(n) && n > 0) {
        used.add(n);
      }
    }
  }
  return used;
}

/**
 * Allocates the smallest unused positive slot numbers >= minStart, filling deleted gaps first.
 * Example: existing ["Muse-01", "Muse-02", "Muse-04"], count=1 -> [3].
 */
export function allocateNextAccountNumbers(
  existingNames: string[],
  prefix: string,
  count: number,
  minStart = 1,
): number[] {
  const safeCount = Math.max(0, Math.floor(count));
  if (safeCount === 0) return [];
  const used = collectUsedSlotNumbers(existingNames, prefix);
  const result: number[] = [];
  let candidate = Math.max(1, Math.floor(minStart));

  while (result.length < safeCount) {
    if (!used.has(candidate)) {
      result.push(candidate);
      used.add(candidate);
    }
    candidate += 1;
  }
  return result;
}

export function suggestNextAccountName(
  existingNames: string[],
  prefix = 'Muse-',
): { name: string; slotNumber: number } {
  const [slotNumber] = allocateNextAccountNumbers(existingNames, prefix, 1, 1);
  return {
    name: `${prefix}${formatSlotNumber(slotNumber)}`,
    slotNumber,
  };
}

export function compareAccountNamesNaturally(a: string, b: string): number {
  return a.localeCompare(b, 'zh-CN', { numeric: true, sensitivity: 'base' });
}
