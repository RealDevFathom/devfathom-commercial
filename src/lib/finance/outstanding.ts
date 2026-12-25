import { Prisma } from '@/generated/prisma/client';

type OutstandingInvoiceGroup = {
  currency: string;
  amount: unknown;
  count: bigint | number;
};

export function getOutstandingInvoiceGroups(db: { $queryRaw<T>(query: Prisma.Sql): Promise<T> }) {
  return db.$queryRaw<OutstandingInvoiceGroup[]>(Prisma.sql`
    SELECT i.currency::text AS currency,
           SUM(GREATEST(i.total - COALESCE(p.paid, 0), 0)) AS amount,
           COUNT(*) AS count
      FROM invoices AS i
      LEFT JOIN (
        SELECT "invoiceId", SUM(amount) AS paid
          FROM payments
         GROUP BY "invoiceId"
      ) AS p ON p."invoiceId" = i.id
     WHERE i.status IN ('SENT', 'OVERDUE')
     GROUP BY i.currency
     ORDER BY i.currency
  `);
}
