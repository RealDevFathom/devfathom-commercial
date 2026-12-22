import { describe, expect, it } from 'vitest';
import { basePackUnitsDownChain, describePackConversion, packConversions } from './pack-conversion';
import {
  MIS_SIZED_LOT_REASON,
  packLevelCanonicalUnits,
  previewSaleLine,
  resolveCounterSaleUnits,
  saleUnitOptions,
  type PackLevelNode,
} from './counter-pricing';

const at = new Date('2026-12-01');
type Dated = PackLevelNode & { effectiveFrom: Date; effectiveTo: Date | null };
const chain = (layout: readonly (readonly [string, number])[]): Dated[] =>
  layout.map(([level, unitsPerParent], index) => ({
    id: level.toLowerCase(),
    level,
    unitsPerParent,
    parentPackLevelId: index === 0 ? null : layout[index - 1]![0].toLowerCase(),
    effectiveFrom: new Date('2020-01-01'),
    effectiveTo: null,
  }));
/** What receiving freezes as a lot's `unitsPerPack` at `id`. */
const receiving = (levels: readonly Dated[], id: string) =>
  packConversions(levels, at).find((pack) => pack.packLevelId === id)?.canonicalUnitsPerPack;
/** What the counter's sale-unit check accepts for one pack at `id`. */
const counter = (levels: readonly Dated[], id: string) =>
  packLevelCanonicalUnits({ packLevels: levels, packLevelId: id, at });
/** The pack a lot received at `id` with the receiving size is sold in at the counter. */
const counterPack = (levels: readonly Dated[], id: string, unitsPerPack: number) =>
  saleUnitOptions({ packLevels: levels, rootPackLevelId: id, unitsPerPack })[0]!
    .canonicalUnitsPerSaleUnit;

describe('T3e: receiving and the counter size every level by one rule', () => {
  // [shape, layout, base units per pack at each level after T3e]
  it.each([
    [
      'BOX1 > STRIP10 > UNIT10',
      [
        ['BOX', 1],
        ['STRIP', 10],
        ['UNIT', 10],
      ],
      [100, 10, 1],
    ],
    [
      'BOX1 > STRIP2 > UNIT10',
      [
        ['BOX', 1],
        ['STRIP', 2],
        ['UNIT', 10],
      ],
      [20, 10, 1],
    ],
    [
      'BOX1 > UNIT60',
      [
        ['BOX', 1],
        ['UNIT', 60],
      ],
      [60, 1],
    ],
    [
      'CARTON1 > BOX5 > STRIP10 > UNIT10',
      [
        ['CARTON', 1],
        ['BOX', 5],
        ['STRIP', 10],
        ['UNIT', 10],
      ],
      [500, 100, 10, 1],
    ],
    [
      // The carton's own 5 has no parent to count against: 4 boxes x 10 strips x 10 units.
      'CARTON5 > BOX4 > STRIP10 > UNIT10',
      [
        ['CARTON', 5],
        ['BOX', 4],
        ['STRIP', 10],
        ['UNIT', 10],
      ],
      [400, 100, 10, 1],
    ],
    [
      'CARTON2 > BOX10 > STRIP10',
      [
        ['CARTON', 2],
        ['BOX', 10],
        ['STRIP', 10],
      ],
      [200, 100, 10],
    ],
    [
      'BOX10 > STRIP10',
      [
        ['BOX', 10],
        ['STRIP', 10],
      ],
      [100, 10],
    ],
    [
      'BOX10 > STRIP10 > UNIT1',
      [
        ['BOX', 10],
        ['STRIP', 10],
        ['UNIT', 1],
      ],
      [100, 10, 1],
    ],
    // A standalone pack under a label the database accepts (PACK is not a stored level).
    ['standalone BOX30', [['BOX', 30]], [30]],
  ] as const)('%s', (_name, layout, sizes) => {
    const levels = chain(layout);
    const ids = levels.map((level) => level.id);
    expect(ids.map((id) => receiving(levels, id))).toEqual(sizes);
    expect(ids.map((id) => counter(levels, id))).toEqual(sizes.map((size) => [size]));
    expect(ids.map((id, index) => counterPack(levels, id, sizes[index]!))).toEqual(sizes);
    // The counter's toggle for a lot at the top offers every level at the same sizes.
    if (levels.length > 1) {
      expect(
        saleUnitOptions({
          packLevels: levels,
          rootPackLevelId: ids[0]!,
          unitsPerPack: sizes[0]!,
        }).map((option) => option.canonicalUnitsPerSaleUnit)
      ).toEqual(sizes);
    }
    // Levels multiply up: each level is a whole number of the level inside it.
    for (let index = 0; index + 1 < sizes.length; index += 1) {
      expect(sizes[index]! % sizes[index + 1]!).toBe(0);
    }
  });

  it('a superseded pack version: the effective version sizes the chain its children hang from', () => {
    // Revising a level closes it and adds a successor without reparenting its children.
    const levels = [
      {
        id: 'carton-v1',
        level: 'CARTON',
        unitsPerParent: 9,
        parentPackLevelId: null,
        versionGroupId: 'g-carton',
        effectiveFrom: new Date('2025-01-01'),
        effectiveTo: new Date('2026-06-01'),
      },
      {
        id: 'carton-v2',
        level: 'CARTON',
        unitsPerParent: 2,
        parentPackLevelId: null,
        versionGroupId: 'g-carton',
        effectiveFrom: new Date('2026-06-01'),
        effectiveTo: null,
      },
      {
        id: 'box',
        level: 'BOX',
        unitsPerParent: 10,
        parentPackLevelId: 'carton-v1',
        versionGroupId: 'g-box',
        effectiveFrom: new Date('2025-01-01'),
        effectiveTo: null,
      },
      {
        id: 'strip',
        level: 'STRIP',
        unitsPerParent: 10,
        parentPackLevelId: 'box',
        versionGroupId: 'g-strip',
        effectiveFrom: new Date('2025-01-01'),
        effectiveTo: null,
      },
    ];
    const ids = ['carton-v2', 'box', 'strip'];
    expect(ids.map((id) => receiving(levels, id))).toEqual([200, 100, 10]);
    expect(ids.map((id) => counter(levels, id))).toEqual([[200], [100], [10]]);
    // While v1 was in force it held 9 boxes: 900 on both sides.
    const earlier = new Date('2026-01-01');
    expect(packConversions(levels, earlier).find((p) => p.packLevelId === 'carton-v1')).toEqual(
      expect.objectContaining({ canonicalUnitsPerPack: 900 })
    );
    expect(
      packLevelCanonicalUnits({ packLevels: levels, packLevelId: 'carton-v1', at: earlier })
    ).toEqual([900]);
  });

  it('agrees on every level of generated chains (property)', () => {
    // A fixed-seed generator so a failure is reproducible.
    let seed = 0x5eed;
    const next = (bound: number) => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return Math.floor(seed / 65_536) % bound;
    };
    const labels = ['CARTON', 'BOX', 'STRIP', 'PACK', 'UNIT', 'TABLET'];
    let checked = 0;
    for (let run = 0; run < 2_000; run += 1) {
      const depth = 1 + next(4);
      const layout = Array.from(
        { length: depth },
        () => [labels[next(labels.length)]!, 1 + next(12)] as const
      );
      const levels = layout.map(([level, unitsPerParent], index) => ({
        id: `l${index}`,
        level,
        unitsPerParent,
        parentPackLevelId: index === 0 ? null : `l${index - 1}`,
        effectiveFrom: new Date('2020-01-01'),
        effectiveTo: null,
      }));
      const sizes = basePackUnitsDownChain(levels, false);
      levels.forEach((level, index) => {
        expect(receiving(levels, level.id)).toBe(sizes[index]);
        expect(counter(levels, level.id)).toEqual([sizes[index]]);
        expect(counterPack(levels, level.id, sizes[index]!)).toBe(sizes[index]);
        // Any sub-chain from a level down gives the full chain's numbers.
        expect(basePackUnitsDownChain(levels.slice(index), index > 0)).toEqual(sizes.slice(index));
        if (index + 1 < sizes.length) expect(sizes[index]! % sizes[index + 1]!).toBe(0);
        checked += 1;
      });
    }
    expect(checked).toBeGreaterThan(4_000);
  });

  it('freezes a strip lot of BOX1 > STRIP10 > UNIT10 at 10 units and sells it as 10', () => {
    const levels = chain([
      ['BOX', 1],
      ['STRIP', 10],
      ['UNIT', 10],
    ]);
    const strip = packConversions(levels, at).find((pack) => pack.packLevelId === 'strip')!;
    expect(strip.canonicalUnitsPerPack).toBe(10);
    expect(describePackConversion(strip)).toBe('1 STRIP = 10 UNITs = 10 units');
    expect(
      describePackConversion(packConversions(levels, at).find((p) => p.packLevelId === 'box')!)
    ).toBe('1 BOX = 10 STRIPs = 100 UNITs = 100 units');
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: 'strip',
      lotPackLevelLabel: 'STRIP',
      lotUnitsPerPack: 10,
      dosageForm: 'tablet',
      at,
    });
    expect(resolved.packMismatch).toBeNull();
    expect(
      resolved.saleUnits.map((option) => [
        option.kind,
        option.levelLabel,
        option.canonicalUnitsPerSaleUnit,
      ])
    ).toEqual([
      ['PACK', 'STRIP', 10],
      ['UNIT', 'UNIT', 1],
    ]);
    // A strip with a printed MRP of Rs 10.00 sells at Rs 10.00, a tablet at Rs 1.00.
    const preview = (index: number) =>
      previewSaleLine({
        option: resolved.saleUnits[index]!,
        quantity: 1,
        printedMrpMinor: 1_000,
        unitsPerPack: 10,
        availableUnits: 10,
      });
    expect(preview(0)).toMatchObject({ canonicalUnits: 10, grossMinor: 1_000 });
    expect(preview(1)).toMatchObject({ canonicalUnits: 1, grossMinor: 100 });
  });

  it('rejects a lot whose frozen size is the old counter reading when selling the carton', () => {
    const levels = chain([
      ['CARTON', 2],
      ['BOX', 10],
      ['STRIP', 10],
    ]);
    expect(() =>
      saleUnitOptions({ packLevels: levels, rootPackLevelId: 'carton', unitsPerPack: 20 })
    ).toThrow();
  });
});

describe('T3e: an existing lot keeps the size it was received at', () => {
  it('sells a strip lot frozen at the old 100-unit reading only by its own frozen size', () => {
    // Received before T3e: one strip of BOX1 > STRIP10 > UNIT10 frozen as 100 units.
    const levels = chain([
      ['BOX', 1],
      ['STRIP', 10],
      ['UNIT', 10],
    ]);
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: 'strip',
      lotPackLevelLabel: 'STRIP',
      lotUnitsPerPack: 100,
      dosageForm: 'tablet',
      at,
    });
    expect(resolved.packMismatch).toBeNull();
    // Not re-anchored as a "box of 100" with a "strip of 10" cut from the strip.
    expect(
      resolved.saleUnits.map((option) => [
        option.kind,
        option.levelLabel,
        option.canonicalUnitsPerSaleUnit,
      ])
    ).toEqual([
      ['PACK', 'STRIP', 100],
      ['UNIT', 'UNIT', 1],
    ]);
    // The sealed strip sells at its printed MRP and takes the 100 units it was booked as.
    expect(
      previewSaleLine({
        option: resolved.saleUnits[0]!,
        quantity: 1,
        printedMrpMinor: 1_000,
        unitsPerPack: 100,
        availableUnits: 100,
      })
    ).toMatchObject({ canonicalUnits: 100, grossMinor: 1_000 });
  });

  it('sells a carton lot frozen at the old 2000-unit reading by its frozen size', () => {
    const levels = chain([
      ['CARTON', 5],
      ['BOX', 4],
      ['STRIP', 10],
      ['UNIT', 10],
    ]);
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: 'carton',
      lotPackLevelLabel: 'CARTON',
      lotUnitsPerPack: 2_000,
      dosageForm: 'tablet',
      at,
    });
    expect(
      resolved.saleUnits.map((option) => [
        option.kind,
        option.levelLabel,
        option.canonicalUnitsPerSaleUnit,
      ])
    ).toEqual([
      ['PACK', 'CARTON', 2_000],
      ['UNIT', 'UNIT', 1],
    ]);
  });

  it('a carton lot frozen at 100 under a 200-unit setup keeps its own size', () => {
    const levels = chain([
      ['CARTON', 2],
      ['BOX', 10],
      ['STRIP', 10],
    ]);
    const resolved = resolveCounterSaleUnits({
      packLevels: levels,
      lotPackLevelId: 'carton',
      lotPackLevelLabel: 'CARTON',
      lotUnitsPerPack: 100,
      dosageForm: 'tablet',
      at,
    });
    // Mis-sized (the setup's carton is 200): only its own sealed carton of 100 is sellable.
    expect(resolved).toEqual({
      saleUnits: [
        {
          kind: 'PACK',
          packLevelId: 'carton',
          levelLabel: 'CARTON',
          canonicalUnitsPerSaleUnit: 100,
        },
        {
          kind: 'UNIT',
          packLevelId: 'carton',
          levelLabel: 'UNIT',
          canonicalUnitsPerSaleUnit: 1,
          notSellableReason: MIS_SIZED_LOT_REASON,
          notSellableCode: 'MIS_SIZED_LOT',
        },
      ],
      packMismatch: null,
    });
  });
});
