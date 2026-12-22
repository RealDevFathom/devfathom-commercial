import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import type { DrapRecallNotice } from './drap-monitoring';

/** Matched drafts predating the flag retain the original notice. */
export function isAllBatches(flag: unknown, recallPayload: unknown): boolean {
  if (flag !== undefined) return flag === false;
  const notice = recallPayload as Partial<DrapRecallNotice> | null;
  return (
    notice?.kind === 'RECALL' &&
    (notice.batchNumbersUnresolved === undefined || notice.batchNumbersUnresolved === false) &&
    (notice.batchNumbers === undefined ||
      (Array.isArray(notice.batchNumbers) && notice.batchNumbers.length === 0))
  );
}

const key = (org: string, medicine: string) => JSON.stringify(['drap-all-batches', org, medicine]);

/** Multiple receipts may post together. An all-batches decision waits for them to commit. */
export async function lockReceiptRecallScope(db: ScopedDb, org: string, medicine: string) {
  await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock_shared(hashtextextended(${key(org, medicine)}, 0))`;
}

export async function lockConfirmingDrapRecall(db: ScopedDb, org: string, medicine: string) {
  await db.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(hashtextextended(${key(org, medicine)}, 0))`;
}

/** The caller already holds recall authority, so the notice's identity is stable.
 * Take the receipt lock before reading quarantine actions or locking the notice row.
 * Manual and named recalls continue to use their existing closure protocol.
 */
export async function lockClosingDrapRecall(
  db: ScopedDb,
  organizationId: string,
  noticeId: string
) {
  const [scope] = await db.$queryRaw<
    Array<{
      details: { medicineId: string; batchesNamed?: unknown };
      payload: unknown;
    }>
  >`
    SELECT "matchDetails" AS details, "recallPayload" AS payload FROM pharmacy_drap_ingests
    WHERE "organizationId" = ${organizationId} AND "recallNoticeId" = ${noticeId}
      AND kind = 'RECALL' AND "reviewStatus" = 'CONFIRMED' AND "matchStatus" = 'MATCHED'`;
  if (scope?.details?.medicineId && isAllBatches(scope.details.batchesNamed, scope.payload))
    await lockConfirmingDrapRecall(db, organizationId, scope.details.medicineId);
}
