import { describe, expect, it } from 'vitest';
import { formatLedgerMinor } from './ledger-money';

describe('formatLedgerMinor', () => {
  it('groups thousands and keeps two decimals', () => {
    expect(formatLedgerMinor(123_456_750)).toBe('1,234,567.50');
    expect(formatLedgerMinor(-123_456_750)).toBe('-1,234,567.50');
    expect(formatLedgerMinor(5)).toBe('0.05');
  });

  it('stays exact beyond the safe integer range for digit strings and bigints', () => {
    expect(formatLedgerMinor('900719925474099312')).toBe('9,007,199,254,740,993.12');
    expect(formatLedgerMinor(BigInt('-900719925474099312'))).toBe('-9,007,199,254,740,993.12');
  });
});
