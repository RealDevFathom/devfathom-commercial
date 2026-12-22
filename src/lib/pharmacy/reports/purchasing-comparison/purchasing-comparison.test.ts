import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { ChartRow, REPORT_CHARTS } from '../../visual-chart';
import { readVisualChart } from '../../visual-report-query';
import { comparePurchasingPeriod, type PurchasingSnapshot } from './purchasing-comparison';

const period = { from: '2026-11-29', to: '2026-11-30' };
const at = new Date('2026-11-30T23:30:00Z'); // Dec 1, 04:30 in Karachi. Still Nov 30.
const snapshot: PurchasingSnapshot = {
  organizationId: 'shop',
  branch: { id: 'east', businessDayEndsAtHistory: [{ from: period.to, hour: 5 }] },
  timeZone: 'Asia/Karachi',
  currency: 'PKR',
  period,
  at,
};

function row(key: string, amount: number, base = 0): ChartRow {
  return { key, label: 'Private supplier label', amount, value: amount, base, excluded: 0 };
}

function chart<K extends (typeof REPORT_CHARTS.Purchasing)[number]>(
  chart: K,
  rows: ChartRow[],
  postedCurrencies: string[] = []
) {
  const result: Awaited<ReturnType<typeof readVisualChart>> = {
    period,
    periodAnchor: at.toISOString(),
    comparisonDates: undefined,
    coverage: null,
    excludedLines: 0,
    postedCurrencies,
    more: false,
    rankingTruncated: false,
    rows,
  };
  return { snapshot, chart, result };
}

function reports() {
  return {
    purchaseDay: chart(
      'purchaseDay',
      [row(period.from, 625, 300), row(period.to, -75, 700)],
      ['PKR']
    ),
    purchaseSupplier: chart('purchaseSupplier', [row('a', 500), row('b', 50)], ['PKR']),
    supplierReturn: chart('supplierReturn', [row('a', 50), row('c', 25)]),
  };
}

describe('one authorized purchasing period', () => {
  it('uses the three production groupings across a branch cutoff change without another query', async () => {
    const grouped = (
      key: string,
      amount: number,
      base = 0,
      currencies: string[] | null = ['PKR']
    ) => [
      {
        key,
        label: key,
        amount: BigInt(amount),
        base: BigInt(base),
        currencies,
        excluded: BigInt(0),
        included: BigInt(1),
      },
    ];
    const query = vi
      .fn()
      .mockResolvedValueOnce(grouped(period.to, 550, 1000))
      .mockResolvedValueOnce(grouped('supplier', 550))
      .mockResolvedValueOnce(grouped('supplier', 50, 0, null));
    const db = { $queryRaw: query } as unknown as ScopedDb;
    async function read<K extends (typeof REPORT_CHARTS.Purchasing)[number]>(chart: K) {
      const input = { chart, preset: 'custom' as const, custom: period };
      const result = await readVisualChart(db, [snapshot.branch], snapshot.timeZone, input, at);
      return { snapshot, ...input, result };
    }
    const summary = comparePurchasingPeriod(snapshot, {
      purchaseDay: await read('purchaseDay'),
      purchaseSupplier: await read('purchaseSupplier'),
      supplierReturn: await read('supplierReturn'),
    });
    expect(summary).toMatchObject({
      netPurchasesMinor: 550,
      completedSalesMinor: 1000,
      expectedReturnCreditMinor: 50,
    });
    expect(query).toHaveBeenCalledTimes(3);
    for (const [statement] of query.mock.calls) {
      expect(statement.values).toEqual(
        expect.arrayContaining([
          'east',
          '2026-11-29',
          '2026-12-01',
          '2026-11-28T19:00:00.000Z',
          '2026-12-01T00:00:00.000Z',
        ])
      );
    }
  });

  it('reconciles signed receipts with supplier totals, leaving expected claims separate', () => {
    expect(comparePurchasingPeriod(snapshot, reports())).toEqual({
      branchId: 'east',
      period,
      periodAnchor: at.toISOString(),
      currency: 'PKR',
      netPurchasesMinor: 550,
      completedSalesMinor: 1000,
      expectedReturnCreditMinor: 75,
      purchasesComparedWithSales: 'below',
    });
  });

  it('distinguishes three successful empty reads from three missing reads', () => {
    expect(
      comparePurchasingPeriod(snapshot, {
        purchaseDay: chart('purchaseDay', []),
        purchaseSupplier: chart('purchaseSupplier', []),
        supplierReturn: chart('supplierReturn', []),
      })
    ).toMatchObject({
      netPurchasesMinor: 0,
      completedSalesMinor: 0,
      expectedReturnCreditMinor: 0,
      purchasesComparedWithSales: 'equal',
    });
    expect(
      comparePurchasingPeriod(snapshot, {
        purchaseDay: null,
        purchaseSupplier: null,
        supplierReturn: null,
      })
    ).toMatchObject({
      netPurchasesMinor: null,
      completedSalesMinor: null,
      expectedReturnCreditMinor: null,
      purchasesComparedWithSales: null,
    });
  });

  it('keeps sales without receipts, even when the returns report failed', () => {
    expect(
      comparePurchasingPeriod(snapshot, {
        purchaseDay: chart('purchaseDay', [row(period.from, 0, 1)]),
        purchaseSupplier: chart('purchaseSupplier', []),
        supplierReturn: null,
      })
    ).toMatchObject({
      netPurchasesMinor: 0,
      completedSalesMinor: 1,
      expectedReturnCreditMinor: null,
    });
  });

  it('compares receipts to zero sales without a ratio, margin or payment inference', () => {
    const reads = reports();
    reads.purchaseDay.result.rows = [row(period.to, 550, 0)];
    expect(comparePurchasingPeriod(snapshot, reads)?.purchasesComparedWithSales).toBe('above');
  });

  it('retains reversal-only periods and claims exceeding receipts', () => {
    const reads = reports();
    reads.purchaseDay.result.rows = [row(period.to, -10)];
    reads.purchaseSupplier.result.rows = [row('a', -10)];
    expect(comparePurchasingPeriod(snapshot, reads)).toMatchObject({
      netPurchasesMinor: -10,
      completedSalesMinor: 0,
      expectedReturnCreditMinor: 75,
    });
  });

  it('withholds unreconciled purchases even for a one-minor-unit mismatch', () => {
    const reads = reports();
    reads.purchaseSupplier.result.rows = [row('a', 551)];
    expect(comparePurchasingPeriod(snapshot, reads)).toMatchObject({
      netPurchasesMinor: null,
      purchasesComparedWithSales: null,
      completedSalesMinor: 1000,
    });
  });

  it('never substitutes a missing supplier breakdown for a confirmed zero', () => {
    const reads = reports();
    reads.purchaseDay = chart('purchaseDay', []);
    expect(
      comparePurchasingPeriod(snapshot, { ...reads, purchaseSupplier: null })?.netPurchasesMinor
    ).toBeNull();
  });

  it('rejects matching zeros when only one report saw receipt postings', () => {
    const reads = reports();
    reads.purchaseDay = chart('purchaseDay', [row(period.from, 0, 1000)]);
    reads.purchaseSupplier.result.rows = [row('a', 10), row('b', -10)];
    expect(comparePurchasingPeriod(snapshot, reads)?.netPurchasesMinor).toBeNull();
  });

  it.each([
    ['another branch', { branch: { ...snapshot.branch, id: 'west' } }],
    ['another organization', { organizationId: 'other' }],
    ['another cutoff', { branch: { ...snapshot.branch, businessDayEndsAtHistory: [] } }],
    ['another snapshot with identical filters', {}],
  ] as const)('ignores credits from %s', (_, changed) => {
    const reads = reports();
    reads.supplierReturn.snapshot = { ...snapshot, ...changed };
    expect(comparePurchasingPeriod(snapshot, reads)).toMatchObject({
      expectedReturnCreditMinor: null,
      netPurchasesMinor: 550,
    });
  });

  it.each([
    ['a different anchor', { periodAnchor: '2026-12-01T00:00:00.000Z' }],
    ['a different period', { period: { ...period, from: period.to } }],
    ['imported coverage', { coverage: period }],
    ['another page', { more: true }],
    ['truncation', { rankingTruncated: true }],
    ['exclusions', { excludedLines: 1 }],
    ['missing amounts', { rows: [{ ...row('a', 75), value: null }] }],
    ['duplicate buckets', { rows: [row('a', 1), row('a', 2)] }],
    ['negative claims', { rows: [row('a', -1)] }],
    ['fractions', { rows: [row('a', 0.1)] }],
    ['unsafe totals', { rows: [row('a', Number.MAX_SAFE_INTEGER), row('b', 1)] }],
  ] as const)('withholds expected credit for %s', (_, changed) => {
    const reads = reports();
    Object.assign(reads.supplierReturn.result, changed);
    expect(comparePurchasingPeriod(snapshot, reads)?.expectedReturnCreditMinor).toBeNull();
  });

  it('rejects a drill result even if all detail rows fit on one page', () => {
    const reads = reports();
    const supplierReturn = { ...reads.supplierReturn, bucket: 'a' };
    expect(
      comparePurchasingPeriod(snapshot, { ...reads, supplierReturn })?.expectedReturnCreditMinor
    ).toBeNull();
  });

  it.each([{ currencies: ['USD'] }, { currencies: ['PKR', 'USD'] }, { currencies: [] }])(
    'requires matching posted currency evidence %j',
    ({ currencies }) => {
      const reads = reports();
      reads.purchaseSupplier.result.postedCurrencies = currencies;
      expect(comparePurchasingPeriod(snapshot, reads)?.netPurchasesMinor).toBeNull();
    }
  );

  it('never labels currency-less supplier claims in another currency', () => {
    const usd = { ...snapshot, currency: 'USD' };
    const reads = reports();
    for (const read of Object.values(reads)) read.snapshot = usd;
    reads.purchaseDay.result.postedCurrencies = ['USD'];
    reads.purchaseSupplier.result.postedCurrencies = ['USD'];
    expect(comparePurchasingPeriod(usd, reads)).toMatchObject({
      currency: 'USD',
      netPurchasesMinor: 550,
      expectedReturnCreditMinor: null,
    });
  });

  it.each(['2026-12-01', '2026-11-29-other'])('rejects invalid daily buckets %s', (key) => {
    const reads = reports();
    reads.purchaseDay.result.rows = [row(key, 550, 1000)];
    expect(comparePurchasingPeriod(snapshot, reads)).toMatchObject({
      completedSalesMinor: null,
      netPurchasesMinor: null,
      purchasesComparedWithSales: null,
    });
  });

  it('does not round a sum of safe sale amounts past integer precision', () => {
    const reads = reports();
    reads.purchaseDay.result.rows = [
      row(period.from, 550, Number.MAX_SAFE_INTEGER),
      row(period.to, 0, 1),
    ];
    expect(comparePurchasingPeriod(snapshot, reads)).toMatchObject({
      completedSalesMinor: null,
      netPurchasesMinor: 550,
      purchasesComparedWithSales: null,
    });
  });

  it.each([
    { currency: null },
    { organizationId: '' },
    { branch: { ...snapshot.branch, id: '' } },
    { timeZone: 'invalid' },
    { period: { ...period, to: '2026-12-01' } },
  ])('refuses unverifiable scope or future business days %j', (changed) => {
    expect(comparePurchasingPeriod({ ...snapshot, ...changed }, reports())).toBeNull();
  });

  it('keeps the existing 366-day chart bound', () => {
    const long = { ...snapshot, period: { ...period, from: '2025-01-01' } };
    expect(() => comparePurchasingPeriod(long, reports())).toThrow(RangeError);
  });
});
