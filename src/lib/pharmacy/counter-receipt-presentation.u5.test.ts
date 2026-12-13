import { describe, expect, it } from 'vitest';

import type { CounterReceipt, CounterReceiptLine, CounterReceiptLocale } from './counter-receipt';
import {
  buildCounterReceiptPreview,
  buildCounterZReportPreview,
  counterLinePresentation,
  counterLinePricing,
  counterReceiptFacts,
  exactReceiptPriceBreakdown,
  receiptCashReceivedLabel,
  type CounterZReport,
} from './counter-receipt-presentation';

const maxPaisa = Number.MAX_SAFE_INTEGER;
const longName = 'نمونہ دوا XR-12 (5 mg) '.repeat(20).trimEnd();

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function line(overrides: Partial<CounterReceiptLine> = {}): CounterReceiptLine {
  return {
    saleLineId: 'u5-line',
    identityStatus: 'ISSUED',
    medicineName: 'Synthetic item',
    strength: null,
    presentation: '',
    batchNumber: 'U5-B',
    expiresAt: null,
    saleUnit: 'UNIT',
    quantity: 1,
    canonicalUnits: 1,
    unitPriceMinor: 0,
    discountMinor: 0,
    lineTotalMinor: 0,
    ...overrides,
  };
}

function receipt(overrides: Partial<CounterReceipt> = {}): CounterReceipt {
  return {
    saleId: 'u5-sale',
    receiptNumber: 5,
    branchName: 'Synthetic branch',
    businessDate: '2026-06-02',
    completedAt: '2026-06-02T05:00:00Z',
    currency: 'PKR',
    lines: [line()],
    tenders: [],
    totals: {
      grossMinor: 0,
      discountMinor: 0,
      netMinor: 0,
      tenderedMinor: 0,
      changeMinor: 0,
    },
    ...overrides,
  };
}

describe('receiptCashReceivedLabel', () => {
  it.each([
    ['en', /^Cash received$/, 'Tendered'],
    ['ur', /^نقد \S/, 'ادا شدہ'],
  ] as const)(
    'distinguishes cash handed over from the total tendered in %s',
    (locale, cashLabel, tendered) => {
      const label = receiptCashReceivedLabel(locale);
      expect(label).toMatch(cashLabel);
      expect(label).not.toBe(tendered);
    }
  );
});

describe('exactReceiptPriceBreakdown', () => {
  it.each([
    [2, maxPaisa - 1, undefined, undefined, '2 × 45,035,996,273,704.95'],
    [2, maxPaisa, 'x', 'en', '2 - 90,071,992,547,409.91'],
    [2, -maxPaisa, undefined, 'ur', '2 · -۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۱'],
  ] as const)(
    'retains exact paisa for %s units and gross %s',
    (quantity, gross, sign, locale, expected) => {
      expect(exactReceiptPriceBreakdown(quantity, gross, sign, locale)).toBe(expected);
    }
  );
});

describe('counterLinePricing', () => {
  const lot = {
    allocationId: 'u5-lot-allocation',
    inventoryLotId: 'u5-lot',
    batchNumber: null,
    expiresAt: null,
    canonicalUnits: 1,
  };

  it.each([
    {
      name: 'a priced zero-paisa lot',
      overrides: { allocations: [{ ...lot, grossMinor: 0 }] },
      locale: 'ur',
      expected: 'یونٹ: 1 x ۰٫۰۰',
    },
    {
      name: 'a discount equal to the charged line total',
      overrides: {
        quantity: 2,
        canonicalUnits: 2,
        unitPriceMinor: 101,
        lineTotalMinor: 101,
        discountMinor: 101,
        allocations: [{ ...lot, canonicalUnits: 2, grossMinor: undefined }],
      },
      locale: 'en',
      expected: 'unit: 2 x 1.01',
    },
    {
      name: 'a fully discounted line',
      overrides: { unitPriceMinor: 107, discountMinor: 107, allocations: [] },
      locale: 'en',
      expected: 'unit: 1 x 1.07',
    },
    {
      name: 'a gross of MAX_SAFE_INTEGER with an inexact representative unit price',
      overrides: {
        quantity: 2,
        canonicalUnits: 2,
        unitPriceMinor: 4_503_599_627_370_495,
        lineTotalMinor: maxPaisa - 1,
        discountMinor: 1,
      },
      locale: 'en',
      expected: 'Qty: 2 unit - Gross: 90,071,992,547,409.91',
    },
  ] satisfies {
    name: string;
    overrides: Partial<CounterReceiptLine>;
    locale: CounterReceiptLocale;
    expected: string;
  }[])('reconstructs the price for $name', ({ overrides, locale, expected }) => {
    expect(counterLinePricing(deepFreeze(line(overrides)), locale, 'x')).toBe(expected);
  });

  // An unsafe derived gross is rendered as 0.00 instead of being rejected.
  it.fails('refuses a gross that overflows even though both components are safe', () => {
    const input = deepFreeze(
      line({
        unitPriceMinor: maxPaisa,
        lineTotalMinor: maxPaisa,
        discountMinor: 1,
      })
    );
    expect(() => counterLinePricing(input, 'en')).toThrow('Receipt line pricing is invalid.');
  });
});

describe('counterLinePresentation', () => {
  it.each([
    {
      name: 'long mixed-direction name with an unrecorded lot, in raw mode',
      input: line({
        medicineName: longName,
        strength: '5 mg',
        presentation: 'گولی',
        allocations: [
          {
            allocationId: 'u5-identity-allocation',
            inventoryLotId: 'u5-identity-lot',
            batchNumber: null,
            expiresAt: null,
            canonicalUnits: 1,
          },
        ],
      }),
      raw: true,
      expected: {
        identity: `${longName} - 5 mg - گولی`,
        allocations: ['بیچ درج نہیں | میعاد درج نہیں | گولیاں/یونٹس: 1'],
      },
    },
    {
      name: 'Urdu name with null strength and absent allocations',
      input: line({
        medicineName: 'نمونہ دوا',
        presentation: 'گولی',
        allocations: undefined,
      }),
      raw: false,
      expected: { identity: 'نمونہ دوا · گولی', allocations: [] },
    },
    {
      name: 'empty optional descriptors and an empty allocation list',
      input: line({ medicineName: 'نمونہ دوا', strength: '', allocations: [] }),
      raw: true,
      expected: { identity: 'نمونہ دوا', allocations: [] },
    },
  ])('keeps the issued identity for $name', ({ input, raw, expected }) => {
    expect(counterLinePresentation(deepFreeze(input), 'ur', raw)).toStrictEqual(expected);
  });
});

describe('counterReceiptFacts', () => {
  it.each([
    ['en', 'Payment details unavailable', 'Total: 0.00'],
    ['ur', 'ادائیگی کی تفصیل دستیاب نہیں', 'قابلِ ادائیگی: ۰٫۰۰'],
  ] as const)(
    'returns empty facts without inventing items, tax identity or payment in %s',
    (locale, payment, total) => {
      const input = deepFreeze(
        receipt({
          lines: [],
          receiptNumber: null,
          completedAt: null,
          counterLabel: undefined,
          cashierName: null,
          cashMemoIdentity: null,
          taxIdentity: undefined,
        })
      );

      const facts = counterReceiptFacts(input, locale);
      expect(facts.lines).toEqual([]);
      expect(facts.taxLines).toEqual([]);
      expect(facts.taxBreakdown).toBe('UNAVAILABLE');
      expect(facts.payments).toEqual([payment]);
      expect(facts.totals).toContain(total);
      expect(facts.totals).toHaveLength(6);
    }
  );

  it.each([
    ['zero received', 0, 'Cash received: 0.00'],
    ['unrecorded as null', null, undefined],
    ['legacy undefined', undefined, undefined],
  ] as const)('distinguishes cash %s', (_name, cashReceivedMinor, expected) => {
    const input = deepFreeze(
      receipt({
        tenders: [
          {
            tenderId: 'u5-tender',
            type: 'CASH',
            amountMinor: 0,
            cashReceivedMinor,
            changeGivenMinor: null,
          },
        ],
      })
    );
    const { payments, totals } = counterReceiptFacts(input, 'en');
    expect(payments).toEqual(['Cash: 0.00']);
    expect(totals.find((row) => row.startsWith('Cash received:'))).toBe(expected);
  });
});

describe('buildCounterReceiptPreview', () => {
  it.each([
    [58, 'en', 'Amount: 90,071,992,547,409.90', 'Discount: 0.01', 'Card: 90,071,992,547,409.90'],
    [80, 'ur', 'رقم: ۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۰', 'رعایت: ۰٫۰۱', 'کارڈ: ۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۰'],
  ] as const)(
    'keeps the full mixed-direction name and exact large amounts at %s mm',
    (width, locale, amount, discount, payment) => {
      const net = maxPaisa - 1;
      const input = deepFreeze(
        receipt({
          lines: [
            line({
              medicineName: longName,
              unitPriceMinor: maxPaisa,
              discountMinor: 1,
              lineTotalMinor: net,
            }),
          ],
          tenders: [
            {
              tenderId: 'u5-card',
              type: 'CARD',
              amountMinor: net,
              changeGivenMinor: null,
            },
          ],
          totals: {
            grossMinor: maxPaisa,
            discountMinor: 1,
            netMinor: net,
            tenderedMinor: net,
            changeMinor: 0,
          },
        })
      );
      const rows = buildCounterReceiptPreview(input, locale, width, undefined).split('\n');
      expect(rows).toContain(longName);
      expect(rows).toContain(amount);
      expect(rows).toContain(discount);
      expect(rows).toContain(payment);
    }
  );

  it.each([
    [58, 32],
    [80, 48],
  ] as const)('wraps a long ASCII name losslessly at %s mm', (width, columns) => {
    const name = 'SYNTHETIC'.repeat(16);
    const input = deepFreeze(receipt({ lines: [line({ medicineName: name })] }));
    const rows = buildCounterReceiptPreview(input, 'en', width).split('\n');
    const nameRows = rows.slice(
      rows.indexOf('-'.repeat(columns)) + 1,
      rows.indexOf('unit: 1 × 0.00')
    );
    expect(nameRows.join('')).toBe(name);
    expect(nameRows.every((row) => row.length <= columns)).toBe(true);
  });
});

describe('buildCounterZReportPreview', () => {
  const report: CounterZReport = {
    id: 'u5-close',
    branchName: longName,
    businessDate: '2026-06-02',
    currency: 'PKR',
    sequence: 5,
    grossSalesMinor: maxPaisa,
    refundTotalMinor: maxPaisa - 1,
    netSalesMinor: 1,
    cashExpectedMinor: maxPaisa - 1,
    cashCountedMinor: 0,
    cashVarianceMinor: -(maxPaisa - 1),
    reason: null,
    isFinal: true,
  };

  it.each([
    {
      name: 'explicit null tender totals',
      tenderTotals: null,
      reason: null,
      note: 'فرق کی وجہ: —',
      tender: undefined,
    },
    {
      name: 'a recorded zero tender and mixed-direction note',
      tenderTotals: [
        {
          type: 'CARD_TERMINAL',
          amountMinor: 0,
          refundMinor: 0,
          netMinor: 0,
          confirmers: [],
        },
      ],
      reason: 'نمونہ فرق U5-7',
      note: 'فرق کی وجہ: نمونہ فرق U5-7',
      tender: 'Card terminal: ۰٫۰۰ · واپسی: ۰٫۰۰ · خالص: ۰٫۰۰',
    },
  ])('preserves signed paisa and Unicode with $name', ({ tenderTotals, reason, note, tender }) => {
    const input = deepFreeze({ ...report, tenderTotals, reason });
    const rows = buildCounterZReportPreview(input, 'ur').split('\n');
    expect(rows[1]).toBe(longName);
    expect(rows).toContain('فروخت: ۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۱');
    expect(rows).toContain('واپسی: ۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۰');
    expect(rows).toContain('خالص فروخت: ۰٫۰۱');
    expect(rows).toContain('فرق: -۹۰٬۰۷۱٬۹۹۲٬۵۴۷٬۴۰۹٫۹۰');
    expect(rows.find((row) => row.startsWith('Card terminal:'))).toBe(tender);
    expect(rows).toContain(note);
  });
});
