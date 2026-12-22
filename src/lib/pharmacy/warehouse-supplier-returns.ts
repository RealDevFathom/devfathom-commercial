import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export type HeldReturnAuthorization = {
  id: string;
  inventoryLotId: string;
  stockLocationId: string;
  supplierId: string;
  quantityUnits: number;
  disposition: 'DAMAGED' | 'QUARANTINE';
};

export function normalizeSupplierName(name: string) {
  return name.replace(/\s+/g, '').toLowerCase();
}

/** Each reviewed decision authorizes one whole line against its original vendor
 * and held balance. Submitted lines still own their units until dispatch. */
export async function eligibleHeldSupplierReturns(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  lotIds?: string[]
): Promise<HeldReturnAuthorization[]> {
  if (lotIds?.length === 0) return [];
  type Candidate = Omit<HeldReturnAuthorization, 'supplierId'> & {
    supplierId: string | null;
    directName: string | null;
  };
  const candidates = await db.$queryRaw<Candidate[]>(Prisma.sql`
    WITH decisions AS (
      SELECT q.id, q."inventoryLotId", q."stockLocationId", q."createdAt", q."supplierReturnLineId",
        CASE WHEN q."sourceKey" LIKE 'damage:%' THEN 'DAMAGED' ELSE 'QUARANTINE' END AS disposition,
        CASE WHEN q."sourceKey" LIKE 'damage:%' THEN q."quantityUnits" ELSE q."quarantineUnits" END AS "quantityUnits"
      FROM pharmacy_warehouse_quality_incidents q
      WHERE q."organizationId" = ${scope.organizationId} AND q."branchId" = ${scope.branchId}
        AND q.status = 'RETURN'
        ${lotIds ? Prisma.sql`AND q."inventoryLotId" IN (${Prisma.join(lotIds)})` : Prisma.empty}
    ), outstanding AS (
      SELECT d.*, b."onHandUnits" - CASE WHEN d.disposition = 'QUARANTINE' THEN COALESCE((
          SELECT SUM(a."quantityUnits") FROM pharmacy_recall_quarantine_actions a
          WHERE a."organizationId" = b."organizationId" AND a."branchId" = b."branchId"
            AND a."inventoryLotId" = b."inventoryLotId" AND a."stockLocationId" = b."stockLocationId"
            AND a."reversedAt" IS NULL
        ), 0) ELSE 0 END AS "onHandUnits",
        SUM(d."quantityUnits") OVER (
          PARTITION BY d."inventoryLotId", d."stockLocationId", d.disposition
          ORDER BY (d."supplierReturnLineId" IS NULL), d."quantityUnits", d."createdAt", d.id
          ROWS UNBOUNDED PRECEDING
        ) AS allocated
      FROM decisions d
      JOIN pharmacy_stock_balances b ON b."organizationId" = ${scope.organizationId}
        AND b."branchId" = ${scope.branchId} AND b."inventoryLotId" = d."inventoryLotId"
        AND b."stockLocationId" = d."stockLocationId" AND b.disposition::text = d.disposition
      LEFT JOIN pharmacy_purchase_return_lines line ON line."organizationId" = b."organizationId"
        AND line."branchId" = b."branchId" AND line.id = d."supplierReturnLineId"
      LEFT JOIN pharmacy_purchase_returns doc ON doc."organizationId" = line."organizationId"
        AND doc."branchId" = line."branchId" AND doc.id = line."purchaseReturnId"
      WHERE d."quantityUnits" > 0 AND (d."supplierReturnLineId" IS NULL OR doc.status = 'SUBMITTED')
    ), origin_receipts AS (
      SELECT gl."inventoryLotId", MIN(gr."supplierId") AS "supplierId", COUNT(DISTINCT gr."supplierId") AS vendors
      FROM pharmacy_goods_receipt_lines gl
      JOIN pharmacy_goods_receipts gr ON gr."organizationId" = gl."organizationId"
        AND gr."branchId" = gl."branchId" AND gr.id = gl."goodsReceiptId"
      WHERE gl."organizationId" = ${scope.organizationId} AND gl."branchId" = ${scope.branchId}
        AND gl."inventoryLotId" IN (SELECT "inventoryLotId" FROM outstanding WHERE "supplierReturnLineId" IS NULL)
      GROUP BY gl."inventoryLotId"
    )
    SELECT o.id, o."inventoryLotId", o."stockLocationId", receipt."supplierId", o."quantityUnits", o.disposition,
      CASE WHEN receipt."inventoryLotId" IS NULL THEN lot."supplierName" END AS "directName"
    FROM outstanding o
    JOIN pharmacy_inventory_lots lot ON lot."organizationId" = ${scope.organizationId}
      AND lot."branchId" = ${scope.branchId} AND lot.id = o."inventoryLotId"
    -- The witnessed controlled register requires an outgoing AVAILABLE movement.
    JOIN pharmacy_manufacturing_batches batch ON batch."organizationId" = lot."organizationId"
      AND batch.id = lot."manufacturingBatchId"
    JOIN pharmacy_medicines med ON med."organizationId" = batch."organizationId"
      AND med.id = batch."medicineId" AND NOT med.controlled
    LEFT JOIN origin_receipts receipt ON receipt."inventoryLotId" = lot.id
    WHERE o."supplierReturnLineId" IS NULL AND o.allocated <= o."onHandUnits"
      AND (receipt."inventoryLotId" IS NULL OR receipt.vendors = 1)
    ORDER BY o."createdAt", o.id
  `);
  // Receipt IDs remain authoritative across renames. Resolve a direct ledger
  // name with exactly the same normalization as draft and submission checks,
  // and never guess between two suppliers with the same normalized name.
  const direct = new Map<string, string | null>();
  if (candidates.some((row) => row.directName)) {
    const vendors = await db.pharmacySupplier.findMany({
      where: { organizationId: scope.organizationId },
      select: { id: true, name: true },
    });
    for (const vendor of vendors) {
      const key = normalizeSupplierName(vendor.name);
      if (key) direct.set(key, direct.has(key) ? null : vendor.id);
    }
  }
  return candidates.flatMap(({ directName, supplierId, ...line }) => {
    const id = supplierId ?? (directName && direct.get(normalizeSupplierName(directName)));
    return id ? [{ ...line, supplierId: id }] : [];
  });
}
