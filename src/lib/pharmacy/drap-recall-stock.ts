import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import type { PharmacyStockMovement } from '@/generated/prisma/client';
import type { LedgerScope } from './stock-ledger';

/** Include old one-batch notice roots only when the original matched draft explicitly said all. */
export async function openReceiptRecall(db: ScopedDb, organizationId: string, medicineId: string) {
  return db.pharmacyDrapIngest.findFirst({
    where: {
      organizationId,
      kind: 'RECALL',
      reviewStatus: 'CONFIRMED',
      matchStatus: 'MATCHED',
      AND: [
        { matchDetails: { path: ['medicineId'], equals: medicineId } },
        { matchDetails: { path: ['batchesNamed'], equals: false } },
      ],
      recallNotice: { organizationId, status: 'OPEN' },
    },
    orderBy: [{ reviewedAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      recallNotice: { select: { id: true, medicineId: true, reference: true, reason: true } },
    },
  });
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
  const prefix = `drap:${ingestId}:${inventoryLotId}:${stockLocationId}`;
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
