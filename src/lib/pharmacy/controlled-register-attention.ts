import { Prisma } from '@/generated/prisma/client';

export type MissingControlledSale = {
  saleLineId: string;
  receiptNumber: number | null;
  completedAt: Date;
  productName: string;
};

/** The original sale can link to its register by stock allocation even without a saved Rx line. */
export function missingControlledSalesSql(branchId?: string) {
  return Prisma.sql`
    SELECT l.id AS "saleLineId", s."receiptNumber", s."completedAt", m."productName"
      FROM pharmacy_sale_lines l
      JOIN pharmacy_sales s ON (s."organizationId", s."branchId", s.id) = (l."organizationId", l."branchId", l."saleId")
      JOIN pharmacy_medicines m ON (m."organizationId", m.id) = (l."organizationId", l."medicineId")
     WHERE l."organizationId" = current_setting('app.current_organization_id', true)
       ${branchId === undefined ? Prisma.empty : Prisma.sql`AND l."branchId" = ${branchId}`}
       AND m.controlled AND s.status = 'COMPLETED' AND s."completedAt" IS NOT NULL
       AND l."prescriptionLineId" IS NULL
       AND NOT EXISTS (
         SELECT 1 FROM pharmacy_sale_line_allocations a
           JOIN pharmacy_controlled_register_entries r
             ON (r."organizationId", r."branchId", r."stockMovementId") = (a."organizationId", a."branchId", a."stockMovementId")
          WHERE (a."organizationId", a."branchId", a."saleLineId") = (l."organizationId", l."branchId", l.id)
            AND r."entryKind" = 'SALE'
       )
       AND NOT EXISTS (
         SELECT 1 FROM pharmacy_controlled_register_entries r
          WHERE (r."organizationId", r."branchId", r."lateSaleLineId") = (l."organizationId", l."branchId", l.id)
       )`;
}
