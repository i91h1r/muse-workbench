import { describe, expect, it } from 'vitest';
import {
  allocateNextAccountNumbers,
  compareAccountNamesNaturally,
  suggestNextAccountName,
} from '../../src/shared/accountNaming';

describe('accountNaming', () => {
  it('reuses deleted slot gaps first when allocating single or batch account numbers', () => {
    // Deleted Muse-03 -> next single account must be 3, not 5
    expect(allocateNextAccountNumbers(['Muse-01', 'Muse-02', 'Muse-04'], 'Muse-', 1)).toEqual([3]);
    expect(suggestNextAccountName(['Muse-01', 'Muse-02', 'Muse-04'], 'Muse-')).toEqual({
      name: 'Muse-03',
      slotNumber: 3,
    });

    // Multiple gaps: 01, 03, 06 exist -> next 4 must fill 2, 4, 5, 7
    expect(
      allocateNextAccountNumbers(['Muse-01', 'Muse-03', 'Muse-06'], 'Muse-', 4),
    ).toEqual([2, 4, 5, 7]);

    // Recognizes accounts with suffix descriptions like "Muse-01 美西主力" and "Muse-02 东京"
    expect(
      allocateNextAccountNumbers(['Muse-01 美西主力', 'Muse-02 东京', 'Muse-04 圣何塞'], 'Muse-', 1),
    ).toEqual([3]);
  });

  it('respects custom startIndex and pads numbers cleanly', () => {
    expect(allocateNextAccountNumbers(['Acc-10', 'Acc-12'], 'Acc-', 2, 10)).toEqual([11, 13]);
    expect(suggestNextAccountName([], 'Muse-')).toEqual({ name: 'Muse-01', slotNumber: 1 });
  });

  it('sorts account names in natural numeric order so recreated Muse-03 sits between 02 and 04', () => {
    const names = ['Muse-10', 'Muse-02', 'Muse-04', 'Muse-01', 'Muse-03'];
    expect([...names].sort(compareAccountNamesNaturally)).toEqual([
      'Muse-01',
      'Muse-02',
      'Muse-03',
      'Muse-04',
      'Muse-10',
    ]);
  });
});
