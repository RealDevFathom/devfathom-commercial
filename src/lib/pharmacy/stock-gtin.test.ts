import { describe, expect, it } from 'vitest';

import { isValidStockGtin, stockGtinCodes } from './stock-gtin';

describe('stock GTINs', () => {
  it.each([
    ['96385074', ['96385074', '000096385074', '0000096385074', '00000096385074']],
    ['036000291452', ['036000291452', '0036000291452', '00036000291452']],
    ['4006381333931', ['4006381333931', '04006381333931']],
    ['10012345000017', ['10012345000017']],
  ] as const)('matches only zero-padded equivalents of %s', (value, codes) => {
    expect(stockGtinCodes(value)).toEqual(codes);
    for (const code of codes) {
      expect(isValidStockGtin(code)).toBe(true);
      expect(stockGtinCodes(code)).toEqual(codes);
    }
  });

  it.each([
    '',
    '00000000',
    '00000000000000',
    '96385075',
    '096385074',
    '000000096385074',
    '03600029145A',
    '4006381333931 ',
  ])('rejects "%s" for barcode lookup', (value) => {
    expect(isValidStockGtin(value)).toBe(false);
    expect(stockGtinCodes(value)).toEqual([]);
  });
});
