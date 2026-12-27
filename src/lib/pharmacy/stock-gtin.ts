import { gtinCheckDigit } from './gs1-datamatrix';

const GTIN_LENGTHS = [8, 12, 13, 14];

export function isValidStockGtin(value: string): boolean {
  return (
    GTIN_LENGTHS.includes(value.length) &&
    /^\d+$/.test(value) &&
    !/^0+$/.test(value) &&
    gtinCheckDigit(value.slice(0, -1)) === Number(value.at(-1))
  );
}

/** Only zero padding is interchangeable. Never drop a nonzero GTIN-14 pack indicator. */
export function stockGtinCodes(value: string): string[] {
  if (!isValidStockGtin(value)) return [];
  const digits = value.replace(/^0+/, '');
  return GTIN_LENGTHS.filter((length) => length >= digits.length).map((length) =>
    digits.padStart(length, '0')
  );
}
