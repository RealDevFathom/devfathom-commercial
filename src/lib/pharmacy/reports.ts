import 'server-only';

import { pharmacyReportKpiFlags } from './report-kpi-flags';

import { MAX_PHARMACY_REPORT_DAYS } from './operational-reports-href';
import { dashboardLedgerBalances } from './financial-statements';
import { Prisma } from '@/generated/prisma/client';
import {
  pharmacyBusinessDate,
  pharmacyBusinessDay,
  pharmacyBranchDayWindows,
  type PharmacyBranchDayEnds,
} from './business-day';
import { pharmacyBranchWindowSql, spanOf } from './business-day-sql';
import { ELIGIBLE_DEMAND_EVENT } from './demand-event-eligibility';

import { reportSaleLineMinor, reportSaleLineJoin, reportTenderTotal } from './trading-report-sql';
import { grossMarginQuery } from './finance-reports';
import {
  hasPharmacyReportDimension,
  lotDimension,
  medicineHasIngredient,
} from './report-dimensions';
import { regulatoryProfileInForceWhere, regulatoryStartInstant } from './regulatory-start';

/** DEV-863: an allocation's share of the line's prepaid tier discount (0 when none). */
const PREPAID_ALLOCATION_TIER_DISCOUNT = Prisma.sql`COALESCE((l."tierAllocationDiscounts" ->> a."id")::int, 0)`;
/** DEV-956: an allocation's share of the line's whole-bill discount (0 when none). */
const LINE_ALLOCATION_DISCOUNT = Prisma.sql`COALESCE((l."lineAllocationDiscounts" ->> a."id")::int, 0)`;
const BILL_ALLOCATION_DISCOUNT = Prisma.sql`COALESCE((l."billAllocationDiscounts" ->> a."id")::int, 0)`;

export { MAX_PHARMACY_REPORT_DAYS };
export const MAX_PHARMACY_REPORT_BRANCHES = 100;

export type PharmacyReportFilters = {
  branchIds: string[];
  from: string;
  to: string;
  supplierId?: string;
  ingredientId?: string;
  batchId?: string;
  /** Workspace IANA zone: event timestamps are bounded by its midnights (UTC when absent). */
  timeZone?: string | null;
  /**
   * DEV-958A: each branch's own day-end history (`pharmacyBranchDayEndsField`), so every branch
   * is read on the business days its own closes count, and a report across branches is the sum
   * of each branch's own days. Absent: every branch on midnight, as before.
   */
  dayEnds?: PharmacyBranchDayEnds;
};

export type PharmacyMetricContract = {
  key: string;
  label: string;
  definition: string;
  source: string | null;
  scope: string;
  drillThrough: string | null;
  permission: 'reports:operational' | 'reports:financial';
};

function expiryValueDefinition(days: 30 | 60 | 90 | 180) {
  return `This total covers active batches that expire in less than ${days} days from now. It excludes expired stock. The report multiplies each lot’s available units on hand by the recorded unit cost and adds the results.`;
}

export const PHARMACY_METRIC_CONTRACT: readonly PharmacyMetricContract[] = [
  [
    'salesMinor',
    "Today's sales",
    'Completed sale line revenue less line discounts.',
    'pharmacy_sales + pharmacy_sale_lines',
    'selected branches and business dates',
    '/pharmacy/reports/operations?section=sales',
    'reports:financial',
  ],
  [
    'marginMinor',
    'Gross margin',
    'Posted revenue less discounts and exact allocated lot cost, including return and reversal postings. Missing journal evidence is unknown; source completeness is not asserted.',
    'finance_journal_entries + finance_journal_lines',
    'selected branches and posting times within workspace dates',
    '/pharmacy/reports?section=profit',
    'reports:financial',
  ],
  [
    'cashMinor',
    "Today's cash",
    'Cash tender amounts less change given.',
    'pharmacy_tenders',
    'selected branches and business dates',
    '/pharmacy/reports?section=finance',
    'reports:financial',
  ],
  [
    'cashVarianceMinor',
    'Cash variance',
    'Counted cash less expected cash on final daily closes; unavailable when the period has no final close.',
    'pharmacy_daily_closes',
    'selected branches and business dates',
    '/pharmacy/reports?section=finance',
    'reports:financial',
  ],
  [
    'refundsMinor',
    'Refunds',
    'Refund tender amounts recorded in the selected period.',
    'pharmacy_refunds',
    'selected branches and business dates',
    '/pharmacy/reports?section=finance',
    'reports:financial',
  ],
  [
    'openStockSignals',
    'Open stock signals',
    'Open low-stock, stockout, expiry, recall, quarantine, and related signals. Unknown (not calculated yet) until stock signals have been evaluated for every selected branch; a zero is never asserted without that evidence.',
    'pharmacy_stock_signals',
    'selected branches at read time',
    '/pharmacy/inventory',
    'reports:operational',
  ],
  [
    'lostDemandEvents',
    'Recorded lost-demand events',
    'Unfulfilled-demand events captured at the counter in the selected period. This is recorded demand only; missing capture is unknown, not zero, and no revenue value is estimated.',
    'pharmacy_unfulfilled_demand_events',
    'selected branches and event creation dates',
    '/pharmacy/reports?section=demand',
    'reports:operational',
  ],
  [
    'recommendedOrders',
    'Recommended orders',
    'Open stock signals with a linked requisition action. Unknown (not calculated yet) until stock signals have been evaluated for every selected branch.',
    'pharmacy_stock_signals + pharmacy_stock_signal_actions',
    'selected branches at read time',
    '/pharmacy/purchasing',
    'reports:operational',
  ],
  [
    'expiryValueMinor30',
    'Expiry value · 30 days',
    expiryValueDefinition(30),
    'pharmacy_stock_balances + pharmacy_inventory_lots + pharmacy_manufacturing_batches',
    'selected branches at read time',
    '/pharmacy/inventory/expiry?within=30',
    'reports:operational',
  ],
  [
    'expiryValueMinor60',
    'Expiry value · 60 days',
    expiryValueDefinition(60),
    'pharmacy_stock_balances + pharmacy_inventory_lots + pharmacy_manufacturing_batches',
    'selected branches at read time',
    '/pharmacy/inventory/expiry?within=60',
    'reports:operational',
  ],
  [
    'expiryValueMinor90',
    'Expiry value · 90 days',
    expiryValueDefinition(90),
    'pharmacy_stock_balances + pharmacy_inventory_lots + pharmacy_manufacturing_batches',
    'selected branches at read time',
    '/pharmacy/inventory/expiry?within=90',
    'reports:operational',
  ],
  [
    'expiryValueMinor180',
    'Expiry value · 180 days',
    expiryValueDefinition(180),
    'pharmacy_stock_balances + pharmacy_inventory_lots + pharmacy_manufacturing_batches',
    'selected branches at read time',
    '/pharmacy/inventory/expiry?within=180',
    'reports:operational',
  ],
  [
    'openRecalls',
    'Open recalls',
    'Recall notices still open in the tenant.',
    'pharmacy_recall_notices',
    'organization',
    '/pharmacy/inventory',
    'reports:operational',
  ],
  [
    'quarantineUnits',
    'Quarantined units',
    'On-hand units in quarantine disposition or blocked batches.',
    'pharmacy_stock_balances + pharmacy_manufacturing_batches',
    'selected branches at read time',
    '/pharmacy/inventory',
    'reports:operational',
  ],
  [
    'openClaims',
    'Open supplier claims',
    'Supplier claims not released or submitted.',
    'pharmacy_supplier_claims',
    'selected branches at read time',
    '/pharmacy/purchasing/returns',
    'reports:operational',
  ],
  [
    'openReceivingExceptions',
    'Open receiving exceptions',
    'Unresolved three-way-match receiving exceptions.',
    'pharmacy_receiving_exceptions',
    'selected branches at read time',
    '/pharmacy/purchasing/receiving',
    'reports:operational',
  ],
  [
    'pharmacistCoverage',
    'Pharmacist coverage',
    'Branches with a current regulatory qualified-person coverage record.',
    'pharmacy_branch_regulatory_profiles',
    'selected branches at read time',
    '/pharmacy/regulatory',
    'reports:operational',
  ],
  [
    'safetyQueue',
    'Safety queue',
    'Organization-wide unsigned pharmacist review items plus open controlled-register incidents.',
    'pharmacy_pharmacist_review_items + pharmacy_pharmacist_review_decisions + pharmacy_register_incidents',
    'organization',
    '/pharmacy/pharmacist-queue',
    'reports:operational',
  ],
  [
    'accountsPayableMinor',
    'Accounts payable',
    'The dashboard shows the posted Finance payable closing balance when the reader has ledger access and the recorded currency matches. Open-item and due-date aging remain unknown; full posting coverage is not asserted.',
    null,
    'not asserted',
    '/pharmacy/finance',
    'reports:financial',
  ],
  [
    'accountsReceivableMinor',
    'Accounts receivable',
    'The dashboard shows the posted Finance receivable closing balance when the reader has ledger access and the recorded currency matches. Open-item and due-date aging remain unknown; full posting coverage is not asserted.',
    null,
    'not asserted',
    '/pharmacy/finance',
    'reports:financial',
  ],
  [
    'khataAgingMinor',
    'Khata aging',
    'Outstanding amount on Khata charges whose due date has passed, net of payments allocated to each charge.',
    'pharmacy_khata_events',
    'selected branches at read time',
    '/pharmacy/reports?section=finance',
    'reports:financial',
  ],
  [
    'agingFiscalDocuments',
    'Aging fiscal documents',
    'Queued or submitting fiscal documents that have remained unresolved for at least 15 minutes.',
    'pharmacy_fiscal_documents',
    'selected branches at read time',
    '/pharmacy/reports?section=fiscal',
    'reports:operational',
  ],
  [
    'rejectedFiscalDocuments',
    'Rejected fiscal incidents',
    'Fiscal documents rejected by an integrator or moved to the bounded dead-letter state.',
    'pharmacy_fiscal_documents',
    'selected branches at read time',
    '/pharmacy/reports?section=fiscal',
    'reports:operational',
  ],
  [
    'deviceFiscalOfflineExceptions',
    'Device/fiscal/offline exceptions',
    'Not available: no pharmacy device/fiscal/offline exception ledger exists in this release.',
    null,
    'not asserted',
    null,
    'reports:operational',
  ],
].map(
  ([key, label, definition, source, scope, drillThrough, permission]) =>
    ({ key, label, definition, source, scope, drillThrough, permission }) as PharmacyMetricContract
);

export function validatePharmacyReportFilters(filters: PharmacyReportFilters) {
  if (filters.branchIds.length === 0)
    throw new Error('Choose at least one active pharmacy branch.');
  if (filters.branchIds.length > MAX_PHARMACY_REPORT_BRANCHES)
    throw new Error('Too many pharmacy branches for one report.');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(filters.from) || !/^\d{4}-\d{2}-\d{2}$/.test(filters.to))
    throw new Error('Report dates must be YYYY-MM-DD.');
  const from = new Date(`${filters.from}T00:00:00.000Z`);
  const to = new Date(`${filters.to}T00:00:00.000Z`);
  if (
    Number.isNaN(from.getTime()) ||
    Number.isNaN(to.getTime()) ||
    from.toISOString().slice(0, 10) !== filters.from ||
    to.toISOString().slice(0, 10) !== filters.to
  )
    throw new Error('Report dates must be valid calendar dates.');
  if (from > to) throw new Error('The report start date must not be after the end date.');
  const days = Math.floor((to.getTime() - from.getTime()) / 86_400_000) + 1;
  if (days > MAX_PHARMACY_REPORT_DAYS)
    throw new Error(
      `Interactive pharmacy reports are limited to ${MAX_PHARMACY_REPORT_DAYS} days.`
    );
  return { from, to: new Date(to.getTime() + 86_400_000), days };
}

// Reuse the period summary's exact definitions for the Finance totals. A missing
// final close stays unknown. A day reopened after a final close contributes nothing.
export function refundTotalSql(branches: Prisma.Sql, window: Prisma.Sql) {
  return Prisma.sql`COALESCE((SELECT SUM(r."amountMinor") FROM "pharmacy_refunds" r
    WHERE r."organizationId"=current_setting('app.current_organization_id', true)
      AND r."branchId" IN (${branches}) AND ${window}),0)::bigint`;
}

export function cashVarianceSql(branches: Prisma.Sql, window: Prisma.Sql) {
  return Prisma.sql`(SELECT SUM(c."cashVarianceMinor") FROM "pharmacy_daily_closes" c
    WHERE c."organizationId"=current_setting('app.current_organization_id', true)
      AND c."branchId" IN (${branches}) AND ${window} AND c."isFinal"=true
      AND NOT EXISTS (SELECT 1 FROM "pharmacy_daily_closes" newer
        WHERE newer."organizationId"=c."organizationId" AND newer."branchId"=c."branchId"
          AND newer."businessDate"=c."businessDate" AND newer."sequence">c."sequence")
      AND NOT EXISTS (SELECT 1 FROM "pharmacy_day_reopens" reopen
        WHERE reopen."organizationId"=c."organizationId" AND reopen."closeId"=c."id"))::bigint`;
}

type MoneyCounts = {
  salesMinor: number | null;
  marginMinor: number | null;
  cashMinor: number | null;
  refundsMinor: number | null;
  /** Null when no final close exists in the period: no variance was computed, not zero. */
  cashVarianceMinor: number | null;
};

/** What the money query returns: sums are read as bigint so a big pharmacy never overflows 32 bits. */
type MoneyCountsRead = {
  [K in keyof MoneyCounts]: MoneyCounts[K] | bigint | string;
};

/** A bigint total from the database as an ordinary number; refuses one a number cannot hold exactly. */
export function safeMinor(value: number | bigint | string | null | undefined): number | null {
  if (value === null || value === undefined) return null;
  const minor = Number(value);
  if (!Number.isSafeInteger(minor)) throw new Error('A report total is too large to show exactly.');
  return minor;
}

export function moneyCountsFromRow(row: MoneyCountsRead): MoneyCounts {
  return {
    salesMinor: safeMinor(row.salesMinor),
    marginMinor: safeMinor(row.marginMinor),
    cashMinor: safeMinor(row.cashMinor),
    refundsMinor: safeMinor(row.refundsMinor),
    cashVarianceMinor: safeMinor(row.cashVarianceMinor),
  };
}

export const DASHBOARD_KHATA_EVENT_LIMIT = 10000;

/** Caller has already selected this branch under Khata FORCE RLS. */
export async function khataHistoryWithinLimit(
  db: Prisma.TransactionClient,
  branchId: string,
  limit: number
) {
  const [size] = await db.$queryRaw<{ events: number }[]>`SELECT COUNT(*)::int AS events FROM (
    SELECT 1 FROM pharmacy_khata_events WHERE "organizationId"=current_setting('app.current_organization_id',true)
    AND "branchId"=${branchId} LIMIT ${limit + 1}) bounded`;
  return size.events <= limit;
}

export function khataSettlements(branchId: string) {
  return Prisma.sql`WITH settlements AS (SELECT e."organizationId", e."branchId",e.id,e."familyAccountId", e."kind", e."amountMinor"::bigint AS amount, COALESCE(bounced."settlesChargeId", e."settlesChargeId") AS "chargeId" FROM "pharmacy_khata_events" e LEFT JOIN "pharmacy_khata_events" bounced ON e."kind"='DISHONOURED_CHEQUE' AND bounced."kind"='PAYMENT' AND bounced."organizationId"=e."organizationId" AND bounced."branchId"=e."branchId" AND bounced."id"=e."settlesChargeId" WHERE e."organizationId"=current_setting('app.current_organization_id',true) AND e."branchId"=${branchId} AND e."kind" IN ('PAYMENT','DISHONOURED_CHEQUE')), payments AS (SELECT "organizationId", "branchId", "chargeId" AS "settlesChargeId", SUM(CASE WHEN "kind"='PAYMENT' THEN amount ELSE -amount END) AS paid FROM settlements WHERE "chargeId" IS NOT NULL GROUP BY "organizationId", "branchId", "chargeId")`;
}

export function readKhataAgingMinor(
  db: Prisma.TransactionClient,
  branchIds: readonly string[]
): Promise<number>;
export function readKhataAgingMinor(
  db: Prisma.TransactionClient,
  branchIds: readonly string[],
  maxEventsPerBranch: number
): Promise<number | null>;
export async function readKhataAgingMinor(
  db: Prisma.TransactionClient,
  branchIds: readonly string[],
  maxEventsPerBranch?: number
): Promise<number | null> {
  const context = await db.$queryRaw<Array<{ branchId: string | null }>>(
    Prisma.sql`SELECT NULLIF(current_setting('app.current_branch_id', true), '') AS "branchId"`
  );
  const previousBranchId = context[0]?.branchId ?? '';
  let total = BigInt(0);

  try {
    // Khata tables enforce organization + exactly one branch through FORCE RLS. Read each
    // authorized report branch under its own branch context rather than bypassing that boundary.
    for (const branchId of branchIds) {
      await db.$queryRaw(Prisma.sql`SELECT set_config('app.current_branch_id', ${branchId}, true)`);
      if (
        maxEventsPerBranch !== undefined &&
        !(await khataHistoryWithinLimit(db, branchId, maxEventsPerBranch))
      )
        return null;
      const rows = await db.$queryRaw<Array<{ value: bigint }>>(
        // A dishonoured cheque re-opens what it bounced, exactly as readKhataBalance counts it:
        // linked to a payment it re-opens that payment's charge, linked to a charge it re-opens
        // that charge, and otherwise it is owed now with no due date of its own.
        Prisma.sql`${khataSettlements(branchId)}, unlinked AS (SELECT COALESCE(SUM(s.amount),0) AS owed FROM settlements s WHERE s."kind"='DISHONOURED_CHEQUE' AND NOT EXISTS (SELECT 1 FROM "pharmacy_khata_events" c WHERE c."organizationId"=s."organizationId" AND c."branchId"=s."branchId" AND c."id"=s."chargeId" AND c."kind"='CHARGE')) SELECT (COALESCE(SUM(GREATEST(charge."amountMinor"::bigint-COALESCE(payments.paid,0),0)),0)+(SELECT owed FROM unlinked))::bigint AS value FROM "pharmacy_khata_events" charge LEFT JOIN payments ON payments."organizationId"=charge."organizationId" AND payments."branchId"=charge."branchId" AND payments."settlesChargeId"=charge."id" WHERE charge."organizationId"=current_setting('app.current_organization_id',true) AND charge."branchId"=${branchId} AND charge."kind"='CHARGE' AND charge."dueAt"<=CURRENT_TIMESTAMP`
      );
      total += rows[0]?.value ?? BigInt(0);
    }
  } finally {
    await db.$queryRaw(
      Prisma.sql`SELECT set_config('app.current_branch_id', ${previousBranchId}, true)`
    );
  }

  const value = Number(total);
  if (!Number.isSafeInteger(value)) {
    throw new Error('Khata aging total exceeds the safe integer range.');
  }
  return value;
}

/** Expiry value at risk (paisa) per window, and quarantined units. */
export type ExpiryBalances = {
  d30: number;
  d60: number;
  d90: number;
  d180: number;
  quarantine: number;
};

export async function readExpiryBalances(
  db: Prisma.TransactionClient,
  branchIds: string[],
  dimensions = Prisma.empty
): Promise<ExpiryBalances[]> {
  const currentUtc = Prisma.sql`date_trunc('milliseconds', CURRENT_TIMESTAMP AT TIME ZONE 'UTC')`;
  // Sums are read as bigint: a large pharmacy's stock value in paisa passes 2,147,483,647.
  const rows = await db.$queryRaw<
    Array<{
      d30: bigint | number;
      d60: bigint | number;
      d90: bigint | number;
      d180: bigint | number;
      quarantine: bigint | number;
    }>
  >(
    Prisma.sql`SELECT
      COALESCE(SUM(CASE WHEN bal."disposition"='AVAILABLE' AND b."state"='ACTIVE'
        AND b."expiresAt" > ${currentUtc}
        AND b."expiresAt" < ${currentUtc} + interval '30 days'
        THEN bal."onHandUnits"::bigint*lot."unitCostMinor"::bigint ELSE 0 END),0)::bigint AS "d30",
      COALESCE(SUM(CASE WHEN bal."disposition"='AVAILABLE' AND b."state"='ACTIVE'
        AND b."expiresAt" > ${currentUtc}
        AND b."expiresAt" < ${currentUtc} + interval '60 days'
        THEN bal."onHandUnits"::bigint*lot."unitCostMinor"::bigint ELSE 0 END),0)::bigint AS "d60",
      COALESCE(SUM(CASE WHEN bal."disposition"='AVAILABLE' AND b."state"='ACTIVE'
        AND b."expiresAt" > ${currentUtc}
        AND b."expiresAt" < ${currentUtc} + interval '90 days'
        THEN bal."onHandUnits"::bigint*lot."unitCostMinor"::bigint ELSE 0 END),0)::bigint AS "d90",
      COALESCE(SUM(CASE WHEN bal."disposition"='AVAILABLE' AND b."state"='ACTIVE'
        AND b."expiresAt" > ${currentUtc}
        AND b."expiresAt" < ${currentUtc} + interval '180 days'
        THEN bal."onHandUnits"::bigint*lot."unitCostMinor"::bigint ELSE 0 END),0)::bigint AS "d180",
      COALESCE(SUM(CASE WHEN bal."disposition"='QUARANTINE' OR b."state"='QUARANTINED'
        THEN bal."onHandUnits"::bigint ELSE 0 END),0)::bigint AS "quarantine"
    FROM "pharmacy_stock_balances" bal
    JOIN "pharmacy_inventory_lots" lot ON lot."organizationId"=bal."organizationId" AND lot."branchId"=bal."branchId"
      AND lot."id"=bal."inventoryLotId"
    JOIN "pharmacy_manufacturing_batches" b ON b."organizationId"=lot."organizationId" AND b."id"=lot."manufacturingBatchId"
    WHERE bal."branchId" IN (${Prisma.join(branchIds)}) AND bal."onHandUnits">0
      AND (bal."disposition"='AVAILABLE' OR bal."disposition"='QUARANTINE') ${dimensions}`
  );
  return rows.map((row) => ({
    d30: safeMinor(row.d30) ?? 0,
    d60: safeMinor(row.d60) ?? 0,
    d90: safeMinor(row.d90) ?? 0,
    d180: safeMinor(row.d180) ?? 0,
    quarantine: safeMinor(row.quarantine) ?? 0,
  }));
}

/** A coverage end date includes the whole last business day of its own branch. */
function coverageEndWhere(
  filters: PharmacyReportFilters,
  at: Date
): Prisma.BranchRegulatoryProfileWhereInput {
  const byDate = new Map<number, string[]>();
  for (const branchId of filters.branchIds) {
    const date = pharmacyBusinessDate(
      { timeZone: filters.timeZone, dayEnd: filters.dayEnds?.[branchId] },
      at
    ).getTime();
    const branchIds = byDate.get(date) ?? [];
    branchIds.push(branchId);
    byDate.set(date, branchIds);
  }
  const windows = [...byDate].map(([date, branchIds]) => ({
    branchId: { in: branchIds },
    qualifiedPersonValidTo: { gte: new Date(date) },
  }));
  return windows.length === 1
    ? { qualifiedPersonValidTo: windows[0].qualifiedPersonValidTo }
    : { AND: [{ OR: windows }] };
}

export async function readPharmacyOwnerCommandCentre(
  db: Prisma.TransactionClient,
  filters: PharmacyReportFilters,
  dashboardAt?: Date,
  ledger?: { organizationId: string; currency: string },
  cashRefundBranches?: readonly string[]
) {
  const parsed = validatePharmacyReportFilters(filters);
  // An explicit report uses its chosen dates. On the live dashboard, branches
  // that have not closed yesterday yet must still contribute yesterday's bills.
  const byDay = new Map<string, string[]>();
  if (dashboardAt) {
    for (const branch of filters.branchIds) {
      const day = pharmacyBusinessDay(
        { timeZone: filters.timeZone, dayEnd: filters.dayEnds?.[branch] },
        dashboardAt
      );
      const ids = byDay.get(day) ?? [];
      ids.push(branch);
      byDay.set(day, ids);
    }
  }
  const ranges = dashboardAt
    ? [...byDay].map(([day, branchIds]) => ({ from: day, to: day, branchIds }))
    : [{ from: filters.from, to: filters.to, branchIds: filters.branchIds }];
  const eventWindows = ranges.flatMap((range) =>
    pharmacyBranchDayWindows(range.from, range.to, range.branchIds, filters)
  );
  const dateWindows = dashboardAt
    ? ranges.map((range) => ({
        branchIds: range.branchIds,
        ...validatePharmacyReportFilters(range),
      }))
    : [{ branchIds: filters.branchIds, ...parsed }];
  const dateWindow = (alias: 's' | 't' | 'r' | 'c') =>
    pharmacyBranchWindowSql(
      dateWindows,
      Prisma.raw(`${alias}."branchId"`),
      Prisma.raw(`${alias}."businessDate"`)
    );
  const eventWindow = spanOf(eventWindows);
  const at = dashboardAt ?? new Date();
  const branches = Prisma.join(filters.branchIds);
  // Supplier, ingredient and batch filters narrow every metric that can be traced to stock;
  // metrics that cannot (cash, refunds, closes, fiscal, Khata, coverage) read unknown instead
  // of silently reporting the unfiltered total.
  const dimensional = hasPharmacyReportDimension(filters);
  const lotScoped = Boolean(filters.batchId || filters.supplierId);
  const ingredientOf = (organizationId: Prisma.Sql, medicineId: Prisma.Sql) =>
    filters.ingredientId
      ? Prisma.sql`AND ${medicineHasIngredient(organizationId, medicineId, filters.ingredientId)}`
      : Prisma.empty;
  const lot = Prisma.raw('lot');
  // Same signed journal query as Finance: no rounded sale-unit cost arithmetic. Sale, return
  // and reversal legs each carry their product and lot, so the filters narrow them exactly.
  const marginQuery = grossMarginQuery(
    {
      organizationId: Prisma.sql`current_setting('app.current_organization_id', true)`,
      branchIds: filters.branchIds,
    },
    {
      from: eventWindow.from,
      to: eventWindow.to,
      by: 'branch',
      where: Prisma.sql`${ingredientOf(Prisma.sql`line."organizationId"`, Prisma.sql`line."productId"`)} ${lotDimension(lot, filters, false)}${
        eventWindows.length > 1
          ? Prisma.sql` AND ${pharmacyBranchWindowSql(eventWindows, Prisma.raw('line."branchId"'), Prisma.raw('entry."occurredAt"'))}`
          : Prisma.empty
      }`,
    }
  );
  const saleWindow = (ids: Prisma.Sql) =>
    Prisma.sql`l."branchId" IN (${ids}) AND s."status"='COMPLETED' AND ${dateWindow('s')}`;
  const completedSales = (ids: Prisma.Sql) =>
    Prisma.sql`COALESCE((SELECT SUM(${reportSaleLineMinor}) FROM "pharmacy_sale_lines" l JOIN "pharmacy_sales" s ON ${reportSaleLineJoin} WHERE ${saleWindow(ids)} ${ingredientOf(Prisma.sql`l."organizationId"`, Prisma.sql`l."medicineId"`)}),0)::bigint`;
  // Batch and supplier live on the lots a line drew from: sum each allocation's charged money.
  // Historical allocations without that snapshot make the filtered total unknown, not guessed.
  // DEV-863: a prepaid tier discount is kept per allocation in the line's own snapshot, since
  // allocation rows are append-only; subtract it so the filtered total matches the charged bill.
  const salesQuery = lotScoped
    ? Prisma.sql`(SELECT CASE WHEN BOOL_OR(a."grossMinor" IS NULL OR a."discountMinor" IS NULL) THEN NULL ELSE COALESCE(SUM(a."grossMinor" - a."discountMinor" - ${PREPAID_ALLOCATION_TIER_DISCOUNT} - ${BILL_ALLOCATION_DISCOUNT}) - SUM(${LINE_ALLOCATION_DISCOUNT}),0) END FROM "pharmacy_sale_line_allocations" a JOIN "pharmacy_sale_lines" l ON l."organizationId"=a."organizationId" AND l."branchId"=a."branchId" AND l."id"=a."saleLineId" JOIN "pharmacy_sales" s ON ${reportSaleLineJoin} JOIN "pharmacy_inventory_lots" lot ON lot."organizationId"=a."organizationId" AND lot."branchId"=a."branchId" AND lot."id"=a."inventoryLotId" WHERE ${saleWindow(branches)} ${ingredientOf(Prisma.sql`l."organizationId"`, Prisma.sql`l."medicineId"`)} ${lotDimension(lot, filters, false)})::bigint`
    : completedSales(branches);
  // The tender, ledger and operational measures keep the original branch scope.
  const admitted =
    cashRefundBranches === undefined
      ? filters.branchIds
      : filters.branchIds.filter((id) => cashRefundBranches.includes(id));
  const limited = admitted.length ? Prisma.join(admitted) : null;
  // Only a mixed-scope period summary needs a second sales base. Keep it inside the
  // reader and use the same completed lines, discounts and business days as the sales card.
  const restrictedSummary = cashRefundBranches !== undefined && !dashboardAt;
  const refundSales =
    restrictedSummary && !dimensional && limited && admitted.length < filters.branchIds.length
      ? completedSales(limited)
      : null;
  const cashRefunds =
    dimensional || !limited
      ? Prisma.sql`NULL::bigint AS "refundsMinor", NULL::bigint AS "cashVarianceMinor"`
      : Prisma.sql`${refundTotalSql(limited, dateWindow('r'))} AS "refundsMinor", ${cashVarianceSql(limited, dateWindow('c'))} AS "cashVarianceMinor"`;
  const tenderMoney = dimensional
    ? Prisma.sql`NULL::bigint AS "cashMinor", ${cashRefunds}`
    : Prisma.sql`COALESCE((SELECT ${reportTenderTotal} FROM "pharmacy_tenders" t WHERE t."branchId" IN (${branches}) AND t."type"='CASH' AND ${dateWindow('t')}),0)::bigint AS "cashMinor", ${cashRefunds}`;
  const signalScope = Prisma.sql`${ingredientOf(Prisma.sql`s."organizationId"`, Prisma.sql`s."medicineId"`)} ${
    lotScoped
      ? Prisma.sql`AND EXISTS (SELECT 1 FROM "pharmacy_inventory_lots" lot WHERE lot."organizationId"=s."organizationId" AND lot."branchId"=s."branchId" AND lot."id"=s."inventoryLotId" ${lotDimension(lot, filters, false)})`
      : Prisma.empty
  }`;
  const none = Promise.resolve(null);
  const [money, stock, lostDemand, expiry, recalls, claims, receiving, coverage, safety, fiscal] =
    await Promise.all([
      db.$queryRaw<Array<MoneyCountsRead & { refundSalesMinor?: bigint }>>(
        Prisma.sql`SELECT ${salesQuery} AS "salesMinor", ${refundSales ? Prisma.sql`${refundSales} AS "refundSalesMinor",` : Prisma.empty} (SELECT SUM("grossMarginMinor")::bigint FROM (${marginQuery}) journal_margin) AS "marginMinor", ${tenderMoney}`
      ),
      db.$queryRaw<Array<{ branchId?: string; open: number; recommended: number }>>(
        Prisma.sql`SELECT ${dashboardAt ? Prisma.sql`s."branchId",` : Prisma.empty} COUNT(*)::int AS "open", COUNT(*) FILTER (WHERE EXISTS (SELECT 1 FROM "pharmacy_stock_signal_actions" a WHERE a."organizationId"=s."organizationId" AND a."branchId"=s."branchId" AND a."signalId"=s."id" AND a."kind"='DRAFT_REQUISITION' AND a."requisitionId" IS NOT NULL))::int AS "recommended" FROM "pharmacy_stock_signals" s WHERE s."branchId" IN (${branches}) AND s."status" IN ('OPEN','ACKNOWLEDGED','SNOOZED') ${signalScope} ${dashboardAt ? Prisma.sql`GROUP BY s."branchId"` : Prisma.empty}`
      ),
      // Unfulfilled demand names a requested medicine, never a supplier or a batch.
      lotScoped
        ? none
        : db.$queryRaw<Array<{ value: number }>>(
            Prisma.sql`SELECT COUNT(*)::int AS value FROM "pharmacy_unfulfilled_demand_events" WHERE "organizationId"=current_setting('app.current_organization_id',true) AND "branchId" IN (${branches}) AND ${pharmacyBranchWindowSql(eventWindows, Prisma.raw('"branchId"'), Prisma.raw('"createdAt"'))} ${ingredientOf(Prisma.sql`"pharmacy_unfulfilled_demand_events"."organizationId"`, Prisma.sql`"pharmacy_unfulfilled_demand_events"."requestedMedicineId"`)} AND ${ELIGIBLE_DEMAND_EVENT}`
          ),
      readExpiryBalances(
        db,
        filters.branchIds,
        Prisma.sql`${ingredientOf(Prisma.sql`b."organizationId"`, Prisma.sql`b."medicineId"`)} ${lotDimension(lot, filters, false)}`
      ),
      !dimensional
        ? db.pharmacyRecallNotice.count({ where: { status: 'OPEN' } })
        : filters.supplierId
          ? // Recall notices name a batch or medicine, never the supplier it came from.
            none
          : db
              .$queryRaw<Array<{ value: number }>>(
                Prisma.sql`SELECT COUNT(*)::int AS value FROM "pharmacy_recall_notices" r WHERE r."organizationId"=current_setting('app.current_organization_id',true) AND r."status"='OPEN' ${filters.batchId ? Prisma.sql`AND (r."batchId"=${filters.batchId} OR EXISTS (SELECT 1 FROM "pharmacy_manufacturing_batches" recalled WHERE recalled."organizationId"=r."organizationId" AND recalled."id"=${filters.batchId} AND recalled."medicineId"=r."medicineId"))` : Prisma.empty} ${filters.ingredientId ? Prisma.sql`AND (${medicineHasIngredient(Prisma.sql`r."organizationId"`, Prisma.sql`r."medicineId"`, filters.ingredientId)} OR EXISTS (SELECT 1 FROM "pharmacy_manufacturing_batches" rb WHERE rb."organizationId"=r."organizationId" AND rb."id"=r."batchId" AND ${medicineHasIngredient(Prisma.sql`rb."organizationId"`, Prisma.sql`rb."medicineId"`, filters.ingredientId)}))` : Prisma.empty}`
              )
              .then((rows) => rows[0]?.value ?? 0),
      !dimensional
        ? db.pharmacySupplierClaim.count({
            where: { branchId: { in: filters.branchIds }, status: 'RESERVED' },
          })
        : db
            .$queryRaw<Array<{ value: number }>>(
              Prisma.sql`SELECT COUNT(*)::int AS value FROM "pharmacy_supplier_claims" c JOIN "pharmacy_inventory_lots" lot ON lot."organizationId"=c."organizationId" AND lot."branchId"=c."branchId" AND lot."id"=c."inventoryLotId" WHERE c."branchId" IN (${branches}) AND c."status"='RESERVED' ${lotDimension(lot, filters, true)}`
            )
            .then((rows) => rows[0]?.value ?? 0),
      !dimensional
        ? db.pharmacyReceivingException.count({
            where: { branchId: { in: filters.branchIds }, status: 'OPEN' },
          })
        : db
            .$queryRaw<Array<{ value: number }>>(
              // An exception can precede the lot, so a batch also matches the receipt line's
              // medicine and printed batch number.
              Prisma.sql`SELECT COUNT(*)::int AS value FROM "pharmacy_receiving_exceptions" x JOIN "pharmacy_goods_receipts" gr ON gr."organizationId"=x."organizationId" AND gr."branchId"=x."branchId" AND gr."id"=x."goodsReceiptId" JOIN "pharmacy_goods_receipt_lines" gl ON gl."organizationId"=x."organizationId" AND gl."branchId"=x."branchId" AND gl."id"=x."goodsReceiptLineId" WHERE x."branchId" IN (${branches}) AND x."status"='OPEN' ${filters.supplierId ? Prisma.sql`AND gr."supplierId"=${filters.supplierId}` : Prisma.empty} ${ingredientOf(Prisma.sql`gl."organizationId"`, Prisma.sql`gl."medicineId"`)} ${filters.batchId ? Prisma.sql`AND (EXISTS (SELECT 1 FROM "pharmacy_inventory_lots" lot WHERE lot."organizationId"=gl."organizationId" AND lot."branchId"=gl."branchId" AND lot."id"=gl."inventoryLotId" AND lot."manufacturingBatchId"=${filters.batchId}) OR EXISTS (SELECT 1 FROM "pharmacy_manufacturing_batches" xb WHERE xb."organizationId"=gl."organizationId" AND xb."id"=${filters.batchId} AND xb."medicineId"=gl."medicineId" AND xb."batchNumber"=gl."batchNumber"))` : Prisma.empty}`
            )
            .then((rows) => rows[0]?.value ?? 0),
      dimensional
        ? none
        : db.branchRegulatoryProfile.count({
            where: {
              branchId: { in: filters.branchIds },
              // DEV-298: profile and coverage still start on the workspace's calendar day.
              ...regulatoryProfileInForceWhere(at, filters.timeZone),
              qualifiedPersonValidFrom: { lte: regulatoryStartInstant(at, filters.timeZone) },
              ...coverageEndWhere(filters, at),
            },
          }),
      db.$queryRaw<Array<{ value: number }>>(
        Prisma.sql`SELECT (SELECT COUNT(*)::int FROM "pharmacy_pharmacist_review_items" i WHERE i."organizationId"=current_setting('app.current_organization_id',true) AND pharmacy_rx_review_pending(i."organizationId", i."id")) + (SELECT COUNT(*)::int FROM "pharmacy_register_incidents" r WHERE r."organizationId"=current_setting('app.current_organization_id',true) AND r."status"='OPEN') AS value`
      ),
      dimensional
        ? none
        : db.$queryRaw<Array<{ aging: number; rejected: number }>>(
            Prisma.sql`SELECT COUNT(*) FILTER (WHERE "status" IN ('QUEUED','SUBMITTING') AND "createdAt"<=CURRENT_TIMESTAMP-interval '15 minutes')::int AS aging, COUNT(*) FILTER (WHERE "status" IN ('REJECTED','DEAD'))::int AS rejected FROM "pharmacy_fiscal_documents" WHERE "branchId" IN (${branches}) AND "status" IN ('QUEUED','SUBMITTING','REJECTED','DEAD')`
          ),
    ]);
  const khataAgingMinor = dimensional
    ? null
    : dashboardAt
      ? await readKhataAgingMinor(db, filters.branchIds, DASHBOARD_KHATA_EVENT_LIMIT)
      : await readKhataAgingMinor(db, filters.branchIds);
  // DEV-729: the evaluator leaves a signal row (in any status) wherever it has run. A
  // branch with none has never been calculated, so a zero there is unknown, not "all fine".
  const signalHistory = await db.$queryRaw<Array<{ evaluatedBranches: number; ids?: string[] }>>(
    dashboardAt
      ? Prisma.sql`SELECT COUNT(*)::int AS "evaluatedBranches", array_agg(b.id) AS ids FROM (VALUES ${Prisma.join(filters.branchIds.map((id) => Prisma.sql`(${id}::text)`))}) b(id)
      WHERE EXISTS (SELECT 1 FROM pharmacy_stock_signals h WHERE h."organizationId"=current_setting('app.current_organization_id',true) AND h."branchId"=b.id)`
      : Prisma.sql`SELECT COUNT(DISTINCT h."branchId")::int AS "evaluatedBranches" FROM "pharmacy_stock_signals" h WHERE h."branchId" IN (${branches})`
  );
  const balances =
    ledger && dashboardAt && !dimensional
      ? await dashboardLedgerBalances(db, { ...ledger, branchIds: filters.branchIds }, dashboardAt)
      : { accountsPayableMinor: null, accountsReceivableMinor: null };
  const m = money[0]
    ? moneyCountsFromRow(money[0])
    : {
        salesMinor: 0,
        marginMinor: null,
        cashMinor: dimensional ? null : 0,
        refundsMinor: dimensional || !limited ? null : 0,
        cashVarianceMinor: null,
      };
  const s = stock.reduce(
    (sum, row) => ({ open: sum.open + row.open, recommended: sum.recommended + row.recommended }),
    { open: 0, recommended: 0 }
  );
  const counts = new Map(stock.map((row) => [row.branchId, row.open]));
  const evaluated = new Set(signalHistory[0]?.ids);
  // Stock signals and recommended orders are only a count once every selected
  // branch has been evaluated; before that a zero would read as "all fine".
  const everyBranchCalculated =
    (signalHistory[0]?.evaluatedBranches ?? 0) >= new Set(filters.branchIds).size;
  // The all-branches dashboard shows the count it does know and names the branches still to
  // calculate; an explicit report stays all-or-nothing, as its page has no place to name them.
  const signalsCalculated = everyBranchCalculated || Boolean(dashboardAt && evaluated.size > 0);
  const e = expiry[0] ?? { d30: 0, d60: 0, d90: 0, d180: 0, quarantine: 0 };
  return {
    filters,
    ...(dashboardAt
      ? {
          reorderByBranch: filters.branchIds.map((branchId) => ({
            branchId,
            count: evaluated.has(branchId) ? (counts.get(branchId) ?? 0) : null,
          })),
          signalsNotCalculatedBranchIds: [...new Set(filters.branchIds)].filter(
            (branchId) => !evaluated.has(branchId)
          ),
        }
      : {}),
    metricScopes: {
      safetyQueue: 'organization' as const,
      ...(restrictedSummary && {
        cashRefunds: {
          available: !!limited && !dimensional,
          coverage: !limited
            ? 'Unavailable · no assigned branch in this selection'
            : dimensional
              ? 'Unavailable with stock filters'
              : `Assigned branches only (${admitted.length} of ${filters.branchIds.length} selected)`,
          flags:
            limited && !dimensional
              ? pharmacyReportKpiFlags({
                  ...m,
                  salesMinor: refundSales ? safeMinor(money[0]?.refundSalesMinor) : m.salesMinor,
                })
              : {},
        },
      }),
    },
    freshness: {
      status: 'CURRENT' as const,
      asOf: at.toISOString(),
      source: 'transactional pharmacy ledgers',
    },
    metrics: {
      ...m,
      ...(!limited && { refundsMinor: null, cashVarianceMinor: null }),
      openStockSignals: signalsCalculated ? s.open : null,
      lostDemandEvents: lostDemand ? (lostDemand[0]?.value ?? 0) : null,
      recommendedOrders: signalsCalculated ? s.recommended : null,
      expiryValueMinor30: e.d30,
      expiryValueMinor60: e.d60,
      expiryValueMinor90: e.d90,
      expiryValueMinor180: e.d180,
      openRecalls: recalls,
      quarantineUnits: e.quarantine,
      openClaims: claims,
      openReceivingExceptions: receiving,
      pharmacistCoverage: coverage,
      safetyQueue: safety[0]?.value ?? 0,
      agingFiscalDocuments: fiscal ? (fiscal[0]?.aging ?? 0) : null,
      rejectedFiscalDocuments: fiscal ? (fiscal[0]?.rejected ?? 0) : null,
      ...balances,
      khataAgingMinor,
      deviceFiscalOfflineExceptions: null,
    },
  };
}

export function pharmacyReportCatalog() {
  return [
    {
      key: 'sales-margin',
      label: 'Sales and margin',
      metrics: ['salesMinor', 'marginMinor'],
      filters: ['branch', 'date', 'supplier', 'ingredient', 'batch'],
    },
    {
      key: 'inventory-expiry',
      label: 'Inventory and expiry',
      metrics: [
        'expiryValueMinor30',
        'expiryValueMinor60',
        'expiryValueMinor90',
        'expiryValueMinor180',
        'openStockSignals',
      ],
      filters: ['branch', 'supplier', 'ingredient', 'batch'],
    },
    {
      key: 'procurement-suppliers',
      label: 'Procurement and suppliers',
      metrics: ['recommendedOrders', 'openClaims', 'openReceivingExceptions'],
      filters: ['branch', 'date', 'supplier', 'ingredient', 'batch'],
    },
    {
      key: 'dispensing-safety',
      label: 'Dispensing and safety',
      metrics: ['safetyQueue', 'openRecalls', 'quarantineUnits'],
      filters: ['branch', 'date', 'ingredient', 'batch'],
    },
    {
      key: 'finance-compliance',
      label: 'Finance and compliance',
      metrics: ['cashMinor', 'cashVarianceMinor', 'refundsMinor', 'pharmacistCoverage'],
      filters: ['branch', 'date'],
    },
  ] as const;
}
