/**
 * A sale unit whose price would round to zero is refused for that unit alone: the search,
 * the stock alternatives, the sale writer's refusal and the offline bill all keep working.
 */
import { describe, expect, it, vi } from 'vitest';
import { counterSearchBalances } from '@/lib/test-support/counter-search-balances';

import { searchCounterCatalog } from './counter';
import { ZERO_PRICE_UNIT_REASON } from './counter-pricing';
import { shelfLabelCode } from './shelf-label-code';

const scope = { organizationId: 'org-a', branchId: 'branch-a' };
const at = new Date('2026-11-15T06:00:00Z');

function counterDb(pack: { printedMrpMinor: number; roundingIncrementMinor: number }) {
  const lot = {
    id: 'lot-a',
    shelfLabelNumber: 8,
    packLevelId: 'pack-box',
    unitsPerPack: 10,
    printedMrpMinor: pack.printedMrpMinor,
    receivedAt: new Date('2026-01-01T00:00:00Z'),
    batch: {
      batchNumber: 'B-1',
      expiresAt: new Date('2028-01-01T00:00:00Z'),
      state: 'ACTIVE',
      medicineId: 'med-a',
    },
  };
  return {
    medicineBarcode: { findFirst: vi.fn(async () => ({ presentation: { medicineId: 'med-a' } })) },
    medicineAlias: { findMany: vi.fn(async () => []) },
    medicineStrengthComponent: { findMany: vi.fn(async () => []) },
    presentation: { findMany: vi.fn(async () => []) },
    medicine: {
      findMany: vi.fn(async ({ include }: { include?: unknown }) =>
        include
          ? [
              {
                id: 'med-a',
                productName: 'Paracetamol',
                brandName: null,
                manufacturer: null,
                rx: false,
                otc: true,
                restricted: false,
                controlled: false,
                highAlert: false,
                lasa: false,
                coldChain: false,
                strengths: [],
                presentations: [{ id: 'p', presentation: 'Tablet', dosageForm: null, route: null }],
              },
            ]
          : []
      ),
    },
    pharmacyInventoryLot: {
      findFirst: vi.fn(async () => ({ id: lot.id, batch: { medicineId: 'med-a' } })),
      findMany: vi.fn(async () => [lot]),
    },
    packLevel: {
      findMany: vi.fn(async () => [
        {
          id: 'pack-box',
          level: 'BOX',
          parentPackLevelId: null,
          unitsPerParent: 1,
          presentationId: 'p',
        },
        {
          id: 'pack-tab',
          level: 'TABLET',
          parentPackLevelId: 'pack-box',
          unitsPerParent: 10,
          presentationId: 'p',
        },
      ]),
    },
    medicinePackMrp: {
      findMany: vi.fn(async () => [
        {
          packLevelId: 'pack-box',
          batchReference: 'B-1',
          roundingIncrementMinor: pack.roundingIncrementMinor,
        },
      ]),
    },
    ...counterSearchBalances(scope, [
      {
        ...scope,
        inventoryLotId: lot.id,
        stockLocationId: 'shelf',
        disposition: 'AVAILABLE',
        onHandUnits: 30,
        sealedPacks: 3,
      },
    ]),
    pharmacyStockLocation: {
      findMany: vi.fn(async () => [{ id: 'shelf', kind: 'SHELF', code: 'A1', name: 'Shelf A' }]),
    },
  };
}

describe('a sale unit whose price would be zero', () => {
  it('stays in the search result marked not sellable while the pack is still sold', async () => {
    const db = counterDb({ printedMrpMinor: 1234, roundingIncrementMinor: 500 });
    const { rows } = await searchCounterCatalog(db as never, scope, {
      query: shelfLabelCode(8),
      at,
    });
    expect(rows).toHaveLength(1);
    const units = rows[0]!.saleUnits;
    const pack = units.find((unit) => unit.canonicalUnitsPerSaleUnit === 10)!;
    const loose = units.find((unit) => unit.canonicalUnitsPerSaleUnit === 1)!;
    expect(pack.notSellableReason).toBeUndefined();
    expect(loose.notSellableReason).toBe(ZERO_PRICE_UNIT_REASON);
    expect(rows[0]!.saleableUnits).toEqual([
      expect.objectContaining({ canonicalUnitsPerSaleUnit: 10, unitPriceMinor: 1234 }),
    ]);
  });

  it('marks every unit, pack included, when the printed MRP is zero', async () => {
    const db = counterDb({ printedMrpMinor: 0, roundingIncrementMinor: 1 });
    const { rows } = await searchCounterCatalog(db as never, scope, {
      query: shelfLabelCode(8),
      at,
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.saleUnits.length).toBeGreaterThan(0);
    expect(
      rows[0]!.saleUnits.every((unit) => unit.notSellableReason === ZERO_PRICE_UNIT_REASON)
    ).toBe(true);
    expect(rows[0]!.saleableUnits).toEqual([]);
  });
});
