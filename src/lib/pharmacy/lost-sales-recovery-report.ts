import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  LOST_SALES_RECOVERY_DEFINITIONS,
  readBackInStockPolicy,
  summarizeLostSalesRecovery,
  type LostSalesRecoveryRow,
} from './back-in-stock';
import { validateMarketingReportFilters } from './marketing-report';
import { pharmacyBranchDayWindows, type PharmacyBranchDayEnds } from './business-day';
import { pharmacyBranchWindowWhere } from './business-day-sql';

/** Upper bound on demand events read for one report; a larger scope is reported as truncated. */
export const LOST_SALES_RECOVERY_EVENT_LIMIT = 20_000;

/** Attribute linked lines before applying the report dates so adjacent reports agree. */
async function readRecoveryValues(
  db: ScopedDb,
  organizationId: string,
  branchIds: string[],
  lineIds: string[],
  visibleIds: Set<string>
) {
  const values = new Map<string, number>();
  if (!lineIds.length) return values;

  const oldest = await db.unfulfilledDemandEvent.findMany({
    where: { organizationId, branchId: { in: branchIds }, recoveredSaleLineId: { in: lineIds } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    distinct: ['branchId', 'recoveredSaleLineId'],
    select: { id: true, branchId: true, recoveredSaleLineId: true, createdAt: true },
  });
  const claims = oldest.filter((event) => visibleIds.has(event.id) && event.recoveredSaleLineId);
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
    const line = byId.get(claim.recoveredSaleLineId!);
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

/**
 * The picked dates are the organisation's days (inclusive): demand is read from the start of
 * `from` to the start of the day after `to`, both on the organisation's clock. For a UTC
 * organisation (or none) this is exactly the UTC-day window the shared validator returns.
 */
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
    db.unfulfilledDemandEvent.findMany({
      where: {
        organizationId,
        branchId: { in: filters.branchIds },
        ...pharmacyBranchWindowWhere(windows, 'createdAt'),
      },
      select: {
        id: true,
        branchId: true,
        requestedMedicineId: true,
        estimatedValueMinor: true,
        recoveredSaleLineId: true,
        medicine: {
          select: { strengths: { select: { ingredient: { select: { name: true } } } } },
        },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      take: LOST_SALES_RECOVERY_EVENT_LIMIT + 1,
    }),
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
  const [recoveryValues, receipts] = await Promise.all([
    readRecoveryValues(
      db,
      organizationId,
      filters.branchIds,
      lineIds,
      new Set(scoped.map((event) => event.id))
    ),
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
  const rows: LostSalesRecoveryRow[] = scoped.map((event) => ({
    branchId: event.branchId,
    branchName: branchName.get(event.branchId) ?? 'Unknown branch',
    salts: event.medicine?.strengths.map((strength) => strength.ingredient.name) ?? [],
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
