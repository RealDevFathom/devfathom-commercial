import { describe, expect, it } from 'vitest';

import { packLevelRank, untrackedEligibility } from './untracked-receipt';

const T0 = new Date('2026-01-01T00:00:00.000Z');
const NOW = new Date('2026-06-01T00:00:00.000Z');

type Spec = { id: string; level: string; parent?: string };
const levels = (specs: Spec[]) =>
  specs.map((spec) => ({
    id: spec.id,
    level: spec.level,
    parentPackLevelId: spec.parent ?? null,
    effectiveFrom: T0,
    effectiveTo: null,
    versionGroupId: `${spec.id}-group`,
  }));

describe('packLevelRank', () => {
  it('ranks UNIT/leaf < STRIP < BOX = PACK < CARTON', () => {
    expect(packLevelRank('UNIT')).toBe(0);
    expect(packLevelRank('TABLET')).toBe(0);
    expect(packLevelRank('STRIP')).toBe(1);
    expect(packLevelRank('BOX')).toBe(2);
    expect(packLevelRank('PACK')).toBe(2);
    expect(packLevelRank('CARTON')).toBe(3);
  });
});

describe('untrackedEligibility', () => {
  it('BOX > STRIP > UNIT: strip and unit are eligible, the box is not', () => {
    const tree = levels([
      { id: 'box', level: 'BOX' },
      { id: 'strip', level: 'STRIP', parent: 'box' },
      { id: 'unit', level: 'UNIT', parent: 'strip' },
    ]);
    expect(untrackedEligibility(tree, 'strip', NOW)).toEqual({ eligible: true });
    expect(untrackedEligibility(tree, 'unit', NOW)).toEqual({ eligible: true });
    expect(untrackedEligibility(tree, 'box', NOW)).toEqual({
      eligible: false,
      reason: 'TOP_LEVEL',
    });
  });

  it('CARTON > BOX > STRIP: only the strip is eligible; box and carton are not', () => {
    const tree = levels([
      { id: 'carton', level: 'CARTON' },
      { id: 'box', level: 'BOX', parent: 'carton' },
      { id: 'strip', level: 'STRIP', parent: 'box' },
    ]);
    expect(untrackedEligibility(tree, 'strip', NOW).eligible).toBe(true);
    expect(untrackedEligibility(tree, 'box', NOW)).toEqual({
      eligible: false,
      reason: 'BOX_OR_ABOVE',
    });
    expect(untrackedEligibility(tree, 'carton', NOW).eligible).toBe(false);
  });

  it('PACK ranks with BOX: a PACK with a parent is still not eligible', () => {
    const tree = levels([
      { id: 'carton', level: 'CARTON' },
      { id: 'pack', level: 'PACK', parent: 'carton' },
      { id: 'unit', level: 'UNIT', parent: 'pack' },
    ]);
    expect(untrackedEligibility(tree, 'pack', NOW)).toEqual({
      eligible: false,
      reason: 'BOX_OR_ABOVE',
    });
    expect(untrackedEligibility(tree, 'unit', NOW).eligible).toBe(true);
  });

  it('a top-level strip, bottle, vial, tube or unit has no parent and stays tracked', () => {
    for (const level of ['STRIP', 'BOTTLE', 'VIAL', 'TUBE', 'UNIT']) {
      const tree = levels([{ id: 'only', level }]);
      expect(untrackedEligibility(tree, 'only', NOW)).toEqual({
        eligible: false,
        reason: 'TOP_LEVEL',
      });
    }
  });

  it('a leaf unit under a top-level bottle is below box level and eligible', () => {
    const tree = levels([
      { id: 'bottle', level: 'BOTTLE' },
      { id: 'ml', level: 'UNIT', parent: 'bottle' },
    ]);
    expect(untrackedEligibility(tree, 'ml', NOW).eligible).toBe(true);
    expect(untrackedEligibility(tree, 'bottle', NOW).eligible).toBe(false);
  });

  it('an unknown or not-yet-effective level is not eligible', () => {
    const tree = levels([
      { id: 'box', level: 'BOX' },
      { id: 'strip', level: 'STRIP', parent: 'box' },
    ]);
    expect(untrackedEligibility(tree, 'missing', NOW)).toEqual({
      eligible: false,
      reason: 'PACK_LEVEL_NOT_FOUND',
    });
    expect(untrackedEligibility(tree, 'strip', new Date('2025-01-01T00:00:00.000Z')).eligible).toBe(
      false
    );
  });

  it('uses the effective version of a revised parent', () => {
    const tree = [
      {
        id: 'box-v1',
        level: 'BOX',
        parentPackLevelId: null,
        effectiveFrom: T0,
        effectiveTo: new Date('2026-03-01T00:00:00.000Z'),
        versionGroupId: 'box-group',
      },
      {
        id: 'box-v2',
        level: 'BOX',
        parentPackLevelId: null,
        effectiveFrom: new Date('2026-03-01T00:00:00.000Z'),
        effectiveTo: null,
        versionGroupId: 'box-group',
      },
      {
        id: 'strip',
        level: 'STRIP',
        parentPackLevelId: 'box-v1',
        effectiveFrom: T0,
        effectiveTo: null,
        versionGroupId: 'strip-group',
      },
    ];
    expect(untrackedEligibility(tree, 'strip', NOW)).toEqual({ eligible: true });
  });
});
