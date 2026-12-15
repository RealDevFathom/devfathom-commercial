import { describe, expect, it } from 'vitest';

import type { CounterReceipt, CounterReceiptLine } from './counter-receipt';
import {
  buildCounterReceiptPreview,
  buildCounterZReportPreview,
  counterLinePresentation,
  counterLinePricing,
  exactReceiptPriceBreakdown,
  receiptCashReceivedLabel,
  type CounterZReport,
} from './counter-receipt-presentation';

const line: CounterReceiptLine = {
  saleLineId: 'test-line',
  identityStatus: 'ISSUED',
  medicineName: 'Synthetic Item',
  strength: null,
  presentation: 'Tablet',
  batchNumber: 'TEST-B',
  expiresAt: null,
  saleUnit: 'STRIP',
  quantity: 2,
  canonicalUnits: 20,
  unitPriceMinor: 100,
  discountMinor: 1,
  lineTotalMinor: 199,
};
const lot = {
  allocationId: 'test-allocation',
  inventoryLotId: 'test-lot',
  batchNumber: 'TEST-B',
  expiresAt: '2027-02-01T00:00:00Z',
  canonicalUnits: 10,
  grossMinor: 100,
};
const receipt: CounterReceipt = {
  saleId: 'test-sale',
  receiptNumber: 12,
  branchName: 'Test Branch',
  businessDate: '2026-06-02',
  completedAt: '2026-06-01T19:01:59Z',
  currency: 'PKR',
  lines: [line],
  tenders: [
    {
      tenderId: 'test-cash',
      type: 'CASH',
      amountMinor: 199,
      cashReceivedMinor: 200,
      changeGivenMinor: 1,
    },
  ],
  totals: { grossMinor: 200, discountMinor: 1, netMinor: 199, tenderedMinor: 200, changeMinor: 1 },
};
const report: CounterZReport = {
  id: 'test-close',
  branchName: 'Test Branch',
  businessDate: '2026-06-02',
  currency: 'PKR',
  sequence: 3,
  grossSalesMinor: 100,
  refundTotalMinor: 125,
  netSalesMinor: -25,
  cashExpectedMinor: 30,
  cashCountedMinor: 0,
  cashVarianceMinor: -30,
  reason: null,
  isFinal: true,
};

describe('receipt pricing and identity', () => {
  it.each([
    [0, 100],
    [-1, 100],
    [1.5, 100],
    [Number.MAX_SAFE_INTEGER + 1, 0],
    [1, NaN],
    [1, Infinity],
    [1, 0.5],
    [1, Number.MAX_SAFE_INTEGER + 1],
  ])('refuses invalid quantity %s or gross %s', (quantity, gross) => {
    expect(() => exactReceiptPriceBreakdown(quantity, gross)).toThrow(
      'Receipt line pricing is invalid.'
    );
  });

  it('keeps zero, signed gross, and maximum safe minor units exact', () => {
    expect(exactReceiptPriceBreakdown(Number.MAX_SAFE_INTEGER, 0)).toBe('9007199254740991 × 0.00');
    expect(exactReceiptPriceBreakdown(1, Number.MAX_SAFE_INTEGER)).toBe(
      '1 × 90,071,992,547,409.91'
    );
    expect(exactReceiptPriceBreakdown(2, -2)).toBe('2 × -0.01');
    expect(exactReceiptPriceBreakdown(2, -3, 'x')).toBe('2 - -0.03');
    expect(exactReceiptPriceBreakdown(2, 3, '×', 'ur')).toBe('2 · ۰٫۰۳');
  });

  it('uses reconciled per-lot charges, including lots smaller than one sale unit', () => {
    const second = { ...lot, allocationId: 'test-allocation-2' };
    expect(counterLinePricing({ ...line, allocations: [lot, second] }, 'en')).toBe(
      'strip: 1 × 1.00 + 1 × 1.00'
    );
    expect(
      counterLinePricing(
        {
          ...line,
          allocations: [
            { ...lot, canonicalUnits: 5, grossMinor: 49 },
            { ...second, canonicalUnits: 15, grossMinor: 151 },
          ],
        },
        'en',
        'x'
      )
    ).toBe('Tablets/units: 5 - Gross: 0.49 + Tablets/units: 15 - Gross: 1.51');
  });

  it('falls back to a true equation or the stored gross when lot pricing is missing or inconsistent', () => {
    expect(counterLinePricing({ ...line, allocations: [{ ...lot, grossMinor: null }] }, 'en')).toBe(
      'strip: 2 × 1.00'
    );
    expect(counterLinePricing({ ...line, unitPriceMinor: 99, allocations: [lot] }, 'en')).toBe(
      'Qty: 2 strip · Gross: 2.00'
    );
    expect(counterLinePricing({ ...line, allocations: [] }, 'en')).toBe('strip: 2 × 1.00');
  });

  it('distinguishes issued facts, unrecorded fields and unverified legacy details', () => {
    expect(counterLinePresentation({ ...line, allocations: [lot] }, 'en')).toEqual({
      identity: 'Synthetic Item · Tablet',
      allocations: ['Batch: TEST-B · Expiry: 2027-02-01 · Tablets/units: 10'],
    });
    expect(
      counterLinePresentation(
        { ...line, allocations: [{ ...lot, batchNumber: null, expiresAt: null }] },
        'en'
      ).allocations
    ).toEqual(['Batch not recorded · Expiry not recorded · Tablets/units: 10']);
    expect(
      counterLinePresentation({ ...line, identityStatus: undefined, allocations: [lot] }, 'en')
    ).toEqual({
      identity: 'Original item details unavailable',
      allocations: ['Batch: Unavailable · Expiry: Unavailable · Tablets/units: 10'],
    });
    expect(counterLinePresentation({ ...line, identityStatus: 'UNAVAILABLE' }, 'ur')).toEqual({
      identity: 'اصل آئٹم کی تفصیل دستیاب نہیں',
      allocations: [],
    });
  });
});

describe('browser receipt preview', () => {
  it('renders settled facts in Karachi wall time and distinguishes a reprint', () => {
    const preview = buildCounterReceiptPreview(receipt, 'en', 58);
    expect(preview.split('\n')).toEqual(
      expect.arrayContaining([
        'Test Branch',
        'Receipt: 12',
        'Date: 2026-06-02 00:01 PKT',
        '-'.repeat(32),
        'Cash received: 2.00',
        'Change: 0.01',
      ])
    );
    expect(preview).not.toContain('Reprint');
    expect(buildCounterReceiptPreview(receipt, 'en', 80, true).split('\n')).toEqual(
      expect.arrayContaining(['-'.repeat(48), 'Reprint — not a new sale'])
    );
  });

  it('uses unissued and absent-payment labels without inventing cash, dates or identifiers', () => {
    const preview = buildCounterReceiptPreview(
      { ...receipt, receiptNumber: null, completedAt: null, tenders: [] },
      'en',
      80
    );
    expect(preview).toContain('Receipt: Receipt unissued');
    expect(preview).toContain('Date: —');
    expect(preview).toContain('Payment details unavailable');
    expect(preview).not.toContain('Cash received');
    expect(receiptCashReceivedLabel('ur')).toBe('نقد ادا شدہ');
  });

  it('refuses unsafe totals, line amounts and tenders', () => {
    for (const malformed of [
      { ...receipt, totals: { ...receipt.totals, netMinor: NaN } },
      { ...receipt, lines: [{ ...line, unitPriceMinor: 0.5 }] },
      { ...receipt, lines: [{ ...line, lineTotalMinor: Infinity }] },
      {
        ...receipt,
        tenders: [{ ...receipt.tenders[0]!, amountMinor: Number.MAX_SAFE_INTEGER + 1 }],
      },
    ])
      expect(() => buildCounterReceiptPreview(malformed, 'en', 80)).toThrow(
        'Receipt amounts are invalid.'
      );
  });

  it('accepts 200 lines but rejects 201, empty receipts, and a missing branch name', () => {
    const lines = Array.from({ length: 200 }, () => line);
    expect(
      buildCounterReceiptPreview({ ...receipt, lines }, 'en', 80).match(/Synthetic Item/g)
    ).toHaveLength(200);
    for (const malformed of [
      { ...receipt, lines: [...lines, line] },
      { ...receipt, lines: [] },
      { ...receipt, branchName: '' },
    ]) {
      expect(() => buildCounterReceiptPreview(malformed, 'en', 80)).toThrow();
    }
  });
});

describe('recorded Z-report preview', () => {
  it('preserves the supplied business date, signed amounts and finality', () => {
    const preview = buildCounterZReportPreview(report, 'en');
    expect(preview.split('\n')).toEqual(
      expect.arrayContaining([
        'Business date: 2026-06-02',
        '#3',
        'Net sales: -0.25',
        'Counted cash: 0.00',
        'Variance: -0.30',
        'Variance note: —',
        'Final',
      ])
    );
    expect(
      buildCounterZReportPreview(
        { ...report, isFinal: false, reason: 'Synthetic count note' },
        'en'
      )
    ).toContain(
      'Variance note: Synthetic count note\nProvisional — migration reconciliation pending'
    );
  });

  it('prints plain payment names and one row per drawer, never the internal id', () => {
    const preview = buildCounterZReportPreview(
      {
        ...report,
        tenderTotals: [
          { type: 'CREDIT', amountMinor: 100, refundMinor: 0, netMinor: 100 },
          { type: 'BANK_TRANSFER', amountMinor: 200, refundMinor: 0, netMinor: 200 },
        ],
        drawers: [
          { cashier: 'Ayesha', expectedMinor: 125_000, countedMinor: 120_000 },
          { cashier: null, expectedMinor: 5_000, countedMinor: null },
        ],
      },
      'en'
    );
    expect(preview).not.toContain('test-close');
    expect(preview).toContain('Khata: 1.00');
    expect(preview).toContain('Bank transfer: 2.00');
    expect(preview).not.toMatch(/CREDIT|BANK_TRANSFER/);
    expect(preview).toContain(
      'Ayesha · Expected cash: 1,250.00 · Counted cash: 1,200.00 · Variance: -50.00'
    );
    expect(preview).toContain(
      'Unknown cashier · Expected cash: 50.00 · Counted cash: — · Variance: —'
    );
  });

  it('localizes tender totals and manual confirmer counts without rounding', () => {
    const preview = buildCounterZReportPreview(
      {
        ...report,
        tenderTotals: [
          {
            type: 'CARD_TERMINAL',
            amountMinor: 100,
            refundMinor: 125,
            netMinor: -25,
            confirmers: [
              { name: 'Test Operator', count: 12, amountMinor: Number.MAX_SAFE_INTEGER },
            ],
          },
        ],
      },
      'ur'
    );
    expect(preview).toContain('Card terminal: ۱٫۰۰ · واپسی: ۱٫۲۵ · خالص: -۰٫۲۵');
    expect(preview).toContain('تصدیق کنندہ Test Operator · ۱۲ · ۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۱');
    expect(buildCounterZReportPreview({ ...report, tenderTotals: [] }, 'en')).toBe(
      buildCounterZReportPreview(report, 'en')
    );
  });

  it('refuses unrecorded reports, unsafe amounts, and malformed tender totals', () => {
    for (const malformed of [
      { ...report, id: '' },
      { ...report, cashVarianceMinor: 0.5 },
      { ...report, cashCountedMinor: Infinity },
    ]) {
      expect(() => buildCounterZReportPreview(malformed, 'en')).toThrow(
        'Load a recorded day close before printing.'
      );
    }
    expect(() =>
      buildCounterZReportPreview(
        {
          ...report,
          tenderTotals: [{ type: 'CASH', amountMinor: -1, refundMinor: 0, netMinor: -1 }],
        },
        'en'
      )
    ).toThrow();
  });
});
