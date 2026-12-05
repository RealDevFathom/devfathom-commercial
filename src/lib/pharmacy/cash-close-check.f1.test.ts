import { expect, it } from 'vitest';

import { checkPharmacyCashClose, formatCloseMoney } from './cash-close-check';

const max = Number.MAX_SAFE_INTEGER;

it.each([
  [max, 'EUR 90071992547409.91'],
  [max - 1, 'EUR 90071992547409.90'],
  [1 - max, '-EUR 90071992547409.90'],
] as const)('formats %s minor units exactly', (minor, expected) => {
  expect(formatCloseMoney(minor, 'EUR')).toBe(expected);
});

it.each([max + 1, -max - 1, 1.5, NaN, Infinity])('rejects invalid amount %s', (minor) => {
  expect(() => formatCloseMoney(minor)).toThrow(
    new RangeError('Shift handover amounts must be safe integers in minor units.')
  );
});

it('preserves exact refund cents in the cash-close narrative and finding', () => {
  const check = checkPharmacyCashClose({
    businessDate: '2026-01-01',
    close: null,
    completedSales: 0,
    grossSalesMinor: 0,
    drawers: [],
    voids: [],
    refunds: [{ id: 'f1', saleId: 's1', actorId: 'a1', amountMinor: max - 1, matchedReturn: true }],
  });

  expect(check.narrative).toContain('1 refunds (PKR 90071992547409.90)');
  expect(check.findings[0].explanation).toContain('totalling PKR 90071992547409.90');
});
