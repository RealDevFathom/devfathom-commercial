import { describe, expect, it, vi } from 'vitest';

vi.mock('./prepaid-tiers', () => ({ lockPrepaidCustomer: vi.fn(), readPrepaidAccount: vi.fn() }));
vi.mock('./smart-discount-service', () => ({ readDiscountLimits: vi.fn() }));

import { prepaidLineDiscount } from './prepaid-discount';

type Line = Parameters<typeof prepaidLineDiscount>[0];
const line = (fields: Partial<Line> = {}): Line => ({
  id: 'line-a',
  createdAt: new Date('2026-01-05T12:00:00.000Z'),
  grossMinor: 101,
  discountMinor: 0,
  medicine: { rx: false, restricted: false, controlled: false },
  allocations: [
    {
      id: 'lot-a',
      canonicalUnits: 1,
      grossMinor: 101,
      discountMinor: 0,
      lot: { unitCostMinor: 0 },
    },
  ],
  ...fields,
});

// U17 (recorded as an expected failure in #2446): a negative apportioned bill share was passed
// through to the line and its lots, turning a tier discount into a surcharge.
describe('U17 prepaid tier share', () => {
  it('does not turn a negative apportioned share into a surcharge', () => {
    expect(prepaidLineDiscount(line(), 1000, -1)).toEqual({ amountMinor: 0, allocations: [0] });
  });

  it('spreads a negative share across several lots as zero on every lot', () => {
    const lots = line({
      allocations: [
        { id: 'a', canonicalUnits: 1, grossMinor: 51, discountMinor: 0, lot: { unitCostMinor: 0 } },
        { id: 'b', canonicalUnits: 1, grossMinor: 50, discountMinor: 0, lot: { unitCostMinor: 0 } },
      ],
    });
    expect(prepaidLineDiscount(lots, 9999, -250)).toEqual({ amountMinor: 0, allocations: [0, 0] });
  });

  it('keeps a positive share unchanged', () => {
    expect(prepaidLineDiscount(line(), 1000, 7)).toEqual({ amountMinor: 7, allocations: [7] });
  });
});
