import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import type { PharmacyStockMovement } from '@/generated/prisma/client';
import { isAllBatches } from './drap-recall-lock';
import type { LedgerScope } from './stock-ledger';

/** Include old one-batch notice roots only when the original matched notice covers all batches. */
export async function openReceiptRecall(db: ScopedDb, organizationId: string, medicineId: string) {
  const candidates = await db.pharmacyDrapIngest.findMany({
    where: {
      organizationId,
      kind: 'RECALL',
      reviewStatus: 'CONFIRMED',
      matchStatus: 'MATCHED',
      matchDetails: { path: ['medicineId'], equals: medicineId },
      recallNotice: { organizationId, status: 'OPEN' },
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

/** Caller holds the medicine's receipt lock until commit.
 *
 * DEV-1070: while an all-batches recall is open, every batch that receives stock is recalled,
 * so neither its accepted nor its rejected units can be sold, released by the inventory
 * permission alone or made available by a count. An old one-batch notice root (an unnamed
 * recall confirmed when the medicine had one batch) covers the same later batches: only the
 * root's own batch is left to the notice. Reactivating such a batch needs the safety
 * permission once the notice is closed (`setManufacturingBatchState`).
 */
export async function recallForIncomingBatch(
  db: ScopedDb,
  organizationId: string,
  batch: { id: string; medicineId: string; state: string }
) {
  const ingest = await openReceiptRecall(db, organizationId, batch.medicineId);
  const recall = ingest?.recallNotice;
  // A medicine-wide notice names no batch; a one-batch root names only its own.
  if (recall && recall.batchId !== batch.id && batch.state !== 'RECALLED') {
    await db.pharmacyManufacturingBatch.updateMany({
      where: { organizationId, id: batch.id },
      data: { state: 'RECALLED', stateReason: recall.reason, stateChangedAt: new Date() },
    });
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
