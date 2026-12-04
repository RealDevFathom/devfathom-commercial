import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import type { PharmacyStockMovement } from '@/generated/prisma/client';
import { releaseCounterQuotasForSafety } from './counter-stock-holds';
import { isAllBatches } from './drap-recall-lock';
import type { LedgerScope } from './stock-ledger';

/** Include old one-batch notice roots only when the original matched notice covers all batches.
 * `exceptNoticeId` leaves out the notice a caller is closing or reversing.
 */
export async function openReceiptRecall(
  db: ScopedDb,
  organizationId: string,
  medicineId: string,
  exceptNoticeId?: string
) {
  const candidates = await db.pharmacyDrapIngest.findMany({
    where: {
      organizationId,
      kind: 'RECALL',
      reviewStatus: 'CONFIRMED',
      matchStatus: 'MATCHED',
      matchDetails: { path: ['medicineId'], equals: medicineId },
      recallNotice: {
        organizationId,
        status: 'OPEN',
        ...(exceptNoticeId ? { id: { not: exceptNoticeId } } : {}),
      },
    },
    orderBy: [{ reviewedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      matchDetails: true,
      recallPayload: true,
      recallNotice: {
        select: { id: true, batchId: true, medicineId: true, reference: true, reason: true },
      },
    },
  });
  return (
    candidates.find(({ matchDetails, recallPayload }) =>
      isAllBatches((matchDetails as { batchesNamed?: unknown })?.batchesNamed, recallPayload)
    ) ?? null
  );
}

/**
 * DEV-1070: whether an open recall other than `exceptNoticeId` covers every batch of this
 * medicine: a medicine-wide notice, or an all-batches DRAP notice in any form, including an
 * old one-batch notice root (its batchId is the medicine's first batch and its medicineId is
 * NULL). No recall closure, reversal or reactivation may make a batch of such a medicine
 * ACTIVE: closing, reversing and reactivating all ask this one question.
 */
export async function medicineHasOpenAllBatchesRecall(
  db: ScopedDb,
  organizationId: string,
  medicineId: string,
  exceptNoticeId?: string
) {
  const medicineWide = await db.pharmacyRecallNotice.count({
    where: {
      organizationId,
      status: 'OPEN',
      medicineId,
      ...(exceptNoticeId ? { id: { not: exceptNoticeId } } : {}),
    },
  });
  return (
    medicineWide > 0 ||
    (await openReceiptRecall(db, organizationId, medicineId, exceptNoticeId)) !== null
  );
}

/** Caller holds the medicine's receipt lock until commit.
 *
 * DEV-1070: while an all-batches recall is open (a regulator's, or a medicine-wide recall
 * opened by hand), every batch that receives stock is recalled,
 * so neither its accepted nor its rejected units can be sold, released by the inventory
 * permission alone or made available by a count. An old one-batch notice root (an unnamed
 * recall confirmed when the medicine had one batch) covers the same later batches: only the
 * root's own batch is left to the notice. Reactivating such a batch needs the safety
 * permission once the notice is closed (`setManufacturingBatchState`).
 *
 * A batch already on sale (received before this rule) may have stock on other shelves with
 * offline counter quotas. Recalling it here revokes them, as an explicit recall does.
 */
export async function recallForIncomingBatch(
  db: ScopedDb,
  scope: { organizationId: string; actorId: string | null },
  batch: { id: string; medicineId: string; state: string }
) {
  const { organizationId } = scope;
  const ingest = await openReceiptRecall(db, organizationId, batch.medicineId);
  // A medicine-wide recall a safety user opened by hand covers a later batch the same way.
  // It has no DRAP draft, so it recalls the batch without a recall hold on the units. A
  // DRAP notice that named its batches has a draft and keeps to the batches it named.
  const recall =
    ingest?.recallNotice ??
    (await db.pharmacyRecallNotice.findFirst({
      where: {
        organizationId,
        status: 'OPEN',
        medicineId: batch.medicineId,
        drapIngest: { is: null },
      },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { id: true, batchId: true, reason: true },
    }));
  // A medicine-wide notice names no batch; a one-batch root names only its own.
  if (recall && recall.batchId !== batch.id && batch.state !== 'RECALLED') {
    await db.pharmacyManufacturingBatch.updateMany({
      where: { organizationId, id: batch.id },
      data: { state: 'RECALLED', stateReason: recall.reason, stateChangedAt: new Date() },
    });
    // DEV-957: no counter may keep selling a recalled batch offline; its quotas go now.
    await releaseCounterQuotasForSafety(db, scope, { batchIds: [batch.id] }, 'RECALL');
  }
  return ingest;
}

/** The newly posted lot is private to this transaction. Move the exact opening
 * movement so reversal restores its original receiving disposition and packing.
 * Rejected units have their own movement and inventory hold.
 */
export async function holdReceivedDrapUnits(
  db: ScopedDb,
  scope: LedgerScope,
  ingestId: string,
  recall: { id: string; reference: string; reason: string },
  receipt: PharmacyStockMovement
) {
  const { inventoryLotId, stockLocationId, quantityUnits, sealedPackDelta, looseUnitDelta } =
    receipt;
  const origin = receipt.kind === 'OPENING' ? 'drap-opening' : 'drap';
  const prefix = `${origin}:${ingestId}:${inventoryLotId}:${stockLocationId}`;
  const common = {
    ...scope,
    inventoryLotId,
    stockLocationId,
    kind: 'ADJUSTMENT' as const,
    reason: `DRAP recall ${recall.reference}: ${recall.reason}`,
  };
  const removed = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      disposition: receipt.disposition,
      quantityUnits: -quantityUnits,
      sealedPackDelta: -sealedPackDelta,
      looseUnitDelta: -looseUnitDelta,
      idempotencyKey: `${prefix}:out`,
    },
  });
  const held = await db.pharmacyStockMovement.create({
    data: {
      ...common,
      disposition: 'QUARANTINE',
      quantityUnits,
      sealedPackDelta,
      looseUnitDelta,
      idempotencyKey: `${prefix}:in`,
    },
  });
  await db.pharmacyRecallQuarantineAction.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ingestId,
      recallNoticeId: recall.id,
      inventoryLotId,
      stockLocationId,
      quantityUnits,
      removedMovementId: removed.id,
      heldMovementId: held.id,
    },
  });
}
