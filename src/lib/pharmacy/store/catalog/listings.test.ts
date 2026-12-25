import { describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { listShopPacks } from './listings';

const scope = { organizationId: 'pharmacy', branchId: 'main' };
const filters = { page: 1, hiddenMedicineIds: [], hiddenFamilies: [] };
const product = {
  medicineId: 'medicine',
  presentationId: 'presentation',
  packLevelId: 'box',
  productName: 'Sample',
  brandName: null,
  presentation: '10 tablets',
  packLabel: 'BOX',
  family: 'PHARMACEUTICAL',
  prescriptionNeeded: true,
};
const candidate = {
  ...product,
  wholePackOnly: false,
  sellingPriceMinor: null as number | null,
};
const lot = {
  ...scope,
  medicineId: product.medicineId,
  packLevelId: product.packLevelId,
  inventoryLotId: 'lot',
  stockLocationId: 'shelf',
  batchState: 'ACTIVE',
  disposition: 'AVAILABLE',
  expiresAt: null as Date | null,
  receivedAt: new Date(0),
  unitsPerPack: 10,
  printedMrpMinor: 1250,
  availableUnits: 27,
  sealedPacks: 2,
};

// Exercise the real shared reservation quote. Stub only the DB reads, including
// a possible stock change between the SQL page and its batched recheck.
function reader(rows: (typeof candidate)[], lots: (typeof lot)[]) {
  const query = vi
    .fn<(query: Prisma.Sql) => Promise<unknown[]>>()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce(rows)
    .mockResolvedValueOnce(lots);
  const levels = vi.fn().mockResolvedValue([]);
  const db = { $queryRaw: query, packLevel: { findMany: levels } } as unknown as ScopedDb;
  return { db, query, levels };
}

describe('public shop pack listing', () => {
  it('uses the same eligible lot for size, price and quantity and exposes only shop fields', async () => {
    const internal = { ...candidate, supplierId: 'private', controlled: true };
    const { db } = reader(
      [internal],
      [
        {
          ...lot,
          inventoryLotId: 'earlier',
          batchState: 'RECALLED',
          printedMrpMinor: 100,
          unitsPerPack: 1,
        },
        lot,
      ]
    );
    expect(await listShopPacks(db, scope, filters)).toEqual({
      items: [{ ...product, unitsPerPack: 10, unitPriceMinor: 1250, availablePacks: 2 }],
      hasMore: false,
    });
  });

  it('stops at the first lot whose printed price is below the basket quote', async () => {
    const rows = [
      lot,
      { ...lot, inventoryLotId: 'second', receivedAt: new Date(1000), printedMrpMinor: 900 },
      { ...lot, inventoryLotId: 'third', receivedAt: new Date(2000) },
    ];
    const high = await listShopPacks(reader([candidate], rows).db, scope, filters);
    expect(high.items[0]).toMatchObject({ unitPriceMinor: 1250, availablePacks: 2 });
    const low = await listShopPacks(
      reader([{ ...candidate, sellingPriceMinor: 900 }], rows).db,
      scope,
      filters
    );
    expect(low.items[0]).toMatchObject({ unitPriceMinor: 900, availablePacks: 8 });
  });

  it.each([
    [900, 900],
    [1750, 1250],
  ])(
    'caps a selling policy of %i at the current printed MRP',
    async (sellingPriceMinor, expected) => {
      const { db } = reader([{ ...candidate, sellingPriceMinor }], [lot]);
      const { items } = await listShopPacks(db, scope, filters);
      expect(items[0]?.unitPriceMinor).toBe(expected);
    }
  );

  it.each([
    { availableUnits: 9 },
    { availableUnits: 0 },
    { branchId: 'elsewhere' },
    { organizationId: 'different' },
    { disposition: 'QUARANTINE' },
    { expiresAt: new Date(0) },
    { printedMrpMinor: 0 },
  ])('removes a pack that loses eligibility at recheck %o', async (change) => {
    const { db } = reader([candidate], [{ ...lot, ...change }]);
    expect(await listShopPacks(db, scope, filters)).toEqual({ items: [], hasMore: false });
  });

  it('counts only sealed packs for a whole-pack-only medicine', async () => {
    const { db } = reader(
      [{ ...candidate, wholePackOnly: true }],
      [
        {
          ...lot,
          inventoryLotId: 'loose',
          availableUnits: 8,
          sealedPacks: 0,
          printedMrpMinor: 200,
        },
        { ...lot, sealedPacks: 1 },
      ]
    );
    const { items } = await listShopPacks(db, scope, filters);
    expect(items).toEqual([
      { ...product, unitsPerPack: 10, unitPriceMinor: 1250, availablePacks: 1 },
    ]);
  });

  it('uses the frozen size and printed price for a sealed lot with a different pack size', async () => {
    const { db, levels } = reader(
      [{ ...candidate, sellingPriceMinor: 300 }],
      [
        { ...lot, unitsPerPack: 20, sealedPacks: 1 },
        { ...lot, inventoryLotId: 'new-size' },
      ]
    );
    levels.mockResolvedValue([
      {
        id: product.packLevelId,
        presentationId: 'presentation',
        presentation: { presentation: product.presentation, dosageForm: 'tablet' },
        parentPackLevelId: null,
        effectiveFrom: new Date(0),
        effectiveTo: null,
        level: 'BOX',
        unitsPerParent: 10,
      },
    ]);
    const { items } = await listShopPacks(db, scope, filters);
    expect(items).toEqual([
      { ...product, unitsPerPack: 20, unitPriceMinor: 1250, availablePacks: 1 },
    ]);
  });

  it('binds literal search, direct lookup and owner exclusions in the paged SQL', async () => {
    const { db, query } = reader([], []);
    const search = "50%_'";
    const pack = 'requested-pack';
    await listShopPacks(db, scope, {
      search: '  ' + search,
      pack,
      family: 'DEVICE',
      page: 3,
      hiddenFamilies: ['FRONT_SHOP'],
      hiddenMedicineIds: ['hidden'],
    });
    expect(query).toHaveBeenCalledTimes(2);
    const sql = query.mock.calls[1]![0];
    expect(sql.text).not.toContain(search);
    expect(sql.values).toEqual(
      expect.arrayContaining([
        scope.organizationId,
        scope.branchId,
        search,
        pack,
        'DEVICE',
        'FRONT_SHOP',
        'hidden',
      ])
    );
    expect(sql.values.slice(-2)).toEqual([25, 48]);
  });

  it('quotes a page in one batch and keeps the extra row out of the results', async () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({ ...candidate, packLevelId: String(i) }));
    const { db, query, levels } = reader(
      rows,
      rows.map(({ packLevelId }) => ({ ...lot, packLevelId }))
    );
    const { items, hasMore } = await listShopPacks(db, scope, filters);
    expect(items.map((p) => p.packLevelId)).toEqual(rows.slice(0, 24).map((p) => p.packLevelId));
    expect(hasMore).toBe(true);
    expect(query).toHaveBeenCalledTimes(3);
    expect(levels).toHaveBeenCalledTimes(1);
  });

  it.each([0, -1, 1.5, Number.MAX_SAFE_INTEGER])('skips invalid page %i', async (page) => {
    const { db, query } = reader([], []);
    expect(await listShopPacks(db, scope, { ...filters, page })).toEqual({
      items: [],
      hasMore: false,
    });
    expect(query).not.toHaveBeenCalled();
  });
});
