/**
 * T3e review follow-up 3: the one rule for which lots may serve a sale line (level AND
 * size), and the available counts the counter shows from it, online and offline.
 * BOX1 > STRIP10 > UNIT10: box 100, strip 10, unit 1.
 */
import { describe, expect, it } from 'vitest';
import {
  MIS_SIZED_LOT_REASON,
  saleLineLotFits,
  saleLineServableUnits,
  saleLineSizeIsToday,
  type SaleLinePackLevel,
  type SaleLineSize,
  type SaleUnitOption,
} from './counter-pricing';
import { offlineSaleUnitsLeft } from './counter-offline-catalogue';
import { classifyCounterReplay } from './counter-replay-transport';
import { applyCounterReplayOutcome, type CounterQueueSnapshot } from './counter-command-queue';
import { saleUnitAvailableUnits } from '@/components/pharmacy/counter/counter-console';

const at = new Date('2026-12-01');
const levels: SaleLinePackLevel[] = [
  ['box', 'BOX', 1, null],
  ['strip', 'STRIP', 10, 'box'],
  ['unit', 'UNIT', 10, 'strip'],
].map(([id, level, unitsPerParent, parentPackLevelId]) => ({
  id: id as string,
  level: level as string,
  unitsPerParent: unitsPerParent as number,
  parentPackLevelId: parentPackLevelId as string | null,
  presentationId: 'tablet',
  versionGroupId: `${id}-group`,
  effectiveFrom: new Date('2020-01-01'),
  effectiveTo: null,
}));
const presentations = new Map([['tablet', { presentation: 'Tablet', dosageForm: 'tablet' }]]);

const mis = { packLevelId: 'strip', unitsPerPack: 100 }; // strip frozen at the old 100
const strip = { packLevelId: 'strip', unitsPerPack: 10 };
const box = { packLevelId: 'box', unitsPerPack: 100 };

const fits = (line: SaleLineSize, lots: { packLevelId: string; unitsPerPack: number }[]) =>
  saleLineLotFits({ packLevels: levels, presentations, line, lots, at }).map((row) => row.fit);

const stripOf100: SaleLineSize = {
  packLevelId: 'strip',
  canonicalUnitsPerSaleUnit: 100,
  saleUnit: 'PACK',
};
const boxOf100: SaleLineSize = {
  packLevelId: 'box',
  canonicalUnitsPerSaleUnit: 100,
  saleUnit: 'PACK',
};
const stripOf10: SaleLineSize = {
  packLevelId: 'strip',
  canonicalUnitsPerSaleUnit: 10,
  saleUnit: 'PACK',
};
const looseTablet: SaleLineSize = {
  packLevelId: 'unit',
  canonicalUnitsPerSaleUnit: 1,
  saleUnit: 'UNIT',
};

describe('T3e review 3: which lots may serve a sale line', () => {
  it("knows each line's size today: box 100, strip 10, a loose unit 1; strip 100 is not", () => {
    const today = (line: SaleLineSize) =>
      saleLineSizeIsToday({
        packLevels: levels,
        packLevelId: line.packLevelId!,
        canonicalUnitsPerSaleUnit: line.canonicalUnitsPerSaleUnit!,
        saleUnit: line.saleUnit,
        dosageForm: 'tablet',
        at,
      });
    expect([boxOf100, stripOf10, looseTablet, stripOf100].map(today)).toEqual([
      true,
      true,
      true,
      false,
    ]);
    // A PACK of one is not a loose unit: it must be a size its level holds today.
    expect(today({ packLevelId: 'strip', canonicalUnitsPerSaleUnit: 1, saleUnit: 'PACK' })).toBe(
      false
    );
  });

  it('S1: a "strip of 100" is served only by the mis-sized strip lot, whole packs only; never the box', () => {
    expect(fits(stripOf100, [mis, box])).toEqual(['WHOLE_PACKS', null]);
  });

  it('S2: a "box of 100" is served by the box lot only; the mis-sized strip lot is skipped', () => {
    expect(fits(boxOf100, [box, mis])).toEqual(['ANY', null]);
  });

  it('same level: a "strip of 100" never takes a correctly sized strip lot of 10', () => {
    expect(fits(stripOf100, [mis, strip])).toEqual(['WHOLE_PACKS', null]);
  });

  it('a normal strip or loose line takes correctly sized lots only, at any level, as before', () => {
    expect(fits(stripOf10, [mis, strip, box])).toEqual([null, 'ANY', 'ANY']);
    expect(fits(looseTablet, [mis, strip, box])).toEqual([null, 'ANY', 'ANY']);
  });

  it('a revised level still matches the lot received at its earlier version', () => {
    const revised = [
      ...levels.map((level) =>
        level.id === 'strip' ? { ...level, effectiveTo: new Date('2026-06-01') } : level
      ),
      { ...levels[1]!, id: 'strip-v2', effectiveFrom: new Date('2026-06-01'), effectiveTo: null },
    ];
    expect(
      saleLineLotFits({
        packLevels: revised,
        presentations,
        line: { ...stripOf100, packLevelId: 'strip-v2' },
        lots: [mis],
        at,
      }).map((row) => row.fit)
    ).toEqual(['WHOLE_PACKS']);
  });

  it('the inventory procedure (no level, no size) skips a mis-sized lot and takes the rest', () => {
    expect(fits({}, [mis, strip, box])).toEqual([null, 'ANY', 'ANY']);
  });

  it('a whole-packs-only bucket counts its sealed packs only, never loose units', () => {
    expect(
      saleLineServableUnits('WHOLE_PACKS', {
        unitsPerPack: 100,
        sealedPacks: 0,
        availableUnits: 60,
      })
    ).toBe(0);
    expect(
      saleLineServableUnits('WHOLE_PACKS', {
        unitsPerPack: 100,
        sealedPacks: 2,
        availableUnits: 250,
      })
    ).toBe(200);
    expect(
      saleLineServableUnits('WHOLE_PACKS', {
        unitsPerPack: 100,
        sealedPacks: 2,
        availableUnits: 150,
      })
    ).toBe(100);
    expect(
      saleLineServableUnits('ANY', { unitsPerPack: 10, sealedPacks: 0, availableUnits: 7 })
    ).toBe(7);
    expect(
      saleLineServableUnits(null, { unitsPerPack: 10, sealedPacks: 3, availableUnits: 30 })
    ).toBe(0);
  });
});

describe('T3e review 3: the online counter shows what the server will sell', () => {
  it('previews a unit against its own count, not the medicine total', () => {
    const row = {
      onHandUnits: 110,
      saleableUnits: [
        { kind: 'PACK' as const, canonicalUnitsPerSaleUnit: 10, wholeUnits: 1 },
        { kind: 'UNIT' as const, canonicalUnitsPerSaleUnit: 1, wholeUnits: 10 },
      ],
    } as unknown as Parameters<typeof saleUnitAvailableUnits>[0];
    expect(saleUnitAvailableUnits(row, { kind: 'UNIT', canonicalUnitsPerSaleUnit: 1 })).toBe(10);
    expect(saleUnitAvailableUnits(row, { kind: 'PACK', canonicalUnitsPerSaleUnit: 10 })).toBe(10);
    // A unit the row does not count (not sellable) falls back to the on-hand total.
    expect(saleUnitAvailableUnits(row, { kind: 'PACK', canonicalUnitsPerSaleUnit: 100 })).toBe(110);
  });
});

describe('T3e review 3: the offline counter counts only what its lot may give', () => {
  const misSizedUnits: SaleUnitOption[] = [
    { kind: 'PACK', packLevelId: 'strip', levelLabel: 'STRIP', canonicalUnitsPerSaleUnit: 100 },
    {
      kind: 'UNIT',
      packLevelId: 'strip',
      levelLabel: 'UNIT',
      canonicalUnitsPerSaleUnit: 1,
      notSellableReason: MIS_SIZED_LOT_REASON,
      notSellableCode: 'MIS_SIZED_LOT',
    },
  ];
  const correctUnits: SaleUnitOption[] = [
    { kind: 'PACK', packLevelId: 'strip', levelLabel: 'STRIP', canonicalUnitsPerSaleUnit: 10 },
    { kind: 'UNIT', packLevelId: 'strip', levelLabel: 'UNIT', canonicalUnitsPerSaleUnit: 1 },
  ];

  it('a mis-sized strip lot holding 150 units gives 1 sealed strip and no loose tablet', () => {
    const row = {
      packLevelId: 'strip',
      unitsPerPack: 100,
      unitsLeft: 150,
      saleUnits: misSizedUnits,
    };
    expect(misSizedUnits.map((option) => offlineSaleUnitsLeft(row, option))).toEqual([1, 0]);
    // A strip of 10 is never cut from it, even if one were offered.
    expect(offlineSaleUnitsLeft(row, correctUnits[0]!)).toBe(0);
  });

  it('a correctly sized strip lot holding 25 units gives 2 strips or 25 tablets', () => {
    const row = { packLevelId: 'strip', unitsPerPack: 10, unitsLeft: 25, saleUnits: correctUnits };
    expect(correctUnits.map((option) => offlineSaleUnitsLeft(row, option))).toEqual([2, 25]);
  });

  it('nothing left, nothing to sell', () => {
    const row = { packLevelId: 'strip', unitsPerPack: 10, unitsLeft: 0, saleUnits: correctUnits };
    expect(correctUnits.map((option) => offlineSaleUnitsLeft(row, option))).toEqual([0, 0]);
  });
});

describe('T3e review 3: a sale queued offline before the check is set aside, never retried', () => {
  it('a MIS_SIZED_LOT refusal quarantines the receipt for a manager with the reason', () => {
    const outcome = classifyCounterReplay({ status: 409, serverMessage: 'MIS_SIZED_LOT' });
    expect(outcome).toEqual({
      action: 'QUARANTINE',
      reason: 'REJECTED',
      message:
        'This sale took stock from a batch received at the wrong pack size, so the server cannot book it. Ask a manager to review the receipt and cash.',
    });
    const queue = {
      replay: 'READY',
      commands: [{ commandId: 'c1', status: 'IN_FLIGHT', attempts: 1 }],
      leases: [],
      quotas: [],
    } as unknown as CounterQueueSnapshot;
    const applied = applyCounterReplayOutcome(queue, { commandId: 'c1', outcome });
    expect(applied.discarded).toBeNull();
    expect(applied.snapshot.commands).toEqual([
      expect.objectContaining({
        commandId: 'c1',
        status: 'QUARANTINED',
        rejection:
          'This sale took stock from a batch received at the wrong pack size, so the server cannot book it. Ask a manager to review the receipt and cash.',
      }),
    ]);
  });
});
