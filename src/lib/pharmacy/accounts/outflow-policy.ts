import { Prisma, type PharmacyBookkeepingKind } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { BookkeepingScope } from '../bookkeeping';
import { pharmacyBranchDayWindows, pharmacyBusinessDay } from '../business-day';
import { TRPCError } from '@trpc/server';

export const outflowKinds = [
  'SUPPLIER_PAYMENT',
  'VOUCHER',
  'CHEQUE',
  'EXPENSE',
  'PETTY_CASH',
] as const;
export function isPaymentOutflow(kind: PharmacyBookkeepingKind) {
  return outflowKinds.some((outflow) => outflow === kind);
}

// PostgreSQL 16 regexes have POSIX punctuation but no Unicode General_Category escape.
// These are the Unicode Cf ranges, including supplementary-plane format characters.
const payeeSeparators = String.raw`[[:punct:][:space:][:cntrl:]\u00ad\u0600-\u0605\u061c\u06dd\u070f\u0890-\u0891\u08e2\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff\ufff9-\ufffb\U000110bd\U000110cd\U00013430-\U0001343f\U0001bca0-\U0001bca3\U0001d173-\U0001d17a\U000e0001\U000e0020-\U000e007f]+`;
function normalized(text: Prisma.Sql) {
  return Prisma.sql`lower(regexp_replace(normalize(coalesce(${text}, ''), NFKC) COLLATE "und-x-icu", ${payeeSeparators}, '', 'g'))`;
}

// These entry points take a payee name. Snapshot the tenant's supplier ID when the name identifies one supplier.
export async function identifyOutflowSupplier(
  db: ScopedDb,
  organizationId: string,
  name: string | null | undefined
) {
  if (!name?.trim()) return null;
  const matches = await db.$queryRaw<{ id: string }[]>(Prisma.sql`SELECT id FROM pharmacy_suppliers
    WHERE "organizationId"=${organizationId} AND ${normalized(Prisma.sql`name`)}=${normalized(Prisma.sql`${name}::text`)} LIMIT 2`);
  return matches.length === 1 ? matches[0].id : null;
}

export type OutflowPosting = { postedAt: Date; supplierId: string | null };

export type OutflowAmount = {
  amountMinor: number;
  kind: PharmacyBookkeepingKind;
  recordedBy: string;
  currency: string;
  counterpartyName: string | null;
  outflowSupplierId: string | null;
};

export async function outflowPolicy(db: ScopedDb, scope: BookkeepingScope, payment: OutflowAmount) {
  const [business] = await db.$queryRaw<
    {
      limitMinor: number | null;
      pettyCashAllowanceMinor: number;
      currency: string;
      timezone: string;
    }[]
  >`
    SELECT "supplierPaymentApprovalLimitMinor" AS "limitMinor", "pettyCashAllowanceMinor", currency, timezone
    FROM organizations WHERE id=${scope.organizationId} FOR SHARE`;
  if (!business)
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Business payment settings are unavailable.',
    });
  const checkAllowance =
    scope.actorId === payment.recordedBy &&
    (payment.kind === 'EXPENSE' || payment.kind === 'PETTY_CASH') &&
    payment.amountMinor <= business.pettyCashAllowanceMinor &&
    payment.currency === business.currency.trim().toUpperCase();
  if (business.limitMinor === null && !checkAllowance)
    return { ...business, withinAllowance: false, aboveLimit: false, postedAt: new Date() };
  // Both AP and direct postings hold their branch ledger lock before this cross-branch policy lock.
  await db.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'pharmacy-outflows:' + scope.organizationId}, 0))::text`;
  const branches = await db.pharmacyBranch.findMany({
    where: { organizationId: scope.organizationId },
    select: { id: true, businessDayEndsAtHistory: true },
  });
  const dayEnds = Object.fromEntries(branches.map((b) => [b.id, b.businessDayEndsAtHistory]));
  const clock = { timeZone: business.timezone, dayEnd: dayEnds[scope.branchId] };
  const postedAt = new Date();
  const day = pharmacyBusinessDay(clock, postedAt);
  const windows = pharmacyBranchDayWindows(
    day,
    day,
    branches.map((b) => b.id),
    { timeZone: business.timezone, dayEnds }
  );
  if (!windows.length) throw new TRPCError({ code: 'NOT_FOUND' });
  let withinAllowance = false;
  if (checkAllowance) {
    const window = windows.find((w) => w.branchIds.includes(scope.branchId));
    if (!window) throw new TRPCError({ code: 'NOT_FOUND' });
    const [priorOwn] = await db.$queryRaw<
      { total: bigint }[]
    >`SELECT COALESCE(SUM(t."amountMinor"),0) AS total
      FROM pharmacy_bookkeeping_transactions t JOIN finance_journal_entries j ON j.id=t."journalEntryId" AND j."organizationId"=t."organizationId" AND j."branchId"=t."branchId"
      WHERE t."organizationId"=${scope.organizationId} AND t."branchId"=${scope.branchId}
      AND t."createdByUserId"=${scope.actorId} AND j."actorId"=t."createdByUserId"
      AND t.kind IN ('EXPENSE','PETTY_CASH') AND t.currency::text=${payment.currency}
      AND t."postedAt">=${window.from} AND t."postedAt"<${window.to}`;
    withinAllowance =
      priorOwn.total + BigInt(payment.amountMinor) <= BigInt(business.pettyCashAllowanceMinor);
  }
  if (business.limitMinor === null)
    return { ...business, withinAllowance, aboveLimit: false, postedAt };
  const [prior] = await db.$queryRaw<
    { total: bigint }[]
  >`SELECT COALESCE(SUM("amountMinor"),0) AS total
    FROM pharmacy_bookkeeping_transactions WHERE "organizationId"=${scope.organizationId}
    AND kind::text IN (${Prisma.join(outflowKinds)}) AND currency::text=${payment.currency}
    AND (${Prisma.join(
      windows.map(
        (w) =>
          Prisma.sql`("branchId" IN (${Prisma.join(w.branchIds)}) AND "postedAt" >= ${w.from} AND "postedAt" < ${w.to})`
      ),
      ' OR '
    )})
    AND ${
      payment.outflowSupplierId !== null
        ? Prisma.sql`"outflowSupplierId"=${payment.outflowSupplierId}`
        : Prisma.sql`"outflowSupplierId" IS NULL AND ${normalized(Prisma.sql`"counterpartyName"`)} = ${normalized(Prisma.sql`${payment.counterpartyName}::text`)}`
    }`;
  return {
    ...business,
    withinAllowance,
    postedAt,
    aboveLimit: prior.total + BigInt(payment.amountMinor) > BigInt(business.limitMinor),
  };
}
