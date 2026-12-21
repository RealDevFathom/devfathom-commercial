import { describe, expect, it } from 'vitest';

import { officialPriceText } from './official-price';

describe('officialPriceText', () => {
  const effectiveDate = new Date('2028-02-29T00:00:00.000Z');

  it.each([
    ['a grouped PKR amount', 123456, 'Rs 1,234.56'],
    ['zero', 0, 'Rs 0.00'],
    ['one minor unit', 1, 'Rs 0.01'],
    ['a whole rupee', 100, 'Rs 1.00'],
    ['a negative minor unit', -1, '-Rs 0.01'],
    ['the maximum stored Int', 2_147_483_647, 'Rs 21,474,836.47'],
    ['a fractional minor unit below the midpoint', 99.4, 'Rs 0.99'],
    ['a fractional minor unit at the midpoint', 100.5, 'Rs 1.01'],
  ])('formats %s as the official figure alone', (_label, notifiedPriceMinor, amount) => {
    expect(officialPriceText({ effectiveDate, notifiedPriceMinor }).replace(/\u00a0/g, ' ')).toBe(
      `Official price changed as of 2028-02-29: ${amount}`
    );
  });

  it('uses the UTC date even when the input offset falls on the next day', () => {
    expect(
      officialPriceText({
        effectiveDate: new Date('2028-03-01T02:00:00+05:00'),
        notifiedPriceMinor: 250,
      }).replace(/\u00a0/g, ' ')
    ).toBe('Official price changed as of 2028-02-29: Rs 2.50');
  });

  it('refuses an invalid effective date instead of displaying a misleading date', () => {
    expect(() =>
      officialPriceText({ effectiveDate: new Date(''), notifiedPriceMinor: 250 })
    ).toThrow(RangeError);
  });
});
