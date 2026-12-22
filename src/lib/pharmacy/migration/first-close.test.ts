import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { firstCloseIsFinal, firstCloseVerdict, type FirstCloseVerdict } from './first-close';

const scope = { organizationId: 'test-organization', branchId: 'test-branch' };

function delegates({ windows = 1, finalClose = false, comparisons = 0, unexplained = 0 } = {}) {
  const countWindows = vi.fn().mockResolvedValue(windows);
  const findClose = vi.fn().mockResolvedValue(finalClose ? { id: 'synthetic-close' } : null);
  const countComparisons = vi.fn(({ where }: { where: { material?: boolean } }) =>
    Promise.resolve(where.material ? unexplained : comparisons)
  );
  const db = {
    pharmacyParallelRunWindow: { count: countWindows },
    pharmacyDailyClose: { findFirst: findClose },
    pharmacyParallelRunComparison: { count: countComparisons },
  } as unknown as ScopedDb;
  return { db, countWindows, findClose, countComparisons };
}

describe('first close verdict', () => {
  it('allows a branch that never ran in parallel without checking later gates', async () => {
    const { db, countWindows, findClose, countComparisons } = delegates({ windows: 0 });
    await expect(firstCloseVerdict(db, scope.organizationId, scope.branchId)).resolves.toEqual({
      isFinal: true,
      reason: 'NO_PARALLEL_RUN',
      unexplainedCount: 0,
    });
    expect(countWindows).toHaveBeenCalledExactlyOnceWith({ where: scope });
    expect(findClose).not.toHaveBeenCalled();
    expect(countComparisons).not.toHaveBeenCalled();
  });

  it('allows later closes without checking comparisons once a branch has a final close', async () => {
    const { db, findClose, countComparisons } = delegates({
      finalClose: true,
      comparisons: 2,
      unexplained: 1,
    });
    await expect(firstCloseVerdict(db, scope.organizationId, scope.branchId)).resolves.toEqual({
      isFinal: true,
      reason: 'ALREADY_FINAL',
      unexplainedCount: 0,
    });
    expect(findClose).toHaveBeenCalledExactlyOnceWith({ where: { ...scope, isFinal: true } });
    expect(countComparisons).not.toHaveBeenCalled();
  });

  const cases: Array<[string, number, number, FirstCloseVerdict]> = [
    ['no comparisons', 0, 0, { isFinal: false, reason: 'NO_COMPARISONS_YET', unexplainedCount: 0 }],
    ['one blocker', 3, 1, { isFinal: false, reason: 'UNEXPLAINED_VARIANCE', unexplainedCount: 1 }],
    [
      'multiple blockers',
      5,
      3,
      { isFinal: false, reason: 'UNEXPLAINED_VARIANCE', unexplainedCount: 3 },
    ],
    [
      'large count',
      2_147_483_647,
      2_147_483_647,
      {
        isFinal: false,
        reason: 'UNEXPLAINED_VARIANCE',
        unexplainedCount: 2_147_483_647,
      },
    ],
    [
      'one comparison and no blockers',
      1,
      0,
      { isFinal: true, reason: 'RECONCILED', unexplainedCount: 0 },
    ],
  ];
  it.each(cases)(
    'reports %s with organization and branch predicates on every query',
    async (_label, comparisons, unexplained, expected) => {
      const { db, countWindows, findClose, countComparisons } = delegates({
        comparisons,
        unexplained,
      });
      await expect(firstCloseVerdict(db, scope.organizationId, scope.branchId)).resolves.toEqual(
        expected
      );
      expect(countWindows).toHaveBeenCalledExactlyOnceWith({ where: scope });
      expect(findClose).toHaveBeenCalledExactlyOnceWith({ where: { ...scope, isFinal: true } });
      expect(countComparisons).toHaveBeenCalledTimes(2);
      expect(countComparisons).toHaveBeenCalledWith({ where: scope });
      expect(countComparisons).toHaveBeenCalledWith({
        where: { ...scope, material: true, explained: false },
      });
    }
  );

  it.each(['countWindows', 'findClose', 'countComparisons'] as const)(
    'propagates a %s read failure instead of granting finality',
    async (operation) => {
      const fixture = delegates();
      const error = new Error('Synthetic database read failure');
      fixture[operation].mockRejectedValueOnce(error);
      await expect(
        firstCloseIsFinal(fixture.db, scope.organizationId, scope.branchId)
      ).rejects.toBe(error);
    }
  );
});

describe('first-close boolean for settlement', () => {
  it.each([
    ['no run', { windows: 0 }, true],
    ['no comparisons', { comparisons: 0 }, false],
    ['unexplained variance', { comparisons: 1, unexplained: 1 }, false],
    ['reconciled', { comparisons: 1 }, true],
    ['already final', { finalClose: true }, true],
  ] as const)('returns %s as a boolean', async (_label, inputs, expected) => {
    const { db } = delegates(inputs);
    await expect(firstCloseIsFinal(db, scope.organizationId, scope.branchId)).resolves.toBe(
      expected
    );
  });
});
