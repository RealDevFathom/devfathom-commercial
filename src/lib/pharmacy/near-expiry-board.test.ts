import { describe, expect, it } from 'vitest';

import { exactSafeNumber } from './inventory-operations';

describe('exactSafeNumber', () => {
  it('converts values within the safe range exactly', () => {
    expect(exactSafeNumber(BigInt(3_600_000_000), 'x')).toBe(3_600_000_000);
    expect(exactSafeNumber(BigInt(Number.MAX_SAFE_INTEGER), 'x')).toBe(Number.MAX_SAFE_INTEGER);
  });

  it('refuses values beyond Number.MAX_SAFE_INTEGER instead of truncating', () => {
    expect(() => exactSafeNumber(BigInt(Number.MAX_SAFE_INTEGER) + BigInt(1), 'Total')).toThrow(
      /Total .* exceeds the largest exactly representable integer/
    );
    expect(() => exactSafeNumber(BigInt(Number.MIN_SAFE_INTEGER) - BigInt(1), 'Total')).toThrow(
      RangeError
    );
  });
});
