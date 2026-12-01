import type { ScopedDb } from '@/lib/tenancy/scoped-db';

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
  const [scope] = await db.$queryRaw<Array<{ medicineId: string }>>`
    SELECT "matchDetails"->>'medicineId' AS "medicineId" FROM pharmacy_drap_ingests
    WHERE "organizationId" = ${organizationId} AND "recallNoticeId" = ${noticeId}
      AND kind = 'RECALL' AND "reviewStatus" = 'CONFIRMED'
      AND "matchDetails"->'batchesNamed' = 'false'::jsonb`;
  if (scope) await lockConfirmingDrapRecall(db, organizationId, scope.medicineId);
}
