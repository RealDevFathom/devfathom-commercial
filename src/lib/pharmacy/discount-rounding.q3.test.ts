import { describe, expect, it } from 'vitest';
import { planBillDiscount, type BillDiscountLine } from './bill-discount';
import { evaluatePharmacyPromotion, type PharmacyPromotionRule } from './promotions';
import { maxDiscountMinorFor } from './smart-discount';

const limits = { minMarginBps: 0, maxDiscountBps: 500 };
const offer: PharmacyPromotionRule = {
  id: 'offer',
  organizationId: 'org',
  branchId: 'branch',
  medicineId: null,
  name: 'Synthetic offer',
  effectiveFrom: new Date(0),
  effectiveTo: new Date(2000),
  benefitBasisPoints: 500,
  benefitMinor: null,
  active: true,
  priority: 0,
  createdByUserId: 'manager',
};

function line(grossMinor: number, id: string): BillDiscountLine {
  return {
    id,
    createdAt: new Date(0),
    grossMinor,
    discountMinor: 0,
    medicine: { rx: false, restricted: false, controlled: false },
    allocations: [
      { id, grossMinor, discountMinor: 0, canonicalUnits: 1, lot: { unitCostMinor: 0 } },
    ],
  };
}

function promote(grossMinor: number, bps: number) {
  return evaluatePharmacyPromotion({
    organizationId: 'org',
    branchId: 'branch',
    medicineId: 'medicine',
    at: new Date(1000),
    regulated: false,
    grossMinor,
    maxDiscountBps: limits.maxDiscountBps,
    costMinor: grossMinor - maxDiscountMinorFor(grossMinor, limits.maxDiscountBps),
    promotions: [{ ...offer, benefitBasisPoints: bps }],
  });
}

describe('Q3 half-up pricing at the owner maximum', () => {
  it.each([
    [1, 63],
    [2, 125],
    [3, 188],
  ])('rounds once for a line of %i strips', (quantity, expected) => {
    const gross = quantity * 1250;
    expect(maxDiscountMinorFor(gross, 500)).toBe(expected);
    expect(promote(gross, 500)?.discountMinor).toBe(expected);
    expect(
      planBillDiscount([line(gross, 'a')], { kind: 'PERCENT', bps: 500 }, limits).totalMinor
    ).toBe(expected);
  });

  it.each([
    [1250, 63],
    [250, 13],
    [248, 12],
  ])('bills two %i-paisa lines at the exact rate', (gross, expected) => {
    const plan = planBillDiscount(
      [line(gross, 'a'), line(gross, 'b')],
      { kind: 'PERCENT', bps: 500 },
      limits
    );
    expect(plan.shares.map((s) => s.discountMinor)).toEqual([expected, expected]);
    expect(plan.totalMinor).toBe(2 * expected);
  });

  it('refuses 5.01% even when both percentages round to the same paisa', () => {
    expect(promote(1250, 501)).toBeNull();
    expect(() =>
      planBillDiscount([line(1250, 'a')], { kind: 'PERCENT', bps: 501 }, limits)
    ).toThrow('DISCOUNT_ABOVE_MAXIMUM');
  });

  it('keeps each share within its independently rounded maximum across prices and rates', () => {
    for (let i = 1; i <= 512; i++) {
      const bps = 1 + ((i * 151) % 10000);
      const rate = i % 2 ? bps : Math.ceil(bps / 2);
      const prices = [10000 + i * 13, 10000 + i * 37];
      const lines = prices.map((gross, index) => line(gross, String(index)));
      const plan = planBillDiscount(
        lines,
        { kind: 'PERCENT', bps: rate },
        { minMarginBps: 0, maxDiscountBps: bps }
      );
      for (const share of plan.shares) {
        const gross = prices[Number(share.saleLineId)]!;
        expect(share.discountMinor).toBe(Math.round((gross * rate) / 10000));
        expect(share.discountMinor).toBeLessThanOrEqual(Math.round((gross * bps) / 10000));
      }
      expect(plan.totalMinor).toBe(prices.reduce((s, g) => s + Math.round((g * rate) / 10000), 0));
    }
  });
});
