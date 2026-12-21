import { expect, it } from 'vitest';
import { deriveLooseUnitPrice, priceFromLot } from './medicine';
import { previewSaleLine, saleUnitOptions } from './counter-pricing';
import { priceMixedLotAllocation } from './sales';
import { packUnits } from './pricing';

const box = { id: 'box', level: 'BOX', parentPackLevelId: null, unitsPerParent: 100 };
const lot = { printedMrpMinor: 5000, canonicalUnitsInPack: 100 };

it('refuses a rupee increment for a single tablet of a Rs 50 box of 100', () => {
  expect(() => deriveLooseUnitPrice({ ...lot, roundingIncrementMinor: 100 })).toThrow(/unit/i);
});

it('quotes and bills three tablets at 50 paisa each with a one-paisa increment', () => {
  const unitsPerPack = packUnits([box], box.id);
  const option = saleUnitOptions({ packLevels: [box], rootPackLevelId: box.id, unitsPerPack }).find(
    (o) => o.kind === 'UNIT'
  )!;
  const quote = previewSaleLine({
    option,
    quantity: 3,
    printedMrpMinor: 5000,
    unitsPerPack,
    roundingIncrementMinor: 1,
    availableUnits: 100,
  });
  const salePrice = priceFromLot({
    ...lot,
    canonicalUnitsPerSaleUnit: 1,
    roundingIncrementMinor: 1,
  });
  const bill = priceMixedLotAllocation(
    [{ units: 3, unitPriceMinor: salePrice.unitPriceMinor }],
    3,
    1
  );
  expect(quote).toMatchObject({ unitPriceMinor: 50, grossMinor: 150 });
  expect(bill).toMatchObject({
    unitPriceMinor: quote.unitPriceMinor,
    grossMinor: quote.grossMinor,
  });
});

it('checks the selected unit even when an old rule would round a smaller unit to zero', () => {
  expect(
    priceFromLot({ ...lot, canonicalUnitsPerSaleUnit: 100, roundingIncrementMinor: 100 })
      .unitPriceMinor
  ).toBe(5000);
  expect(() =>
    priceFromLot({ ...lot, canonicalUnitsPerSaleUnit: 1, roundingIncrementMinor: 100 })
  ).toThrow();
});

it('keeps pro-rata multiplication exact at the safe-integer boundary', () => {
  const max = Number.MAX_SAFE_INTEGER;
  expect(
    priceFromLot({
      printedMrpMinor: max,
      canonicalUnitsInPack: max,
      canonicalUnitsPerSaleUnit: max - 1,
      roundingIncrementMinor: 3,
    })
  ).toEqual({ proRataCeilingMinor: max - 1, unitPriceMinor: max - 1 });
  expect(() =>
    priceFromLot({
      printedMrpMinor: max + 1,
      canonicalUnitsInPack: 1,
      canonicalUnitsPerSaleUnit: 1,
    })
  ).toThrow('INVALID_PRICE');
});
