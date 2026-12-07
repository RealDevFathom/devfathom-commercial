/**
 * UR1 — recall surfacing for untracked stock.
 *
 * Untracked lots carry no batch number, so a recall that names batches can never match them. A
 * recall for the medicine must still tell staff that such stock exists, where it is, and that it
 * has to be checked by hand. Nothing here blocks, quarantines or recalls anything: recalls are
 * never automatic. The rows are reported separately from named-batch matching.
 */
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export const UNTRACKED_RECALL_NOTICE =
  'Untracked stock of this medicine exists (received without batch or expiry). A recall cannot ' +
  'single it out. Check this stock by hand.';

export type UntrackedStockRow = {
  medicineId: string;
  branchId: string;
  branchName: string;
  stockLocationId: string;
  locationName: string;
  onHandUnits: number;
  lotCount: number;
};

/**
 * Untracked stock on hand (AVAILABLE) for the given medicines, one row per medicine, branch and
 * shelf. Always organisation scoped; `branchIds` narrows it further when the caller is
 * branch-limited.
 */
export async function untrackedStockForMedicines(
  db: ScopedDb,
  organizationId: string,
  medicineIds: readonly string[],
  branchIds?: readonly string[]
): Promise<Map<string, UntrackedStockRow[]>> {
  const byMedicine = new Map<string, UntrackedStockRow[]>();
  if (medicineIds.length === 0 || branchIds?.length === 0) return byMedicine;
  const balances = await db.pharmacyStockBalance.findMany({
    where: {
      organizationId,
      ...(branchIds ? { branchId: { in: [...branchIds] } } : {}),
      disposition: 'AVAILABLE',
      onHandUnits: { gt: 0 },
      lot: { organizationId, untracked: true, batch: { medicineId: { in: [...medicineIds] } } },
    },
    select: {
      branchId: true,
      stockLocationId: true,
      inventoryLotId: true,
      onHandUnits: true,
      location: { select: { name: true } },
      lot: {
        select: { branch: { select: { name: true } }, batch: { select: { medicineId: true } } },
      },
    },
    orderBy: [{ branchId: 'asc' }, { stockLocationId: 'asc' }, { inventoryLotId: 'asc' }],
  });
  const rows = new Map<string, UntrackedStockRow>();
  for (const balance of balances) {
    const medicineId = balance.lot.batch.medicineId;
    const key = `${medicineId}:${balance.branchId}:${balance.stockLocationId}`;
    const existing = rows.get(key);
    if (existing) {
      existing.onHandUnits += balance.onHandUnits;
      existing.lotCount += 1;
      continue;
    }
    const row: UntrackedStockRow = {
      medicineId,
      branchId: balance.branchId,
      branchName: balance.lot.branch.name,
      stockLocationId: balance.stockLocationId,
      locationName: balance.location.name,
      onHandUnits: balance.onHandUnits,
      lotCount: 1,
    };
    rows.set(key, row);
    const list = byMedicine.get(medicineId) ?? [];
    list.push(row);
    byMedicine.set(medicineId, list);
  }
  return byMedicine;
}

/**
 * One untracked-stock row on the recall action screen: the shelf row plus whether the branch has
 * already acknowledged this recall (the existing `PharmacyRecallAcknowledgement`) and whether the
 * recall is still open. Read-only information.
 */
export type RecallUntrackedStockRow = UntrackedStockRow & {
  recallNoticeId: string;
  recallOpen: boolean;
  acknowledged: boolean;
};

/**
 * Untracked stock of the medicine a recall notice concerns (manual or DRAP, batch or
 * medicine scope), for the recall list and action screens. Read-only: the notice is not changed.
 */
export async function recallUntrackedStock(
  db: ScopedDb,
  organizationId: string,
  recallNoticeId: string,
  branchIds?: readonly string[]
): Promise<RecallUntrackedStockRow[]> {
  const notice = await db.pharmacyRecallNotice.findFirst({
    where: { id: recallNoticeId, organizationId },
    select: {
      medicineId: true,
      batchId: true,
      status: true,
      acknowledgements: { select: { branchId: true } },
    },
  });
  if (!notice) return [];
  const medicineId =
    notice.medicineId ??
    (notice.batchId
      ? (
          await db.pharmacyManufacturingBatch.findFirst({
            where: { organizationId, id: notice.batchId },
            select: { medicineId: true },
          })
        )?.medicineId
      : undefined);
  if (!medicineId) return [];
  const byMedicine = await untrackedStockForMedicines(db, organizationId, [medicineId], branchIds);
  const acknowledged = new Set((notice.acknowledgements ?? []).map((ack) => ack.branchId));
  return (byMedicine.get(medicineId) ?? []).map((row) => ({
    ...row,
    recallNoticeId,
    recallOpen: notice.status === 'OPEN',
    acknowledged: acknowledged.has(row.branchId),
  }));
}
