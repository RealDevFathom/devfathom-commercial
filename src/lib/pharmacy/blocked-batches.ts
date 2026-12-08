import 'server-only';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { isAllBatches } from './drap-recall-lock';

const LIST_LIMIT = 100;
const RELEASED_LIMIT = 10;

export type BatchCoverRecall = { reference: string; open: boolean };

export type BlockedBatchView = {
  batchId: string;
  medicineName: string;
  batchNumber: string | null;
  /** Units of this batch the branch holds in any state. */
  onHandUnits: number;
  recalls: BatchCoverRecall[];
  /** Whether any open recall (batch, medicine-wide or all-batches DRAP) still covers it. */
  openRecalls: BatchCoverRecall[];
};

export type ReleasedBatchView = {
  batchId: string;
  medicineName: string;
  batchNumber: string | null;
  releasedByName: string;
  releasedAt: Date;
};

/**
 * Recalled batches the branch holds stock of, with the recalls that cover each one, and the
 * batches released lately. Every read carries the organisation and the branch. The open-cover
 * rule mirrors `setManufacturingBatchState`: an open recall of the batch, an open
 * medicine-wide recall, or an open all-batches DRAP root.
 */
export async function readBlockedBatches(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string }
): Promise<{ blocked: BlockedBatchView[]; released: ReleasedBatchView[] }> {
  const { organizationId, branchId } = scope;
  const here = { some: { organizationId, branchId } };
  const [batches, releasedRows] = await Promise.all([
    db.pharmacyManufacturingBatch.findMany({
      where: { organizationId, state: 'RECALLED', lots: here },
      orderBy: [{ stateChangedAt: 'desc' }, { id: 'asc' }],
      take: LIST_LIMIT,
      select: {
        id: true,
        medicineId: true,
        batchNumber: true,
        medicine: { select: { productName: true } },
        lots: {
          where: { organizationId, branchId },
          select: { balances: { select: { onHandUnits: true } } },
        },
      },
    }),
    db.pharmacyManufacturingBatch.findMany({
      where: { organizationId, state: 'ACTIVE', releasedAt: { not: null }, lots: here },
      orderBy: [{ releasedAt: 'desc' }, { id: 'asc' }],
      take: RELEASED_LIMIT,
      select: {
        id: true,
        batchNumber: true,
        releasedByName: true,
        releasedAt: true,
        medicine: { select: { productName: true } },
      },
    }),
  ]);

  const batchIds = batches.map((batch) => batch.id);
  const medicineIds = [...new Set(batches.map((batch) => batch.medicineId))];
  const [notices, drapRoots] = batches.length
    ? await Promise.all([
        db.pharmacyRecallNotice.findMany({
          where: {
            organizationId,
            OR: [{ batchId: { in: batchIds } }, { medicineId: { in: medicineIds } }],
          },
          orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
          select: { id: true, batchId: true, medicineId: true, reference: true, status: true },
        }),
        db.pharmacyDrapIngest.findMany({
          where: {
            organizationId,
            kind: 'RECALL',
            reviewStatus: 'CONFIRMED',
            matchStatus: 'MATCHED',
            recallNotice: { organizationId },
            OR: medicineIds.map((medicineId) => ({
              matchDetails: { path: ['medicineId'], equals: medicineId },
            })),
          },
          select: {
            matchDetails: true,
            recallPayload: true,
            recallNotice: { select: { id: true, reference: true, status: true } },
          },
        }),
      ])
    : [[], []];

  const allBatchesRoots = drapRoots.filter(({ matchDetails, recallPayload }) =>
    isAllBatches((matchDetails as { batchesNamed?: unknown })?.batchesNamed, recallPayload)
  );

  const blocked = batches.map((batch): BlockedBatchView => {
    const covering = new Map<string, BatchCoverRecall>();
    const add = (notice: { id: string; reference: string; status: string }) =>
      covering.set(notice.id, { reference: notice.reference, open: notice.status === 'OPEN' });
    for (const notice of notices)
      if (notice.batchId === batch.id || notice.medicineId === batch.medicineId) add(notice);
    for (const root of allBatchesRoots) {
      const medicineId = (root.matchDetails as { medicineId?: unknown })?.medicineId;
      if (medicineId === batch.medicineId && root.recallNotice) add(root.recallNotice);
    }
    const recalls = [...covering.values()].sort((a, b) => Number(b.open) - Number(a.open));
    return {
      batchId: batch.id,
      medicineName: batch.medicine.productName,
      batchNumber: batch.batchNumber,
      onHandUnits: batch.lots.reduce(
        (sum, lot) => sum + lot.balances.reduce((inner, row) => inner + row.onHandUnits, 0),
        0
      ),
      recalls,
      openRecalls: recalls.filter((recall) => recall.open),
    };
  });

  return {
    blocked,
    released: releasedRows.flatMap((row) =>
      row.releasedAt && row.releasedByName
        ? [
            {
              batchId: row.id,
              medicineName: row.medicine.productName,
              batchNumber: row.batchNumber,
              releasedByName: row.releasedByName,
              releasedAt: row.releasedAt,
            },
          ]
        : []
    ),
  };
}
