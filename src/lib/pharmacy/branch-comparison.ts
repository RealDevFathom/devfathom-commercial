import { Prisma } from '@/generated/prisma/client';
import { ELIGIBLE_DEMAND_EVENT } from '@/lib/pharmacy/demand-event-eligibility';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { readPharmacyOwnerCommandCentre } from '@/lib/pharmacy/reports';
import {
  pharmacyBranchDayEndsField,
  pharmacyBusinessDay,
  pharmacyBusinessDayRange,
} from '@/lib/pharmacy/business-day';

export type PharmacyBranchComparisonInput = {
  /** DEV-958A: each branch's own day-end hours bound its days (midnight when absent). */
  branches: readonly { id: string; name: string; businessDayEndsAtHistory?: unknown }[];
  dashboardAt?: Date;
  /** Use selected dates for demand only; current-position reports keep their branch day. */
  dashboardDemandPeriod?: true;
  from: string;
  to: string;
  /** Workspace zone: demand-event timestamps are bounded by its midnights (UTC when absent). */
  timeZone?: string | null;
};

function safeDemandTotal(value: bigint): number {
  const total = Number(value);
  if (!Number.isSafeInteger(total))
    throw new RangeError('Report total exceeds supported precision.');
  return total;
}

/**
 * Owner-only branch comparison. Each branch is read independently because the khata ledger's
 * FORCE RLS policy requires a single active branch context. Lost demand is deliberately labelled
 * as an estimate and only sums values explicitly captured on POS unmet-demand events.
 */
export async function readPharmacyBranchComparison(
  db: ScopedDb,
  input: PharmacyBranchComparisonInput
) {
  const rows = [];
  for (const branch of input.branches) {
    // DEV-958A: each branch is read on its own business days.
    const clock = { timeZone: input.timeZone, dayEnd: branch.businessDayEndsAtHistory };
    const current = input.dashboardAt ? pharmacyBusinessDay(clock, input.dashboardAt) : null;
    const from = current ?? input.from,
      to = current ?? input.to;
    const eventWindow = pharmacyBusinessDayRange(
      input.dashboardAt && input.dashboardDemandPeriod ? input.from : from,
      input.dashboardAt && input.dashboardDemandPeriod ? input.to : to,
      clock
    );
    const report = await readPharmacyOwnerCommandCentre(db, {
      branchIds: [branch.id],
      from,
      to,
      timeZone: input.timeZone,
      ...pharmacyBranchDayEndsField([{ id: branch.id, dayEnd: branch.businessDayEndsAtHistory }]),
    });
    const [demand] = await db.$queryRaw<
      Array<{ events: bigint; estimatedValueMinor: bigint | null }>
    >(Prisma.sql`
      SELECT COUNT(*) AS events, SUM("estimatedValueMinor") AS "estimatedValueMinor"
      FROM pharmacy_unfulfilled_demand_events
      WHERE "organizationId" = current_setting('app.current_organization_id', true)
        AND "branchId" = ${branch.id}
        AND "createdAt" >= ${eventWindow.from}::timestamp
        AND "createdAt" < ${eventWindow.to}::timestamp
        AND ${ELIGIBLE_DEMAND_EVENT}`);
    rows.push({
      branchId: branch.id,
      branchName: branch.name,
      salesMinor: report.metrics.salesMinor,
      marginMinor: report.metrics.marginMinor,
      lostDemandEstimateMinor:
        demand.estimatedValueMinor === null ? null : safeDemandTotal(demand.estimatedValueMinor),
      lostDemandRecordedEvents: safeDemandTotal(demand.events),
      expiryAtRiskMinor: report.metrics.expiryValueMinor30,
      khataAgingMinor: report.metrics.khataAgingMinor,
    });
  }
  return {
    label: 'Estimate' as const,
    estimateMethod: 'Sum of non-null values recorded on explicit POS unmet-demand events.',
    estimateExclusions: ['events without a recorded value', 'searches without an explicit event'],
    filters: { from: input.from, to: input.to },
    rows,
  };
}
