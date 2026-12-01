import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { quarantinePart } from './inventory-operations';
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

export async function holdDrapRecallUnits(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    ingestId: string;
    recallNoticeId: string;
    reference: string;
    reason: string;
    inventoryLotId: string;
    stockLocationId: string;
    units: number;
  }
) {
  const { inventoryLotId, stockLocationId, units, ingestId, recallNoticeId } = input;
  const moved = await quarantinePart(db, scope, {
    inventoryLotId,
    stockLocationId,
    units,
    reason: `DRAP recall ${input.reference}: ${input.reason}`,
    idempotencyKeyPrefix: `drap:${ingestId}:${inventoryLotId}:${stockLocationId}`,
    cause: 'RECALL',
    hold: 'RECALL',
  });
  await db.pharmacyRecallQuarantineAction.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      ingestId,
      recallNoticeId,
      inventoryLotId,
      stockLocationId,
      quantityUnits: units,
      removedMovementId: moved.removed.id,
      heldMovementId: moved.held.id,
    },
  });
}
