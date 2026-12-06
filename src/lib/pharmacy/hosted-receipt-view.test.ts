import { describe, expect, it } from 'vitest';

import type { CounterReceipt, CounterReceiptLine } from './counter-receipt';
import { hostedReceiptView } from './hosted-receipt-view';

const issuedAt = '2026-01-01T00:00:00.987+05:00';
const line: CounterReceiptLine = {
  saleLineId: 'line-a',
  medicineName: 'Synthetic medicine A',
  strength: '25 mg',
  presentation: 'Synthetic presentation',
  manufacturer: 'Synthetic manufacturer',
  batchNumber: 'synthetic-batch',
  expiresAt: '2027-01-01',
  saleUnit: 'STRIP',
  quantity: 2,
  canonicalUnits: 20,
  unitPriceMinor: 1002,
  discountMinor: 3,
  lineTotalMinor: 2001,
  allocations: [
    {
      allocationId: 'alloc-a',
      inventoryLotId: 'lot-a',
      batchNumber: 'synthetic-allocation-batch',
      expiresAt: null,
      canonicalUnits: 20,
    },
  ],
};

function receipt(patch: Partial<CounterReceipt> = {}): CounterReceipt {
  return {
    saleId: 'synthetic-sale',
    receiptNumber: 42,
    branchName: 'Synthetic Branch',
    businessDate: '2025-12-31',
    completedAt: issuedAt,
    cashierName: 'Synthetic Cashier',
    buyerName: 'Synthetic Buyer',
    currency: 'PKR',
    lines: [
      line,
      {
        ...line,
        saleLineId: 'line-b',
        medicineName: 'Synthetic medicine B',
        strength: null,
        saleUnit: 'PACK',
        quantity: 1,
        lineTotalMinor: 100,
      },
    ],
    tenders: [
      {
        tenderId: 'payment-a',
        type: 'CASH',
        amountMinor: 2001,
        cashReceivedMinor: 2100,
        changeGivenMinor: 99,
      },
      { tenderId: 'payment-b', type: 'LEGACY', amountMinor: 100, changeGivenMinor: null },
    ],
    totals: {
      grossMinor: 2104,
      discountMinor: 3,
      netMinor: 2101,
      tenderedMinor: 2200,
      changeMinor: 99,
    },
    ...patch,
  };
}

describe('hostedReceiptView', () => {
  it('projects every line and tender in order, excluding paper-only fields', () => {
    expect(hostedReceiptView(receipt())).toStrictEqual({
      branchName: 'Synthetic Branch',
      receiptNumber: 42,
      counterLabel: null,
      offlineReference: null,
      completedAt: issuedAt,
      currency: 'PKR',
      lines: [
        {
          id: 'line-a',
          name: 'Synthetic medicine A',
          strength: '25 mg',
          quantity: 2,
          saleUnit: 'strip',
          lineTotalMinor: 2001,
        },
        {
          id: 'line-b',
          name: 'Synthetic medicine B',
          strength: null,
          quantity: 1,
          saleUnit: 'pack',
          lineTotalMinor: 100,
        },
      ],
      tenders: [
        { id: 'payment-a', label: 'Cash', amountMinor: 2001 },
        { id: 'payment-b', label: 'Other', amountMinor: 100 },
      ],
      totals: { grossMinor: 2104, discountMinor: 3, netMinor: 2101 },
    });
  });

  it.each([{ receiptNumber: null }, { completedAt: null }, { completedAt: '' }])(
    'refuses an unissued receipt (%j)',
    (patch) => {
      expect(hostedReceiptView(receipt(patch))).toBeNull();
    }
  );

  it('presents the issuing counter, offline number and aggregated discounts to the paisa', () => {
    expect(
      hostedReceiptView(
        receipt({
          counterLabel: 'Counter A',
          offlineReference: 12,
          lines: [
            { ...line, billDiscountMinor: 1, tierName: 'Synthetic tier', tierDiscountMinor: 1 },
            { ...line, billDiscountMinor: 99, tierName: 'Synthetic tier', tierDiscountMinor: 2 },
            { ...line, tierName: 'Zero discount', tierDiscountMinor: 0 },
          ],
        })
      )
    ).toMatchObject({
      counterLabel: 'Counter A',
      offlineReference: 'Printed offline as receipt 12',
      tierDiscountLines: [
        'Whole-bill discount: -1.00',
        'Prepaid tier discount · Synthetic tier: -0.03',
      ],
      totals: { grossMinor: 2104, discountMinor: 3, netMinor: 2101 },
    });
  });

  it('preserves zero values and empty collections without inventing an offline reference', () => {
    expect(
      hostedReceiptView(
        receipt({
          receiptNumber: 0,
          offlineReference: 0,
          lines: [],
          tenders: [],
          totals: {
            grossMinor: 0,
            discountMinor: 0,
            netMinor: 0,
            tenderedMinor: 0,
            changeMinor: 0,
          },
        })
      )
    ).toStrictEqual({
      branchName: 'Synthetic Branch',
      receiptNumber: 0,
      counterLabel: null,
      offlineReference: null,
      completedAt: issuedAt,
      currency: 'PKR',
      lines: [],
      tenders: [],
      totals: { grossMinor: 0, discountMinor: 0, netMinor: 0 },
    });
  });

  it('leaves signed and maximum safe minor-unit values unchanged', () => {
    const max = Number.MAX_SAFE_INTEGER;
    const view = hostedReceiptView(
      receipt({
        receiptNumber: max,
        lines: [{ ...line, quantity: -1, saleUnit: 'UNIT', lineTotalMinor: -1 }],
        tenders: [{ tenderId: 'refund', type: 'CARD', amountMinor: -1, changeGivenMinor: null }],
        totals: {
          grossMinor: max,
          discountMinor: 0,
          netMinor: max,
          tenderedMinor: max,
          changeMinor: 0,
        },
      })
    );
    expect(view?.receiptNumber).toBe(max);
    expect(view?.lines).toEqual([
      {
        id: 'line-a',
        name: 'Synthetic medicine A',
        strength: '25 mg',
        quantity: -1,
        saleUnit: 'unit',
        lineTotalMinor: -1,
      },
    ]);
    expect(view?.tenders).toEqual([{ id: 'refund', label: 'Card', amountMinor: -1 }]);
    expect(view?.totals).toEqual({ grossMinor: max, discountMinor: 0, netMinor: max });
  });
});
