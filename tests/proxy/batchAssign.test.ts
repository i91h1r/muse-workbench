import { describe, expect, it } from 'vitest';
import {
  autoAssignDistinctNodes,
  findDuplicateNodeBindings,
} from '../../src/main/proxy/batchAssign';
import type { AccountRecord } from '../../src/shared/types';

describe('batchAssign', () => {
  it('assigns unused distinct nodes before reusing existing ones', () => {
    const existing = new Map<string, string | null>([['a1', 'US-01']]);
    const assigned = autoAssignDistinctNodes(['a2', 'a3'], ['US-01', 'US-02', 'JP-01'], existing);
    expect(assigned.get('a2')).toBe('US-02');
    expect(assigned.get('a3')).toBe('JP-01');
  });

  it('cycles gracefully when candidate nodes are fewer than accounts', () => {
    const assigned = autoAssignDistinctNodes(['a1', 'a2', 'a3'], ['US-01', 'US-02'], new Map());
    expect(assigned.get('a1')).toBe('US-01');
    expect(assigned.get('a2')).toBe('US-02');
    expect(assigned.get('a3')).toBe('US-01');
  });

  it('detects duplicate node bindings across accounts', () => {
    const dupes = findDuplicateNodeBindings([
      { id: 'a1', proxyMode: 'node', boundNodeName: 'US-01' } as AccountRecord,
      { id: 'a2', proxyMode: 'node', boundNodeName: 'US-01' } as AccountRecord,
      { id: 'a3', proxyMode: 'node', boundNodeName: 'JP-01' } as AccountRecord,
    ]);
    expect(dupes.get('US-01')).toEqual(['a1', 'a2']);
    expect(dupes.has('JP-01')).toBe(false);
  });
});
