import { describe, expect, it } from 'vitest';
import type { CounterSearchRow } from './counter';
import { CounterCatalogueCache } from './counter-catalogue-cache';

const code = '8964000123456';
const branch = 'synthetic-branch';
function row(overrides: Partial<CounterSearchRow> = {}): CounterSearchRow {
  return {
    medicineId: 'synthetic-medicine',
    displayName: 'Fixture',
    brandName: null,
    manufacturer: null,
    strength: null,
    presentationId: 'synthetic-presentation',
    presentation: 'Tablet',
    dosageForm: 'Tablet',
    route: 'Oral',
    matchedOn: 'BARCODE',
    recommendedLotId: 'synthetic-lot',
    packLevelId: 'synthetic-pack',
    unitsPerPack: 1,
    printedMrpMinor: 100,
    roundingIncrementMinor: 1,
    batchNumber: 'fixture',
    nearestSafeExpiry: '2030-01-01T00:00:00.000Z',
    onHandUnits: 2,
    saleableUnits: [],
    saleUnits: [],
    restriction: {
      otc: true,
      rx: false,
      controlled: false,
      restricted: false,
      highAlert: false,
      lasa: false,
    },
    storage: { coldChain: false, locationKind: 'STORE', locationCode: null, locationName: null },
    blocked: [],
    ...overrides,
  };
}

describe('counter catalogue hints', () => {
  it('expires at ten seconds and sales never extend the original expiry', () => {
    let now = 0;
    const cache = new CounterCatalogueCache(() => now);
    cache.put(branch, code, row());
    now = 9_999;
    cache.sold('synthetic-medicine', 1);
    expect(cache.get(branch, code)?.onHandUnits).toBe(1);
    now = 10_000;
    expect(cache.get(branch, code)).toBeUndefined();
  });

  it('debits all barcode aliases without mutating the server response and refetches exhausted hints', () => {
    const cache = new CounterCatalogueCache();
    const source = row();
    cache.put(branch, code, source);
    cache.put(branch, '123456789', source);
    cache.sold(source.medicineId, 1);
    expect(source.onHandUnits).toBe(2);
    expect(cache.get(branch, '123456789')?.onHandUnits).toBe(1);
    cache.sold(source.medicineId, 1);
    expect(cache.get(branch, code)).toBeUndefined();
    expect(cache.get(branch, '123456789')).toBeUndefined();
  });

  it('never reuses sticker capacity after a partial sale of the same medicine', () => {
    const cache = new CounterCatalogueCache();
    const sticker = '7100000000000411';
    const unit = { kind: 'UNIT' as const, levelLabel: 'UNIT', canonicalUnitsPerSaleUnit: 1 };
    const pinned = row({
      medicineOnHandUnits: 5,
      saleUnits: [{ ...unit, packLevelId: 'synthetic-pack' }],
      saleableUnits: [
        {
          ...unit,
          wholeUnits: 2,
          pricedLotWholeUnits: 2,
          unpinnedWholeUnits: 5,
          unitPriceMinor: 100,
          proRataCeilingMinor: 100,
        },
      ],
      labelLot: {
        inventoryLotId: 'synthetic-lot',
        batchNumber: 'fixture',
        expiresAt: '2030-01-01T00:00:00.000Z',
        printedMrpMinor: 100,
        sellableUnits: 2,
        blockedBy: null,
      },
    });
    cache.put(branch, code, row({ onHandUnits: 5 }));
    cache.put(branch, sticker, pinned);
    cache.sold(pinned.medicineId, 1);
    expect(cache.get(branch, sticker)).toBeUndefined();
    expect(cache.get(branch, code)?.onHandUnits).toBe(4);
    expect(pinned.saleableUnits[0]?.unpinnedWholeUnits).toBe(5);
  });

  it.each(['rx', 'controlled', 'restricted', 'highAlert', 'lasa'] as const)(
    'never reuses a %s catalogue hint',
    (flag) => {
      const cache = new CounterCatalogueCache();
      const value = row();
      value.restriction[flag] = true;
      cache.put(branch, code, value);
      expect(cache.get(branch, code)).toBeUndefined();
    }
  );

  it('never caches fuzzy, serialized, unavailable or blocked results', () => {
    const cache = new CounterCatalogueCache();
    for (const value of [
      row({ matchedOn: 'NAME' }),
      row({ onHandUnits: 0 }),
      row({ blocked: ['EXPIRED'] }),
    ]) {
      cache.put(branch, code, value);
      expect(cache.get(branch, code)).toBeUndefined();
    }
    cache.put(branch, '(01)01234567890128(21)fixture', row());
    expect(cache.get(branch, '(01)01234567890128(21)fixture')).toBeUndefined();
  });

  it('bounds memory at 100 entries and clears an operator scope', () => {
    const cache = new CounterCatalogueCache();
    for (let i = 0; i <= 100; i++) cache.put(branch, String(100000 + i), row());
    expect(cache.get(branch, '100000')).toBeUndefined();
    expect(cache.get(branch, '100001')).toBeDefined();
    cache.clear();
    expect(cache.get(branch, '100001')).toBeUndefined();
  });

  it('never shares catalogue entries between instances', () => {
    const a = new CounterCatalogueCache();
    const b = new CounterCatalogueCache();
    a.put(branch, code, row());
    expect(b.get(branch, code)).toBeUndefined();
  });

  it('never answers one branch scan with another branch hint', () => {
    const cache = new CounterCatalogueCache();
    cache.put(branch, code, row());
    expect(cache.get('other-branch', code)).toBeUndefined();
    expect(cache.get(branch, code)).toBeDefined();
    cache.put('', code, row());
    expect(cache.get('', code)).toBeUndefined();
  });
});
