import { describe, expect, it } from 'vitest';

import { countableDosageForm } from './countable-dosage-form';
import { counterUnitNoun } from './counter-pricing';

describe('countableDosageForm', () => {
  it.each([
    ['TAB.', 'tablet'],
    ['Tabs', 'tablet'],
    ['Tablet', 'tablet'],
    ['TABLET', 'tablet'],
    ['Tablets', 'tablet'],
    ['film-coated tablet', 'tablet'],
    ['Caplet', 'tablet'],
    ['Caps', 'capsule'],
    ['caps', 'capsule'],
    ['CAP', 'capsule'],
    ['Capsule', 'capsule'],
    ['hard capsule', 'capsule'],
  ] as const)('counts %s as a %s', (form, noun) => {
    expect(countableDosageForm(form)).toBe(noun);
    expect(counterUnitNoun(form)).toBe(noun);
  });

  it.each([
    null,
    undefined,
    '',
    'tabletlike',
    'microcapsule',
    'capillary',
    'Syrup',
    'Ampoule',
    'Sachet',
    'Suppository',
  ])('does not count %s', (form) => {
    expect(countableDosageForm(form)).toBeNull();
    expect(counterUnitNoun(form)).toBe('unit');
  });
});
