import { expect, it } from 'vitest';
import { packConversions, salePackUnits } from './pack-conversion';
import { packLevelCanonicalUnits } from './counter-pricing';

const at = new Date('2026-12-01');
const levels = [
  { id: 'carton', level: 'CARTON', unitsPerParent: 5, parentPackLevelId: null },
  { id: 'box', level: 'BOX', unitsPerParent: 4, parentPackLevelId: 'carton' },
  { id: 'strip', level: 'STRIP', unitsPerParent: 10, parentPackLevelId: 'box' },
].map((level) => ({ ...level, effectiveFrom: at, effectiveTo: null }));

function counts() {
  return {
    receiving: packConversions(levels, at).find((level) => level.packLevelId === 'carton')!
      .canonicalUnitsPerPack,
    counter: packLevelCanonicalUnits({ packLevels: levels, packLevelId: 'carton', at }),
  };
}

it('reads the stored carton as 200 units in both receiving and the counter', () => {
  expect(counts()).toEqual({ receiving: 200, counter: [200] });
});

it('receiving and counter agree on the carton size', () => {
  const { receiving, counter } = counts();
  expect(counter).toEqual([receiving]);
});

// T3e: receiving sizes every level by `basePackUnitsDownChain`, the counter's rule.
// A UNIT-leaf chain counts each level inside its parent (BOX1 > STRIP10 > UNIT10 is
// 100 / 10 / 1; the top level's own value is not used, so CARTON5 is 4 x 10 x 10 = 400);
// a container leaf or a UNIT1 leaf multiplies down (200 / 40 / 10, 100 / 10 / 1).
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
    'BOX10 > STRIP10 > UNIT1',
    [
      ['BOX', 10],
      ['STRIP', 10],
      ['UNIT', 1],
    ],
    [100, 10, 1],
  ],
  [
    'CARTON5 > BOX4 > STRIP10',
    [
      ['CARTON', 5],
      ['BOX', 4],
      ['STRIP', 10],
    ],
    [200, 40, 10],
  ],
] as const)('sizes every level of %s by the shared rule', (_name, layout, expectedCounts) => {
  const chain = layout.map(([level, unitsPerParent]) => ({
    packLevelId: level,
    level,
    unitsPerParent,
  }));
  const setup = chain.map(({ packLevelId: id, level, unitsPerParent }, index) => ({
    id,
    level,
    unitsPerParent,
    parentPackLevelId: chain[index - 1]?.packLevelId ?? null,
    effectiveFrom: at,
    effectiveTo: null,
  }));
  expect(packConversions(setup, at)).toEqual(
    chain.map(({ packLevelId, level }, index) => ({
      packLevelId,
      level,
      canonicalUnitsPerPack: expectedCounts[index],
      chain: chain.slice(index).map((step, offset) => ({
        ...step,
        canonicalUnitsPerPack: expectedCounts[index + offset],
      })),
    }))
  );
});

it('keeps explicit sale conversions aligned with the counter', () => {
  const setup = [
    { id: 'box', level: 'BOX', unitsPerParent: 1, parentPackLevelId: null },
    { id: 'strip', level: 'STRIP', unitsPerParent: 10, parentPackLevelId: 'box' },
    { id: 'unit', level: 'UNIT', unitsPerParent: 10, parentPackLevelId: 'strip' },
  ];
  expect(setup.map(({ id }) => salePackUnits(setup, id, at))).toEqual([100, 10, 1]);
  for (const { id } of setup) {
    expect(packLevelCanonicalUnits({ packLevels: setup, packLevelId: id, at })).toEqual([
      salePackUnits(setup, id, at),
    ]);
  }
});
