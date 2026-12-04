import { expect, it } from 'vitest';
import { packConversions } from './pack-conversion';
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

it('documents both current readings of the same stored carton', () => {
  expect(counts()).toEqual({ receiving: 200, counter: [40] });
});

it.fails(
  'receiving and counter agree on the carton size (pending the pack hierarchy decision)',
  () => {
    const { receiving, counter } = counts();
    expect(counter).toEqual([receiving]);
  }
);

it('uses the counter conversion at every level of an explicit BOX → STRIP → UNIT setup', () => {
  const setup = [
    { id: 'box', level: 'BOX', unitsPerParent: 1, parentPackLevelId: null },
    { id: 'strip', level: 'STRIP', unitsPerParent: 10, parentPackLevelId: 'box' },
    { id: 'unit', level: 'UNIT', unitsPerParent: 10, parentPackLevelId: 'strip' },
  ].map((level) => ({ ...level, effectiveFrom: at, effectiveTo: null }));
  const conversions = packConversions(setup, at);
  expect(conversions.map((row) => row.canonicalUnitsPerPack)).toEqual([100, 10, 1]);
  for (const row of conversions) {
    expect(
      packLevelCanonicalUnits({ packLevels: setup, packLevelId: row.packLevelId, at })
    ).toEqual([row.canonicalUnitsPerPack]);
  }
});
