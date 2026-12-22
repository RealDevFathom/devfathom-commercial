// @vitest-environment node
import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { listWarehouseQuality, warehouseReceiptHoldReason } from './warehouse-quality';

const scope = { organizationId: 'org', branchId: 'branch', actorId: 'operator' };

describe('warehouse receipt source holds', () => {
  const lot = { id: 'lot', branchId: 'source', manufacturingBatchId: 'batch' };
  const reservation = {
    id: 'old',
    branchId: lot.branchId,
    inventoryLotId: lot.id,
    state: 'CANCELLED',
    sourceStockLocationId: 'bin',
    stagingStockLocationId: 'stage',
    quantityUnits: 10,
  };
  const withdrawal = {
    sourceKey: 'withdraw:old:batch-state:batch',
    stockLocationId: 'stage',
    status: 'DISPOSE',
    quantityUnits: 10,
    quarantineUnits: 10,
    disposedUnits: 10,
    reason: 'Original batch hold',
  };

  it('ignores only the completed withdrawal, including when another hold follows it', () => {
    expect(warehouseReceiptHoldReason(lot, [reservation], [withdrawal])).toBeNull();
    const active = {
      ...withdrawal,
      sourceKey: 'dispatch:evidence:live',
      status: 'OPEN',
      disposedUnits: 0,
      reason: 'Current hold',
    };
    expect(warehouseReceiptHoldReason(lot, [reservation], [withdrawal, active])).toBe(
      active.reason
    );
  });

  it('matches a withdrawal before picking to the source bin', () => {
    const unpicked = { ...reservation, stagingStockLocationId: null };
    const inBin = { ...withdrawal, stockLocationId: reservation.sourceStockLocationId };
    expect(warehouseReceiptHoldReason(lot, [unpicked], [inBin])).toBeNull();
  });

  it('keeps an unlinked hold even if its reason is blank', () => {
    expect(warehouseReceiptHoldReason(lot, [], [{ ...withdrawal, reason: '' }])).toBeTruthy();
  });

  it.each([
    { status: 'OPEN', disposedUnits: 0 },
    { status: 'RETURN', disposedUnits: 0 },
    { disposedUnits: 0 },
    { disposedUnits: 9 },
    { quarantineUnits: 0, disposedUnits: 0 },
    { quarantineUnits: 9, disposedUnits: 9 },
    { quantityUnits: 11 },
    { stockLocationId: 'bin' },
    { sourceKey: 'withdraw:other:batch-state:batch' },
    { sourceKey: 'withdraw:old:batch-state:other' },
    { sourceKey: 'withdraw:old:recall:notice' },
    { sourceKey: 'dispatch:evidence:old' },
    { sourceKey: 'legacy' },
    { sourceKey: '' },
  ])('keeps the incident on hold for %j', (change) => {
    expect(warehouseReceiptHoldReason(lot, [reservation], [{ ...withdrawal, ...change }])).toBe(
      withdrawal.reason
    );
  });

  it.each([
    { state: 'DISPATCHED' },
    { state: 'PACKED' },
    { branchId: 'elsewhere' },
    { inventoryLotId: 'other' },
    { quantityUnits: 9 },
  ])('requires the matching cancelled reservation for %j', (change) => {
    expect(warehouseReceiptHoldReason(lot, [{ ...reservation, ...change }], [withdrawal])).toBe(
      withdrawal.reason
    );
  });
});

describe('warehouse quality queue', () => {
  it.each([
    ['DISPOSE', 'receipt:held', 10, 0, 10],
    ['DISPOSE', 'receipt:partial', 10, 4, 6],
    ['DISPOSE', 'receipt:complete', 10, 10, 0],
    ['DISPOSE', 'dispatch:mixed', 6, 2, 4],
    ['DISPOSE', 'dispatch:none', 0, 0, 0],
    ['DISPOSE', 'damage:partial', 0, 3, 7],
    ['DISPOSE', 'damage:complete', 0, 10, 0],
    ['OPEN', 'receipt:pending', 10, 0, 0],
    ['RELEASE', 'receipt:released', 10, 0, 0],
    ['RETURN', 'damage:return', 0, 0, 0],
  ] as const)(
    '%s %s with %i quarantined and %i disposed has %i units left for disposal',
    async (status, sourceKey, quarantineUnits, disposedUnits, remainingDisposalUnits) => {
      const incident = { id: 'incident', status, quantityUnits: 10 };
      const query = vi
        .fn()
        .mockResolvedValue([{ ...incident, sourceKey, quarantineUnits, disposedUnits }]);
      const db = { $queryRaw: query } as unknown as ScopedDb;

      expect(await listWarehouseQuality(db, scope)).toEqual([
        { ...incident, remainingDisposalUnits },
      ]);
    }
  );
});
