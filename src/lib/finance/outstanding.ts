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
       AND i.total > COALESCE(p.paid, 0)
     GROUP BY i.currency
     ORDER BY i.currency
  `);
}

/** Compare the balance in the same write for a manual flag or an overdue sweep.
 * A sent invoice can be fully covered after a discount, even with a positive total. */
export function flagOutstandingOverdue(
  db: { $executeRaw(query: Prisma.Sql): Promise<number> },
  scope: { invoiceId: string } | { before: Date }
) {
  const filter =
    'invoiceId' in scope
      ? Prisma.sql`i.id = ${scope.invoiceId}`
      : Prisma.sql`i."dueDate" < ${scope.before}`;
  return db.$executeRaw(Prisma.sql`
    UPDATE invoices AS i SET status = 'OVERDUE', "updatedAt" = CURRENT_TIMESTAMP
     WHERE i.status = 'SENT'
       AND ${filter}
       AND i.total > COALESCE((
         SELECT SUM(p.amount) FROM payments AS p WHERE p."invoiceId" = i.id
       ), 0)
  `);
}
