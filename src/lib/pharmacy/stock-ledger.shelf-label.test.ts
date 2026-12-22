import { describe, expect, it, vi } from 'vitest';
import { allocateForSale } from './stock-ledger';

const scope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'cashier' };
const at = new Date('2026-11-17T00:00:00Z');
const input = { medicineId: 'med-a', requiredUnits: 10, at, idempotencyKeyPrefix: 'label-scan' };
function dbWithLots() {
  const rows = ['early', 'late'].map((id, index) => ({
    inventoryLotId: id,
    stockLocationId: 'shelf',
    ...scope,
    batchState: 'ACTIVE',
    disposition: 'AVAILABLE',
    expiresAt: new Date(`${2027 + index}-01-01T00:00:00Z`),
    receivedAt: at,
    availableUnits: 10,
    unitsPerPack: 10,
    sealedPacks: 1,
    looseUnits: 0,
  }));
  return {
    $queryRaw: vi.fn(async () => rows),
    pharmacyStockMovement: { create: vi.fn(async () => ({ id: 'movement' })) },
    pharmacyAllocationOverride: { create: vi.fn(async () => ({ id: 'override' })) },
  };
}

describe('shelf-label allocation under stock locks', () => {
  it.each(['late', 'foreign-lot', 'exhausted-lot'])(
    'refuses %s instead of substituting FEFO stock',
    async (expectedInventoryLotId) => {
      const db = dbWithLots();
      await expect(
        allocateForSale(db as never, scope, { ...input, expectedInventoryLotId })
      ).rejects.toThrow('LABEL_LOT_MISMATCH');
      expect(db.pharmacyStockMovement.create).not.toHaveBeenCalled();
      expect(db.pharmacyAllocationOverride.create).not.toHaveBeenCalled();
    }
  );

  it('refuses spilling a labelled lot into a second lot before any movement', async () => {
    const db = dbWithLots();
    await expect(
      allocateForSale(db as never, scope, {
        ...input,
        requiredUnits: 20,
        expectedInventoryLotId: 'early',
      })
    ).rejects.toThrow('LABEL_LOT_MISMATCH');
    expect(db.pharmacyStockMovement.create).not.toHaveBeenCalled();
  });

  it('sells the exact FEFO lot without manufacturing an approval', async () => {
    const db = dbWithLots();
    const result = await allocateForSale(db as never, scope, {
      ...input,
      expectedInventoryLotId: 'early',
    });
    expect(result.allocations).toEqual([
      expect.objectContaining({ inventoryLotId: 'early', units: 10 }),
    ]);
    expect(db.pharmacyAllocationOverride.create).not.toHaveBeenCalled();
  });

  it('uses the existing approved override for a non-FEFO label', async () => {
    const db = dbWithLots();
    const result = await allocateForSale(db as never, scope, {
      ...input,
      expectedInventoryLotId: 'late',
      override: {
        inventoryLotId: 'late',
        reason: 'Labelled pack selected',
        approvalPolicy: 'verified-pharmacist',
      },
    });
    expect(result.allocations).toEqual([
      expect.objectContaining({ inventoryLotId: 'late', units: 10 }),
    ]);
    expect(db.pharmacyAllocationOverride.create).toHaveBeenCalledOnce();
  });
});

describe('counter sales from a lot stored on several shelves', () => {
  const counterSale = { id: 'sale', unit: 'UNIT' as const, unitsPerSaleUnit: 1 };
  const sale = { ...input, counterSale, expectedInventoryLotId: 'early' };

  function shelves(firstAvailable = 10, secondAvailable = 14) {
    const db = dbWithLots();
    const shelf = {
      ...scope,
      inventoryLotId: 'early',
      stockLocationId: 'a',
      batchState: 'ACTIVE',
      disposition: 'AVAILABLE',
      expiresAt: new Date('2027-01-01'),
      receivedAt: at,
      availableUnits: firstAvailable,
      unitsPerPack: 10,
      sealedPacks: 1,
      looseUnits: 0,
      packDosageForm: 'Tablet',
    };
    const open = { ...shelf, stockLocationId: 'b', looseUnits: 4, availableUnits: secondAvailable };
    const rows = [
      shelf,
      open,
      { ...open, stockLocationId: 'c', availableUnits: 2, looseUnits: 8, sealedPacks: 0 },
      { ...open, stockLocationId: 'd', disposition: 'QUARANTINE' },
      { ...open, inventoryLotId: 'later', expiresAt: new Date('2028-01-01') },
    ];
    db.$queryRaw.mockResolvedValue(rows);
    return db;
  }

  it('takes open units first, respecting holds and blocked stock on the same lot', async () => {
    const db = shelves();
    const result = await allocateForSale(db as never, scope, { ...sale, requiredUnits: 6 });
    expect(result.allocations).toEqual([
      { inventoryLotId: 'early', stockLocationId: 'b', units: 4 },
      { inventoryLotId: 'early', stockLocationId: 'c', units: 2 },
    ]);
    expect(db.pharmacyStockMovement.create).toHaveBeenCalledTimes(2);
  });

  it('opens only the shortfall for strips without changing lots or duplicating debits', async () => {
    const db = shelves();
    const result = await allocateForSale(db as never, scope, {
      ...sale,
      counterSale: { ...counterSale, unit: 'STRIP', unitsPerSaleUnit: 5 },
      requiredUnits: 15,
    });
    expect(result.allocations).toEqual([
      { inventoryLotId: 'early', stockLocationId: 'a', units: 9 },
      { inventoryLotId: 'early', stockLocationId: 'b', units: 4 },
      { inventoryLotId: 'early', stockLocationId: 'c', units: 2 },
    ]);
    expect(db.pharmacyStockMovement.create).toHaveBeenCalledTimes(4);
    expect(db.pharmacyStockMovement.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        inventoryLotId: 'early',
        stockLocationId: 'a',
        actorId: scope.actorId,
        kind: 'BREAK_PACK',
        counterSaleId: 'sale',
        quantityUnits: 0,
      }),
    });
  });

  it('opens only the shelf that can cover the shortfall after holds', async () => {
    const db = shelves(3, 11);
    const result = await allocateForSale(db as never, scope, { ...sale, requiredUnits: 13 });
    expect(result.allocations).toEqual([
      { inventoryLotId: 'early', stockLocationId: 'b', units: 11 },
      { inventoryLotId: 'early', stockLocationId: 'c', units: 2 },
    ]);
    expect(db.pharmacyStockMovement.create).toHaveBeenCalledTimes(3);
  });

  it('leaves the original shelf allocation intact for a signed offline replay', async () => {
    const db = shelves();
    const result = await allocateForSale(db as never, scope, {
      ...sale,
      counterSale: { ...counterSale, offlineReplay: true },
      requiredUnits: 6,
    });
    expect(result.allocations).toEqual([
      { inventoryLotId: 'early', stockLocationId: 'a', units: 6 },
    ]);
  });
});
