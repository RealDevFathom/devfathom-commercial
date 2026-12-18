import 'server-only';
import type { Prisma } from '@/generated/prisma/client';
import { hasPharmacyReportDimension } from '../../report-dimensions';
import {
  type PharmacyReportFilters,
  type moneyCountsFromRow,
  validatePharmacyReportFilters,
} from '../../reports';
import { previousReportPeriod } from '../../visual-report-period';

type LiveReport = {
  filters: PharmacyReportFilters;
  metrics: Pick<ReturnType<typeof moneyCountsFromRow>, 'salesMinor' | 'refundsMinor'>;
};

function known(value: number | null): value is number {
  return value !== null && Number.isSafeInteger(value) && value >= 0;
}

// Round a nonnegative ratio once, including when the intermediate product exceeds 2^53.
function roundedMinor(amount: bigint, count: number) {
  const divisor = BigInt(count);
  return (amount + divisor / BigInt(2)) / divisor;
}

async function summarize(db: Prisma.TransactionClient, organizationId: string, report: LiveReport) {
  const {
    filters,
    metrics: { salesMinor, refundsMinor },
  } = report;
  // A product filter narrows the lines but cannot narrow whole bills and refunds.
  if (hasPharmacyReportDimension(filters) || !known(salesMinor) || !known(refundsMinor))
    return null;
  const { from, to } = validatePharmacyReportFilters(filters);
  const invoiceCount = await db.pharmacySale.count({
    where: {
      organizationId,
      branchId: { in: filters.branchIds },
      status: 'COMPLETED',
      businessDate: { gte: from, lt: to },
    },
  });
  if (!known(invoiceCount) || (invoiceCount === 0 && salesMinor !== 0)) return null;
  return {
    period: { from: filters.from, to: filters.to },
    invoiceCount,
    salesMinor,
    refundsMinor,
    netSalesMinor: salesMinor - refundsMinor,
    // Match the owner dashboard's average bill. Refunds may relate to earlier invoices.
    averageTicketMinor: invoiceCount
      ? Number(roundedMinor(BigInt(salesMinor), invoiceCount))
      : null,
  };
}

type Summary = NonNullable<Awaited<ReturnType<typeof summarize>>>;

function salesEffects(current: Summary, previous: Summary) {
  if (!current.invoiceCount || !previous.invoiceCount) return null;
  // Price the current count at the prior period's exact average. Rounding this one
  // intermediate subtotal keeps both effects tied to the observed sales change.
  const atPriorTicket = roundedMinor(
    BigInt(current.invoiceCount) * BigInt(previous.salesMinor),
    previous.invoiceCount
  );
  const invoiceCountMinor = Number(atPriorTicket - BigInt(previous.salesMinor));
  const averageTicketMinor = Number(BigInt(current.salesMinor) - atPriorTicket);
  if (!Number.isSafeInteger(invoiceCountMinor) || !Number.isSafeInteger(averageTicketMinor))
    return null;
  return { invoiceCountMinor, averageTicketMinor };
}

function compare(current: Summary, previous: Summary) {
  const netSalesMinor = current.netSalesMinor - previous.netSalesMinor;
  if (!Number.isSafeInteger(netSalesMinor)) return null;
  return {
    invoiceCount: current.invoiceCount - previous.invoiceCount,
    salesMinor: current.salesMinor - previous.salesMinor,
    refundEffectMinor: previous.refundsMinor - current.refundsMinor,
    netSalesMinor,
    effects: salesEffects(current, previous),
  };
}

function isComparable(current: PharmacyReportFilters, prior: PharmacyReportFilters) {
  const expected = previousReportPeriod(current);
  const branches = new Set(current.branchIds);
  return (
    prior.from === expected.from &&
    prior.to === expected.to &&
    new Set(prior.branchIds).size === branches.size &&
    prior.branchIds.every((id) => branches.has(id))
  );
}

/**
 * Pass authorized, explicit-date command-centre results from the same tenant
 * and transaction snapshot. Pass null for an unavailable prior read.
 */
export async function readSalesChange(
  db: Prisma.TransactionClient,
  organizationId: string,
  report: LiveReport,
  prior: LiveReport | null
) {
  const current = await summarize(db, organizationId, report);
  if (!current) return null;
  const previous =
    prior && isComparable(report.filters, prior.filters)
      ? await summarize(db, organizationId, prior)
      : null;
  return { current, previous, change: previous ? compare(current, previous) : null };
}
