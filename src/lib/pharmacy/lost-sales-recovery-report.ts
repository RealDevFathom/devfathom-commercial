import 'server-only';

import { Prisma, type UnfulfilledDemandEvent } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  LOST_SALES_RECOVERY_DEFINITIONS,
  readBackInStockPolicy,
  summarizeLostSalesRecovery,
  type LostSalesRecoveryRow,
} from './back-in-stock';
import { validateMarketingReportFilters } from './marketing-report';
import { pharmacyBranchDayWindows, type PharmacyBranchDayEnds } from './business-day';
import { pharmacyBranchWindowSql } from './business-day-sql';
import { ELIGIBLE_DEMAND_EVENT } from './demand-event-eligibility';

/** Upper bound on demand events read for one report; a larger scope is reported as truncated. */
export const LOST_SALES_RECOVERY_EVENT_LIMIT = 20_000;

type RecoveryEvent = Pick<
  UnfulfilledDemandEvent,
  'id' | 'branchId' | 'requestedMedicineId' | 'estimatedValueMinor' | 'recoveredSaleLineId'
>;

type RecoveryClaim = Pick<UnfulfilledDemandEvent, 'id' | 'branchId' | 'createdAt'> & {
  recoveredSaleLineId: string;
};

/** Find the oldest eligible ask across all dates so adjacent reports agree on who gets credit. */
async function readRecoveryValues(
  db: ScopedDb,
  organizationId: string,
  branchIds: string[],
  lineIds: string[],
  visibleIds: Set<string>
) {
  const values = new Map<string, number>();
  if (!lineIds.length) return values;

  const oldest = await db.$queryRaw<RecoveryClaim[]>(Prisma.sql`
    SELECT DISTINCT ON ("branchId", "recoveredSaleLineId")
      id, "branchId", "recoveredSaleLineId", "createdAt"
    FROM "pharmacy_unfulfilled_demand_events"
    WHERE "organizationId" = ${organizationId} AND "branchId" IN (${Prisma.join(branchIds)})
      AND "recoveredSaleLineId" IN (${Prisma.join(lineIds)})
      AND ${ELIGIBLE_DEMAND_EVENT}
    ORDER BY "branchId", "recoveredSaleLineId", "createdAt", id
  `);
  const claims = oldest.filter((event) => visibleIds.has(event.id));
  if (!claims.length) return values;

  const lines = await db.$queryRaw<
    {
      id: string;
      branchId: string;
      grossMinor: number;
      discountMinor: number;
      completedAt: Date | null;
    }[]
  >(Prisma.sql`
    SELECT l.id, l."branchId", l."grossMinor", l."discountMinor", s."completedAt"
    FROM pharmacy_sale_lines l
    JOIN pharmacy_sales s ON s."organizationId" = l."organizationId"
      AND s."branchId" = l."branchId" AND s.id = l."saleId"
    WHERE l."organizationId" = ${organizationId} AND l."branchId" IN (${Prisma.join(branchIds)})
      AND l.id IN (${Prisma.join(lineIds)}) AND s.status = 'COMPLETED'
  `);
  const byId = new Map(lines.map((line) => [line.id, line]));
  for (const claim of claims) {
    const line = byId.get(claim.recoveredSaleLineId);
    if (
      line?.branchId === claim.branchId &&
      line.completedAt &&
      line.completedAt > claim.createdAt
    ) {
      values.set(claim.id, line.grossMinor - line.discountMinor);
    }
  }
  return values;
}

/** Count eligible requests on each selected branch's business days, inclusive. */
export async function readLostSalesRecovery(
  db: ScopedDb,
  organizationId: string,
  filters: {
    branchIds: string[];
    from: string;
    to: string;
    /** DEV-958A: each branch's own day-end history; a branch not listed is on midnight. */
    dayEnds?: PharmacyBranchDayEnds;
  },
  timeZone?: string | null
) {
  validateMarketingReportFilters(filters);
  // DEV-958A: each branch's demand on its own business days; across branches, their sum.
  const windows = pharmacyBranchDayWindows(filters.from, filters.to, filters.branchIds, {
    timeZone,
    dayEnds: filters.dayEnds,
  });
  const [branches, events] = await Promise.all([
    db.pharmacyBranch.findMany({
      where: { organizationId, id: { in: filters.branchIds } },
      select: { id: true, name: true },
    }),
    db.$queryRaw<RecoveryEvent[]>(Prisma.sql`
      SELECT id, "branchId", "requestedMedicineId", "estimatedValueMinor", "recoveredSaleLineId"
      FROM "pharmacy_unfulfilled_demand_events"
      WHERE "organizationId" = ${organizationId} AND "branchId" IN (${Prisma.join(filters.branchIds)})
        AND ${pharmacyBranchWindowSql(windows, Prisma.sql`"branchId"`, Prisma.sql`"createdAt"`)}
        AND ${ELIGIBLE_DEMAND_EVENT}
      ORDER BY "createdAt", id
      LIMIT ${LOST_SALES_RECOVERY_EVENT_LIMIT + 1}
    `),
  ]);
  const truncated = events.length > LOST_SALES_RECOVERY_EVENT_LIMIT;
  const scoped = events.slice(0, LOST_SALES_RECOVERY_EVENT_LIMIT);
  const lineIds = [
    ...new Set(
      scoped.flatMap((event) => (event.recoveredSaleLineId ? [event.recoveredSaleLineId] : []))
    ),
  ];
  const medicineIds = [
    ...new Set(
      scoped.flatMap((event) => (event.requestedMedicineId ? [event.requestedMedicineId] : []))
    ),
  ];
  const [recoveryValues, medicines, receipts] = await Promise.all([
    readRecoveryValues(
      db,
      organizationId,
      filters.branchIds,
      lineIds,
      new Set(scoped.map((event) => event.id))
    ),
    medicineIds.length
      ? db.medicine.findMany({
          where: { organizationId, id: { in: medicineIds } },
          select: {
            id: true,
            strengths: { select: { ingredient: { select: { name: true } } } },
          },
        })
      : [],
    medicineIds.length
      ? db.pharmacyGoodsReceiptLine.findMany({
          where: {
            organizationId,
            branchId: { in: filters.branchIds },
            medicineId: { in: medicineIds },
            goodsReceipt: { status: 'POSTED' },
          },
          select: {
            branchId: true,
            medicineId: true,
            goodsReceipt: { select: { postedAt: true, supplier: { select: { name: true } } } },
          },
        })
      : [],
  ]);
  const distributor = new Map<string, { at: number; name: string }>();
  for (const receipt of receipts) {
    const key = `${receipt.branchId}:${receipt.medicineId}`;
    const at = receipt.goodsReceipt.postedAt?.getTime() ?? 0;
    const current = distributor.get(key);
    if (
      !current ||
      at > current.at ||
      (at === current.at && receipt.goodsReceipt.supplier.name < current.name)
    )
      distributor.set(key, { at, name: receipt.goodsReceipt.supplier.name });
  }
  const branchName = new Map(branches.map((branch) => [branch.id, branch.name]));
  const saltsByMedicine = new Map(
    medicines.map((medicine) => [
      medicine.id,
      medicine.strengths.map((strength) => strength.ingredient.name),
    ])
  );
  const rows: LostSalesRecoveryRow[] = scoped.map((event) => ({
    branchId: event.branchId,
    branchName: branchName.get(event.branchId) ?? 'Unknown branch',
    salts: event.requestedMedicineId ? (saltsByMedicine.get(event.requestedMedicineId) ?? []) : [],
    distributor: event.requestedMedicineId
      ? (distributor.get(`${event.branchId}:${event.requestedMedicineId}`)?.name ?? null)
      : null,
    estimatedLostMinor: event.estimatedValueMinor,
    recoveredMinor: recoveryValues.get(event.id) ?? 0,
  }));
  const policy = readBackInStockPolicy();
  return {
    estimated: true as const,
    period: { from: filters.from, to: filters.to },
    policy,
    truncated,
    definitions: LOST_SALES_RECOVERY_DEFINITIONS,
    ...summarizeLostSalesRecovery(rows),
  };
}
