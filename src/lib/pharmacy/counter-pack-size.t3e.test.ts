import { describe, expect, it } from 'vitest';
import { packConversions } from './pack-conversion';
import {
  packLevelCanonicalUnits,
  resolveCounterSaleUnits,
  saleUnitOptions,
  type PackLevelNode,
} from './counter-pricing';

const at = new Date('2026-12-01');
const chain = (layout: readonly (readonly [string, number])[]): PackLevelNode[] =>
  layout.map(([level, unitsPerParent], index) => ({
    id: level.toLowerCase(),
    level,
    unitsPerParent,
    parentPackLevelId: index === 0 ? null : layout[index - 1]![0].toLowerCase(),
  }));
const receiving = (levels: PackLevelNode[], id: string) =>
  packConversions(
    levels.map((level) => ({ ...level, effectiveFrom: at, effectiveTo: null })),
    at
  ).find((pack) => pack.packLevelId === id)!.canonicalUnitsPerPack;
const counter = (levels: PackLevelNode[], id: string) =>
  packLevelCanonicalUnits({ packLevels: levels, packLevelId: id, at });

describe('counter pack size follows receiving', () => {
  it.each([
    [
      'carton of 2 boxes x 10 strips x 10 units',
      [
        ['CARTON', 2],
        ['BOX', 10],
        ['STRIP', 10],
      ],
      'carton',
      200,
    ],
    ['standalone pack', [['PACK', 30]], 'pack', 30],
    [
      'BOX1 > STRIP10 > UNIT10',
      [
        ['BOX', 1],
        ['STRIP', 10],
        ['UNIT', 10],
      ],
      'box',
      100,
    ],
    [
      'BOX10 > STRIP10',
      [
        ['BOX', 10],
        ['STRIP', 10],
      ],
      'box',
      100,
    ],
  ] as const)('%s = %i units on both sides', (_n, layout, id, units) => {
    const levels = chain(layout);
    expect(receiving(levels, id)).toBe(units);
    expect(counter(levels, id)).toEqual([units]);
    const options = saleUnitOptions({
      packLevels: levels,
      rootPackLevelId: id,
      unitsPerPack: units,
    });
    expect(options[0]!.canonicalUnitsPerSaleUnit).toBe(units);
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

  it('a superseded pack version is ignored; the effective one sets the size', () => {
    const old = { id: 'carton-v1', level: 'CARTON', unitsPerParent: 9, parentPackLevelId: null };
    const current = {
      id: 'carton-v2',
      level: 'CARTON',
      unitsPerParent: 2,
      parentPackLevelId: null,
    };
    const box = { id: 'box', level: 'BOX', unitsPerParent: 10, parentPackLevelId: 'carton-v2' };
    const strip = { id: 'strip', level: 'STRIP', unitsPerParent: 10, parentPackLevelId: 'box' };
    const dated = [
      {
        ...old,
        effectiveFrom: new Date('2025-01-01'),
        effectiveTo: new Date('2026-06-01'),
        versionGroupId: 'g',
      },
      { ...current, effectiveFrom: new Date('2026-06-01'), effectiveTo: null, versionGroupId: 'g' },
      { ...box, effectiveFrom: new Date('2025-01-01'), effectiveTo: null, versionGroupId: 'b' },
      { ...strip, effectiveFrom: new Date('2025-01-01'), effectiveTo: null, versionGroupId: 's' },
    ];
    const levels = dated.filter((l) => l.id !== 'carton-v1');
    expect(receiving(levels, 'carton-v2')).toBe(200);
    expect(packLevelCanonicalUnits({ packLevels: dated, packLevelId: 'carton-v2', at })).toContain(
      200
    );
  });

  it('a lot whose frozen size differs from today’s setup keeps its own size', () => {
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
    expect(resolved.saleUnits.length).toBeGreaterThan(0);
    expect(resolved.saleUnits[0]!.canonicalUnitsPerSaleUnit).toBe(100);
  });
});
