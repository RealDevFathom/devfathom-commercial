import 'server-only';
import { z } from 'zod';
import { isIanaTimezone } from '@/lib/timezone';
import { SUPPLIER_CREDIT_CURRENCY } from '../../accounts/ap-payables-drafts';
import { pharmacyBusinessDay } from '../../business-day';
import { sumMinorStrict } from '../../report-csv';
import type { REPORT_CHARTS } from '../../visual-chart';
import { reportPeriod, type ReportPeriod } from '../../visual-report-period';
import type { readVisualChart } from '../../visual-report-query';

export type PurchasingSnapshot = Readonly<{
  organizationId: string;
  branch: Readonly<{ id: string; businessDayEndsAtHistory: unknown }>;
  timeZone: string;
  currency: string | null;
  period: Readonly<ReportPeriod>;
  at: Date;
}>;

type Chart = (typeof REPORT_CHARTS.Purchasing)[number];
type Reports = {
  [K in Chart]: {
    snapshot: PurchasingSnapshot;
    chart: K;
    bucket?: string;
    result: Awaited<ReturnType<typeof readVisualChart>>;
  } | null;
};

const businessDate = z.iso.date();

function verifiedRows(snapshot: PurchasingSnapshot, chart: Chart, read: Reports[Chart]) {
  if (!read || read.snapshot !== snapshot || read.chart !== chart || read.bucket !== undefined)
    return null;
  const { period, periodAnchor, rows, postedCurrencies, ...meta } = read.result;
  if (
    period.from !== snapshot.period.from ||
    period.to !== snapshot.period.to ||
    periodAnchor !== snapshot.at.toISOString() ||
    meta.comparisonDates ||
    meta.coverage ||
    meta.more ||
    meta.rankingTruncated ||
    meta.excludedLines !== 0
  )
    return null;

  const keys = new Set<string>();
  for (const row of rows) {
    if (!row.key || keys.has(row.key) || row.excluded !== 0 || row.value !== row.amount)
      return null;
    keys.add(row.key);
    if (
      chart === 'purchaseDay' &&
      (row.key < period.from || row.key > period.to || !businessDate.safeParse(row.key).success)
    )
      return null;
  }

  // Sales contribute no posting currency. A day can contain only sales.
  if (
    postedCurrencies.length > 1 ||
    (postedCurrencies.length === 1 && (!rows.length || postedCurrencies[0] !== snapshot.currency))
  )
    return null;
  if (chart === 'supplierReturn') {
    // Dispatched claims have no currency column and share the supplier credit basis.
    if (snapshot.currency !== SUPPLIER_CREDIT_CURRENCY || rows.some((row) => row.amount < 0))
      return null;
  } else if (
    !postedCurrencies.length &&
    rows.some((row) => chart === 'purchaseSupplier' || row.amount !== 0)
  )
    return null;
  return read.result;
}

function compare(purchases: number | null, sales: number | null) {
  if (purchases === null || sales === null) return null;
  if (purchases === sales) return 'equal';
  return purchases > sales ? 'above' : 'below';
}

/**
 * Create one snapshot per authorized branch and repeatable read. Tag each full
 * readVisualChart response at its source with that same object and chart input.
 * Dates alone cannot identify a tenant, branch, cutoff history or transaction.
 * Pass null for unavailable reads. Never reuse cached or client-supplied rows.
 */
export function comparePurchasingPeriod(snapshot: PurchasingSnapshot, reports: Reports) {
  const { organizationId, branch, timeZone, currency, at } = snapshot;
  if (
    !organizationId.trim() ||
    !branch.id.trim() ||
    !currency ||
    !/^[A-Z]{3}$/.test(currency) ||
    !isIanaTimezone(timeZone) ||
    !Number.isFinite(+at)
  )
    return null;
  const today = pharmacyBusinessDay({ timeZone, dayEnd: branch.businessDayEndsAtHistory }, at);
  const { from, to } = reportPeriod('custom', today, snapshot.period);
  if (to > today) return null;

  const days = verifiedRows(snapshot, 'purchaseDay', reports.purchaseDay);
  const suppliers = verifiedRows(snapshot, 'purchaseSupplier', reports.purchaseSupplier);
  const claims = verifiedRows(snapshot, 'supplierReturn', reports.supplierReturn);

  // Both views already include signed receipt reversals. Never add them together
  // or deduct expected credit, which says nothing about payment or settlement.
  const byDay = days && sumMinorStrict(days.rows.map((row) => row.amount));
  const bySupplier = suppliers && sumMinorStrict(suppliers.rows.map((row) => row.amount));
  // Even a zero net total can include postings that cancel each other out.
  const sameCurrency = days?.postedCurrencies[0] === suppliers?.postedCurrencies[0];
  const netPurchasesMinor = sameCurrency && byDay === bySupplier ? byDay : null;
  const completedSalesMinor =
    days && sumMinorStrict(days.rows.map((row) => (row.base >= 0 ? row.base : null)));
  const expectedReturnCreditMinor = claims && sumMinorStrict(claims.rows.map((row) => row.amount));
  return {
    branchId: branch.id,
    period: { from, to },
    periodAnchor: at.toISOString(),
    currency,
    netPurchasesMinor,
    completedSalesMinor,
    expectedReturnCreditMinor,
    purchasesComparedWithSales: compare(netPurchasesMinor, completedSalesMinor),
  };
}
