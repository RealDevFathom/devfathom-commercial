import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { defaultOfflineQuota, offlinePreparationPlan } from './offline-preparation';

const now = new Date('2026-11-30T12:34:56.789Z');
const scope = { organizationId: 'org-test', branchId: 'branch-test' };
const deviceId = 'counter-test';
const row = {
  inventoryLotId: 'lot-test',
  stockLocationId: 'location-test',
  locationName: 'Front rack',
  medicineId: 'medicine-test',
  medicineName: 'Synthetic medicine',
  batchNumber: null,
  expiresAt: new Date('2027-01-01T00:00:00.001Z'),
  unitsPerPack: 10,
  printedMrpMinor: 1500,
  onHandUnits: 19,
};

function mockDb(rows: unknown[]) {
  const query = vi.fn().mockResolvedValue(rows);
  return { query, db: { $queryRaw: query } as unknown as ScopedDb };
}

describe('defaultOfflineQuota', () => {
  it.each([
    [0, 10, 0, 0],
    [-1, 10, 0, 0],
    [1, 1, 0, 0],
    [2, 2, 0, 1],
    [39, 39, 0, 19],
    [40, 40, 0, 20],
    [41, 41, 0, 20],
    [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, 0, 20],
    [40, 3, 0, 3],
    [40, 0, 0, 0],
    [40, -1, 0, 0],
    [40, 40, 1, 0],
    [40, 40, -1, 20],
  ])('on hand %i, free %i, already held %i → %i', (onHandUnits, freeUnits, heldUnits, expected) => {
    expect(defaultOfflineQuota({ onHandUnits, freeUnits, heldUnits })).toBe(expected);
  });
});

describe('offlinePreparationPlan', () => {
  it('maps database values and clamps negative aggregates without changing source order', async () => {
    const { db, query } = mockDb([
      { ...row, freeUnits: BigInt(3), heldUnits: BigInt(-2) },
      {
        ...row,
        inventoryLotId: 'held',
        batchNumber: 'lot-number',
        freeUnits: '17',
        heldUnits: BigInt(2),
      },
      { ...row, inventoryLotId: 'depleted', freeUnits: BigInt(-1), heldUnits: BigInt(0) },
    ]);
    const expected = { ...row, expiresAt: '2027-01-01T00:00:00.001Z' };
    expect(await offlinePreparationPlan(db, scope, { deviceId, now })).toEqual([
      { ...expected, freeUnits: 3, heldUnits: 0, suggestedUnits: 3 },
      {
        ...expected,
        inventoryLotId: 'held',
        batchNumber: 'lot-number',
        freeUnits: 17,
        heldUnits: 2,
        suggestedUnits: 0,
      },
      { ...expected, inventoryLotId: 'depleted', freeUnits: 0, heldUnits: 0, suggestedUnits: 0 },
    ]);
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]?.[0].values).toEqual([
      deviceId,
      scope.organizationId,
      scope.branchId,
      now,
      100,
    ]);
  });

  it('returns an empty plan when the query finds no eligible bucket', async () => {
    const { db } = mockDb([]);
    expect(await offlinePreparationPlan(db, scope, { deviceId, now })).toEqual([]);
  });
});
