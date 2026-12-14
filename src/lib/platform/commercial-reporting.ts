import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export async function readActiveContractValues(db: ScopedDb, excludeDemos = false) {
  const groups = await db.platformContract.groupBy({
    by: ['currency'],
    where: {
      status: 'ACTIVE',
      ...(excludeDemos && { organization: { isDemo: false } }),
    },
    _sum: { value: true },
    _count: { _all: true },
    orderBy: { currency: 'asc' },
  });
  return groups.map(({ currency, _sum, _count }) => ({
    currency,
    amount: _sum.value ?? new Prisma.Decimal(0),
    count: _count._all,
  }));
}

// Keep the row and summary on the same calculation, independently of the
// recent-payments and invoice display limits. PostgreSQL retains exact cents.
function collectibleInvoices(scope: Prisma.Sql) {
  return Prisma.sql`
    SELECT i.id, i.currency, GREATEST(i.total - COALESCE(SUM(p.amount), 0), 0) AS amount
    FROM platform_invoices i
    LEFT JOIN platform_payments p
      ON p."invoiceId" = i.id
      AND p."organizationId" = i."organizationId"
      AND p.status = 'SUCCEEDED'
      AND p.currency = i.currency
    WHERE i.status IN ('ISSUED', 'PARTIALLY_PAID', 'OVERDUE')
      AND ${scope}
    GROUP BY i.id
  `;
}

type CurrencyTotal = { currency: string; amount: Prisma.Decimal; count: number };

export function readReceivables(db: ScopedDb, collectionQueueOnly = false) {
  const scope = collectionQueueOnly
    ? Prisma.sql`i.status IN ('PARTIALLY_PAID', 'OVERDUE') AND EXISTS (
        SELECT 1 FROM organizations o WHERE o.id = i."organizationId" AND NOT o."isDemo"
      )`
    : Prisma.sql`TRUE`;
  return db.$queryRaw<CurrencyTotal[]>`
    SELECT currency, SUM(amount) AS amount, COUNT(*)::integer AS count
    FROM (${collectibleInvoices(scope)}) invoices
    WHERE amount > 0
    GROUP BY currency
    ORDER BY currency
  `;
}

export async function readInvoiceBalances(db: ScopedDb, invoiceIds: string[]) {
  if (invoiceIds.length === 0) return new Map<string, Prisma.Decimal>();
  const rows = await db.$queryRaw<{ id: string; amount: Prisma.Decimal }[]>(
    collectibleInvoices(Prisma.sql`i.id IN (${Prisma.join(invoiceIds)})`)
  );
  return new Map(rows.map(({ id, amount }) => [id, amount]));
}
