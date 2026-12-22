import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { PharmacyInventoryError } from './inventory';
import {
  listQuarantineHolds,
  planQuarantineRelease,
  QUARANTINE_SAFETY_RELEASE_REFUSED,
  splitQuarantineHold,
} from './quarantine-holds';

describe('DEV-1052 splitQuarantineHold', () => {
  it.each([
    [
      'recorded owners that add up',
      { manualUnits: 10, safetyRecorded: 6, inventoryRecorded: 4 },
      6,
      4,
    ],
    ['a hold nobody recorded', { manualUnits: 10, safetyRecorded: 0, inventoryRecorded: 0 }, 10, 0],
    [
      'unowned units beside an inventory hold',
      { manualUnits: 10, safetyRecorded: 0, inventoryRecorded: 4 },
      6,
      4,
    ],
    // Units left quarantine without a release: inventory's share shrinks first.
    [
      'a removal the entries have not seen',
      { manualUnits: 6, safetyRecorded: 6, inventoryRecorded: 4 },
      6,
      0,
    ],
    [
      'inventory entries larger than what is held',
      { manualUnits: 3, safetyRecorded: 0, inventoryRecorded: 9 },
      0,
      3,
    ],
    ['nothing held', { manualUnits: 0, safetyRecorded: 5, inventoryRecorded: 5 }, 0, 0],
    ['corrupt negative sums', { manualUnits: 5, safetyRecorded: -3, inventoryRecorded: -2 }, 5, 0],
  ])('fails closed for %s', (_label, input, safetyUnits, inventoryUnits) => {
    expect(splitQuarantineHold(input)).toEqual({ safetyUnits, inventoryUnits });
  });
});

describe('DEV-1052 planQuarantineRelease', () => {
  const hold = { safetyUnits: 6, inventoryUnits: 4 };
  const refused = (units: number, rights: { safety: boolean; inventory: boolean }) => {
    try {
      planQuarantineRelease(hold, units, rights);
    } catch (error) {
      expect(error).toBeInstanceOf(PharmacyInventoryError);
      expect((error as PharmacyInventoryError).reason).toBe('QUARANTINE_RELEASE_REFUSED');
      return (error as PharmacyInventoryError).userMessage;
    }
    throw new Error('the release was planned');
  };

  it('lets inventory take inventory units only, never one more', () => {
    const rights = { safety: false, inventory: true };
    expect(planQuarantineRelease(hold, 4, rights)).toEqual({ safetyUnits: 0, inventoryUnits: 4 });
    expect(refused(5, rights)).toContain('Only 4 of these units');
    expect(refused(10, rights)).toContain('Only 4 of these units');
    expect(
      (() => {
        try {
          planQuarantineRelease({ safetyUnits: 6, inventoryUnits: 0 }, 1, rights);
        } catch (error) {
          return (error as PharmacyInventoryError).userMessage;
        }
      })()
    ).toBe(QUARANTINE_SAFETY_RELEASE_REFUSED);
  });

  it('lets safety take safety units only', () => {
    const rights = { safety: true, inventory: false };
    expect(planQuarantineRelease(hold, 6, rights)).toEqual({ safetyUnits: 6, inventoryUnits: 0 });
    expect(refused(7, rights)).toContain('Only 6 of these units are a safety hold');
  });

  it('draws on inventory holds first for someone holding both permissions', () => {
    const rights = { safety: true, inventory: true };
    expect(planQuarantineRelease(hold, 5, rights)).toEqual({ safetyUnits: 1, inventoryUnits: 4 });
    expect(planQuarantineRelease(hold, 10, rights)).toEqual({ safetyUnits: 6, inventoryUnits: 4 });
  });

  it('releases nothing for someone holding neither permission', () => {
    expect(refused(1, { safety: false, inventory: false })).toBe(
      'You do not have permission to release held stock.'
    );
  });
});

describe('listQuarantineHolds manual release limit', () => {
  const scope = { organizationId: 'org', branchId: 'branch' };
  const rack = { inventoryLotId: 'lot', stockLocationId: 'rack' };
  const bin = { ...rack, stockLocationId: 'bin' };
  const disposal = {
    ...rack,
    status: 'DISPOSE',
    quarantineUnits: 10,
    disposedUnits: 4,
    supplierReturnLineId: null,
  };

  function fixture() {
    return {
      pharmacyStockBalance: {
        findMany: vi.fn().mockResolvedValue([
          { ...rack, onHandUnits: 6 },
          { ...bin, onHandUnits: 20 },
        ]),
      },
      pharmacyRecallQuarantineAction: {
        groupBy: vi.fn().mockResolvedValue([{ ...bin, _sum: { quantityUnits: 3 } }]),
      },
      pharmacyQuarantineHoldEntry: {
        groupBy: vi
          .fn()
          .mockResolvedValue([{ ...bin, authority: 'INVENTORY', _sum: { quantityUnits: 7 } }]),
        findMany: vi.fn().mockResolvedValue([]),
      },
      pharmacyWarehouseQualityIncident: { findMany: vi.fn() },
      pharmacyPurchaseReturnLine: { findMany: vi.fn() },
    };
  }

  it('protects the unwitnessed 6 of 10 and subtracts each incident after recall reserves', async () => {
    const db = fixture();
    db.pharmacyWarehouseQualityIncident.findMany.mockResolvedValue([
      disposal,
      { ...disposal, ...bin },
      { ...disposal, ...bin, disposedUnits: 10 },
      { ...bin, status: 'OPEN', quarantineUnits: 2 },
      { ...bin, status: 'RETURN', quarantineUnits: 4, supplierReturnLineId: null },
    ]);
    const holds = await listQuarantineHolds(db as unknown as ScopedDb, scope);
    expect(holds.get('lot:rack')).toMatchObject({ safetyUnits: 6, releaseLimitUnits: 0 });
    expect(holds.get('lot:bin')).toMatchObject({
      recallUnits: 3,
      inventoryUnits: 7,
      safetyUnits: 10,
      releaseLimitUnits: 5,
    });
    expect(db.pharmacyWarehouseQualityIncident.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ...scope,
          inventoryLotId: { in: ['lot'] },
          status: { in: ['OPEN', 'RETURN', 'DISPOSE'] },
          NOT: { sourceKey: { startsWith: 'damage:' } },
        }),
      })
    );
    expect(db.pharmacyPurchaseReturnLine.findMany).not.toHaveBeenCalled();
  });

  it('observes a write-off committed while reading incidents for the visible lots', async () => {
    const db = fixture();
    let onHandUnits = 10;
    db.pharmacyStockBalance.findMany.mockImplementation(async () => [{ ...rack, onHandUnits }]);
    db.pharmacyWarehouseQualityIncident.findMany.mockImplementation(async () => {
      onHandUnits -= disposal.disposedUnits;
      return [disposal];
    });
    const holds = await listQuarantineHolds(db as unknown as ScopedDb, {
      ...scope,
      lotIds: ['lot'],
    });
    expect(holds.get('lot:rack')).toMatchObject({ safetyUnits: 6, releaseLimitUnits: 0 });
    for (const read of [
      db.pharmacyWarehouseQualityIncident.findMany,
      db.pharmacyStockBalance.findMany,
    ]) {
      expect(read).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          where: expect.objectContaining({ ...scope, inventoryLotId: { in: ['lot'] } }),
        })
      );
    }
  });

  it('frees only sent returns linked to the exact lot and location, in one scoped read', async () => {
    const db = fixture();
    const ids = ['sent', 'submitted', 'wrong-lot', 'wrong-location'];
    db.pharmacyWarehouseQualityIncident.findMany.mockResolvedValue(
      ids.map((supplierReturnLineId) => ({
        ...rack,
        status: 'RETURN',
        quarantineUnits: 1,
        supplierReturnLineId,
      }))
    );
    db.pharmacyPurchaseReturnLine.findMany.mockResolvedValue([
      { ...rack, id: 'sent' },
      { ...rack, id: 'wrong-lot', inventoryLotId: 'other' },
      { ...bin, id: 'wrong-location' },
    ]);
    const holds = await listQuarantineHolds(db as unknown as ScopedDb, scope);
    expect(holds.get('lot:rack')).toMatchObject({ safetyUnits: 6, releaseLimitUnits: 3 });
    expect(holds.get('lot:bin')?.releaseLimitUnits).toBe(17);
    expect(db.pharmacyPurchaseReturnLine.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          ...scope,
          id: { in: ids },
          purchaseReturn: { status: { in: ['DISPATCHED', 'SETTLED'] } },
        }),
      })
    );
  });
});
