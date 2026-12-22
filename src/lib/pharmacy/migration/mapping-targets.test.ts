import { describe, expect, it } from 'vitest';

import { isMigrationTargetKey, MIGRATION_TARGET_KEYS, naturalKey } from './mapping-targets';

const targets = {
  PRODUCT: 'med.product',
  PACK: 'med.pack',
  BARCODE: 'med.barcode',
  BATCH: 'med.batch',
  LOCATION: 'inv.location',
  PARTY: 'party',
  PARTY_BALANCE: 'party.balance',
  HISTORY_DOCUMENT: 'history.document',
  USER: 'iam.user',
} as const;

describe('migration target keys', () => {
  it('preserves exactly the identifiers written to staged rows', () => {
    expect(MIGRATION_TARGET_KEYS).toEqual(targets);
  });

  it.each(Object.values(targets))('recognizes the persisted identifier %s', (key) => {
    expect(isMigrationTargetKey(key)).toBe(true);
  });

  it.each([
    '',
    'PRODUCT',
    'Med.product',
    'med.product ',
    ' med.product',
    'med.unknown',
    'party:example',
    '__proto__',
  ])('refuses non-contract identifier %j', (key) => {
    expect(isMigrationTargetKey(key)).toBe(false);
  });
});

describe('migration natural keys', () => {
  it('normalizes case and whitespace in each part without changing their order', () => {
    expect(naturalKey(targets.PRODUCT, '  MiXeD\t\n Name  ', '\u00a0 BOX  10 ')).toBe(
      'med.product:mixed name|box 10'
    );
    expect(naturalKey(targets.PRODUCT, 'box 10', 'mixed name')).toBe(
      'med.product:box 10|mixed name'
    );
  });

  it('keeps target namespaces distinct even for identical parts', () => {
    expect(naturalKey(targets.PARTY, '  SAMPLE  ')).toBe('party:sample');
    expect(naturalKey(targets.PARTY_BALANCE, '  SAMPLE  ')).toBe('party.balance:sample');
  });

  it('skips empty and whitespace-only parts, including when no parts remain', () => {
    expect(naturalKey(targets.PRODUCT)).toBe('med.product:');
    expect(naturalKey(targets.PRODUCT, '', ' \t\n ', '\u00a0')).toBe('med.product:');
    expect(naturalKey(targets.PRODUCT, '', 'Sample', ' ', 'Box', '')).toBe(
      'med.product:sample|box'
    );
  });

  it('keeps accents, punctuation, signs and barcode leading zeroes', () => {
    expect(naturalKey(targets.PRODUCT, 'CAFÉ-RX / 0.5', '-10')).toBe(
      'med.product:café-rx / 0.5|-10'
    );
    expect(naturalKey(targets.BARCODE, '00042')).toBe('med.barcode:00042');
    expect(naturalKey(targets.BARCODE, '00042')).not.toBe(naturalKey(targets.BARCODE, '42'));
    expect(naturalKey(targets.PARTY, 'A-B')).not.toBe(naturalKey(targets.PARTY, 'AB'));
  });

  it('keeps a literal pipe in a product name distinct from a name/pack boundary', () => {
    expect(naturalKey(targets.PRODUCT, 'Sample|Box')).not.toBe(
      naturalKey(targets.PRODUCT, 'Sample', 'Box')
    );
  });

  it('keeps pipe and backslash collisions apart in every position', () => {
    const p = targets.PRODUCT;
    expect(naturalKey(p, 'a|b', 'c')).not.toBe(naturalKey(p, 'a', 'b|c'));
    expect(naturalKey(p, 'a\\', 'b')).not.toBe(naturalKey(p, 'a', '\\b'));
    expect(naturalKey(p, 'a\\|b')).not.toBe(naturalKey(p, 'a\\', 'b'));
    expect(naturalKey(p, 'a|b')).not.toBe(naturalKey(p, 'a\\|b'));
  });

  it('yields the previously persisted key for values with no pipe and no backslash', () => {
    expect(naturalKey(targets.PRODUCT, 'Disprin 300mg', '20 Tabs')).toBe(
      'med.product:disprin 300mg|20 tabs'
    );
    expect(naturalKey(targets.PARTY, 'Muller & Phipps')).toBe('party:muller & phipps');
    expect(naturalKey(targets.BARCODE, '00042')).toBe('med.barcode:00042');
  });
});
