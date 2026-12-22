import 'server-only';

import { Prisma, type PlatformRole } from '@/generated/prisma/client';
import { canReadPlatformRoute } from '@/lib/platform/read-policy';
import { PlatformSecurityError } from '@/lib/platform/security';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export const PAID_REVIEW_BATCH_SIZE = 50;

type PaidReviewCursor = { dueAt: Date; id: string };
type ReviewDb = Pick<ScopedDb, '$queryRaw'> & {
  platformInvoice: Pick<ScopedDb['platformInvoice'], 'findMany'>;
};

export function decodePaidReviewCursor(value: string): PaidReviewCursor {
  if (/^[A-Za-z0-9_-]{1,1536}$/.test(value)) {
    try {
      const cursor: unknown = JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
      if (!Array.isArray(cursor) || cursor.length !== 2) {
        throw new Error('Unexpected cursor shape.');
      }
      const [due, id] = cursor;
      if (typeof due === 'string' && typeof id === 'string' && id.length > 0 && id.length <= 256) {
        const dueAt = new Date(due);
        if (dueAt.toISOString() === due) return { dueAt, id };
      }
    } catch {
      // The page shows scoped invalid-link copy without echoing the cursor.
    }
  }
  throw new Error('Invalid Paid invoice review cursor.');
}

function encodeCursor({ dueAt, id }: PaidReviewCursor) {
  return Buffer.from(JSON.stringify([dueAt.toISOString(), id])).toString('base64url');
}

type PaidReviewRow = {
  number: string;
  organization: string;
  currency: string;
  total: Prisma.Decimal;
  sameCurrencySettlement: Prisma.Decimal;
  dueAt: Date;
  auditEvidence: 'manual-paid-recorded' | 'not-established' | 'unavailable';
};

/** Read both queries in one platform-scoped snapshot. No rows are changed. */
export async function readHistoricalPaidReview(
  db: ReviewDb,
  role: PlatformRole,
  before?: PaidReviewCursor
) {
  if (!canReadPlatformRoute(role, '/platform/commercial')) {
    throw new PlatformSecurityError('You do not have permission to view Commercial.', 403);
  }

  // Bound work by Paid invoices examined, not findings returned. A batch with
  // no findings can still have older invoices to inspect.
  const candidates = await db.platformInvoice.findMany({
    where: {
      status: 'PAID',
      ...(before && {
        OR: [{ dueAt: { lt: before.dueAt } }, { dueAt: before.dueAt, id: { lt: before.id } }],
      }),
    },
    select: { id: true, dueAt: true },
    orderBy: [{ dueAt: 'desc' }, { id: 'desc' }],
    take: PAID_REVIEW_BATCH_SIZE + 1,
  });
  const batch = candidates.slice(0, PAID_REVIEW_BATCH_SIZE);
  const nextCursor = candidates.length > batch.length ? encodeCursor(batch.at(-1)!) : null;
  const auditVisible = canReadPlatformRoute(role, '/platform/audit');
  if (!batch.length) {
    return { rows: [] as PaidReviewRow[], examined: 0, nextCursor, auditVisible };
  }

  // Commercial access does not imply Audit ledger access. Even for an audit
  // reader, this proves only a recorded manual Paid action, not who approved it.
  // Match the invoice's current paidAt so a stale manual action cannot mask a
  // later payment-derived Paid state. The audit payload serializes UTC ISO dates.
  const auditEvidence = auditVisible
    ? Prisma.sql`CASE WHEN EXISTS (
        SELECT 1 FROM platform_audit_logs a
        WHERE a."organizationId" = i."organizationId"
          AND a.action = 'commercial.invoice.status'
          AND a."targetType" = 'PlatformInvoice' AND a."targetId" = i.id
          AND a.success AND NULLIF(btrim(a.reason), '') IS NOT NULL
          AND a."after" ->> 'id' = i.id
          AND a."after" ->> 'organizationId' = i."organizationId"
          AND a."after" ->> 'status' = 'PAID'
          AND a."after" ->> 'paidAt' = to_char(i."paidAt", 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
      ) THEN 'manual-paid-recorded' ELSE 'not-established' END`
    : Prisma.sql`'unavailable'`;

  const rows = await db.$queryRaw<PaidReviewRow[]>`
    SELECT i.number, o."displayName" AS organization, i.currency, i.total, i."dueAt",
      recorded.settlement AS "sameCurrencySettlement", ${auditEvidence} AS "auditEvidence"
    FROM platform_invoices i
    JOIN organizations o ON o.id = i."organizationId"
    CROSS JOIN LATERAL (
      SELECT COALESCE(SUM(p.amount) FILTER (WHERE p.currency = i.currency), 0) AS settlement,
        bool_or(p.currency <> i.currency) AS mismatch
      FROM platform_payments p
      WHERE p."invoiceId" = i.id AND p."organizationId" = i."organizationId"
        AND p.status = 'SUCCEEDED'
    ) recorded
    WHERE i.id IN (${Prisma.join(batch.map(({ id }) => id))}) AND i.status = 'PAID'
      AND recorded.mismatch AND recorded.settlement < i.total
    ORDER BY i."dueAt" DESC, i.id DESC
  `;

  return { rows, examined: batch.length, nextCursor, auditVisible };
}
