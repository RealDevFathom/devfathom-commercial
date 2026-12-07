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

/**
 * What a shelf row says about its units, in plain words. Quarantined units are never "on hand":
 * they are held back from sale, but nobody has checked them yet.
 */
export function untrackedUnitsLabels(row: {
  onHandUnits: number;
  quarantinedUnits: number;
}): string[] {
  const labels: string[] = [];
  if (row.onHandUnits > 0 || row.quarantinedUnits === 0)
    labels.push(`${row.onHandUnits} units on hand`);
  if (row.quarantinedUnits > 0)
    labels.push(`${row.quarantinedUnits} units quarantined, check by hand`);
  return labels;
}

export type UntrackedStockRow = {
  medicineId: string;
  branchId: string;
  branchName: string;
  stockLocationId: string;
  locationName: string;
  /** Units on the shelf that can still be sold (AVAILABLE). */
  onHandUnits: number;
  /**
   * Units a confirmed medicine recall moved to quarantine. They are not sold, but they are not
   * checked either: a person still has to check them by hand. Always 0 unless the caller asked for
   * quarantined stock.
   */
  quarantinedUnits: number;
  lotCount: number;
};

/**
 * Untracked stock for the given medicines, one row per medicine, branch and shelf. By default only
 * stock on hand (AVAILABLE) is listed. The recall paths pass `includeQuarantined`, so stock a
 * medicine-scope recall already quarantined is listed too (with `quarantinedUnits`) instead of
 * disappearing from the screen. Always organisation scoped; `branchIds` narrows it further when the
 * caller is branch-limited.
 */
export async function untrackedStockForMedicines(
  db: ScopedDb,
  organizationId: string,
  medicineIds: readonly string[],
  branchIds?: readonly string[],
  options: { includeQuarantined?: boolean } = {}
): Promise<Map<string, UntrackedStockRow[]>> {
  const byMedicine = new Map<string, UntrackedStockRow[]>();
  if (medicineIds.length === 0 || branchIds?.length === 0) return byMedicine;
  const balances = await db.pharmacyStockBalance.findMany({
    where: {
      organizationId,
      ...(branchIds ? { branchId: { in: [...branchIds] } } : {}),
      disposition: options.includeQuarantined ? { in: ['AVAILABLE', 'QUARANTINE'] } : 'AVAILABLE',
      onHandUnits: { gt: 0 },
      lot: { organizationId, untracked: true, batch: { medicineId: { in: [...medicineIds] } } },
    },
    select: {
      branchId: true,
      stockLocationId: true,
      inventoryLotId: true,
      disposition: true,
      onHandUnits: true,
      location: { select: { name: true } },
      lot: {
        select: { branch: { select: { name: true } }, batch: { select: { medicineId: true } } },
      },
    },
    orderBy: [{ branchId: 'asc' }, { stockLocationId: 'asc' }, { inventoryLotId: 'asc' }],
  });
  const rows = new Map<string, UntrackedStockRow>();
  const lotsOfRow = new Map<string, Set<string>>();
  const quarantined = (balance: { disposition: string }) => balance.disposition === 'QUARANTINE';
  for (const balance of balances) {
    const medicineId = balance.lot.batch.medicineId;
    const key = `${medicineId}:${balance.branchId}:${balance.stockLocationId}`;
    const existing = rows.get(key);
    if (existing) {
      if (quarantined(balance)) existing.quarantinedUnits += balance.onHandUnits;
      else existing.onHandUnits += balance.onHandUnits;
      const lots = lotsOfRow.get(key)!;
      if (!lots.has(balance.inventoryLotId)) {
        lots.add(balance.inventoryLotId);
        existing.lotCount += 1;
      }
      continue;
    }
    lotsOfRow.set(key, new Set([balance.inventoryLotId]));
    const row: UntrackedStockRow = {
      medicineId,
      branchId: balance.branchId,
      branchName: balance.lot.branch.name,
      stockLocationId: balance.stockLocationId,
      locationName: balance.location.name,
      onHandUnits: quarantined(balance) ? 0 : balance.onHandUnits,
      quarantinedUnits: quarantined(balance) ? balance.onHandUnits : 0,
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
 * The medicine a recall notice concerns: named on a medicine-scope notice, or the medicine of the
 * recalled batch on a batch-scope notice. The one rule the recall list, acknowledging and closing
 * all use, so they cannot disagree about which branches hold untracked stock of the recall.
 */
export async function recallMedicineId(
  db: ScopedDb,
  organizationId: string,
  notice: { medicineId: string | null; batchId: string | null }
): Promise<string | undefined> {
  if (notice.medicineId) return notice.medicineId;
  if (!notice.batchId) return undefined;
  return (
    await db.pharmacyManufacturingBatch.findFirst({
      where: { organizationId, id: notice.batchId },
      select: { medicineId: true },
    })
  )?.medicineId;
}

/** Branch ids (within `branchIds` when given) holding untracked stock of the recall's medicine. */
export async function recallUntrackedBranchIds(
  db: ScopedDb,
  organizationId: string,
  notice: { medicineId: string | null; batchId: string | null },
  branchIds?: readonly string[]
): Promise<string[]> {
  const medicineId = await recallMedicineId(db, organizationId, notice);
  if (!medicineId) return [];
  const rows = (
    await untrackedStockForMedicines(db, organizationId, [medicineId], branchIds, {
      includeQuarantined: true,
    })
  ).get(medicineId);
  return [...new Set((rows ?? []).map((row) => row.branchId))];
}

/**
 * Untracked stock of the medicines the given recall notices concern (manual or DRAP, batch or
 * medicine scope), for the recall list and action screens. Read-only: no notice is changed.
 * Notices of another organisation are never found. One query for the notices, one for the batches
 * of batch-scope notices and one for the balances, whatever the number of notices.
 */
export async function recallUntrackedStockForNotices(
  db: ScopedDb,
  organizationId: string,
  recallNoticeIds: readonly string[],
  branchIds?: readonly string[]
): Promise<RecallUntrackedStockRow[]> {
  if (recallNoticeIds.length === 0) return [];
  const notices = await db.pharmacyRecallNotice.findMany({
    where: { id: { in: [...new Set(recallNoticeIds)] }, organizationId },
    select: {
      id: true,
      medicineId: true,
      batchId: true,
      status: true,
      acknowledgements: { select: { branchId: true } },
    },
  });
  const batchIds = [
    ...new Set(
      notices.flatMap((notice) => (notice.medicineId || !notice.batchId ? [] : [notice.batchId]))
    ),
  ];
  const batchMedicine = new Map<string, string>();
  if (batchIds.length > 0) {
    for (const batch of await db.pharmacyManufacturingBatch.findMany({
      where: { organizationId, id: { in: batchIds } },
      select: { id: true, medicineId: true },
    }))
      batchMedicine.set(batch.id, batch.medicineId);
  }
  const medicineOf = (notice: { medicineId: string | null; batchId: string | null }) =>
    notice.medicineId ?? (notice.batchId ? batchMedicine.get(notice.batchId) : undefined);
  const medicineIds = [...new Set(notices.flatMap((notice) => medicineOf(notice) ?? []))];
  const byMedicine = await untrackedStockForMedicines(db, organizationId, medicineIds, branchIds, {
    includeQuarantined: true,
  });
  return notices.flatMap((notice) => {
    const medicineId = medicineOf(notice);
    if (!medicineId) return [];
    const acknowledged = new Set((notice.acknowledgements ?? []).map((ack) => ack.branchId));
    return (byMedicine.get(medicineId) ?? []).map((row) => ({
      ...row,
      recallNoticeId: notice.id,
      recallOpen: notice.status === 'OPEN',
      acknowledged: acknowledged.has(row.branchId),
    }));
  });
}

/** One notice's untracked stock: `recallUntrackedStockForNotices` for a single id. */
export async function recallUntrackedStock(
  db: ScopedDb,
  organizationId: string,
  recallNoticeId: string,
  branchIds?: readonly string[]
): Promise<RecallUntrackedStockRow[]> {
  return recallUntrackedStockForNotices(db, organizationId, [recallNoticeId], branchIds);
}
