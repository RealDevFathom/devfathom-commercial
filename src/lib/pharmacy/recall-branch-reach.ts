import 'server-only';

import { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  branchReach,
  isBranchOwner,
  SWITCHED_PATH_REACH,
  type BranchActor,
} from './branch-admission';
import { RECALL_ACKNOWLEDGE_REFUSAL, RECALL_ALL_BRANCHES_REFUSAL } from './recall-refusal';
import { isAllBatches } from './drap-recall-lock';
import { recallMedicineId } from './untracked-stock';

/**
 * RC3: recalls and safety staff act for their OWN assigned branches only. The organisation owner and
 * a holder of the exact personal all-branches grant reach every branch (`branchReach`). A recall
 * is never closed automatically: a person does it, and only a person who reaches every branch the
 * recall touches.
 */

export { RECALL_ACKNOWLEDGE_REFUSAL, RECALL_ALL_BRANCHES_REFUSAL };

export type RecallActorReach = { all: boolean; branchIds: ReadonlySet<string> };

/**
 * The active branches the person reaches. Same rule the inventory router already uses for branch
 * admission: the owner (`isBranchOwner`) or a holder of the all-branches grant reaches every active
 * branch, everyone else only their active assignments.
 */
export async function recallActorReach(
  db: ScopedDb,
  actor: BranchActor
): Promise<RecallActorReach> {
  const reach = await branchReach(db, actor, undefined, SWITCHED_PATH_REACH);
  if (reach.organisationWide) return { all: true, branchIds: new Set(reach.branchIds) };
  if (await isBranchOwner(db, actor)) {
    const branches = await db.pharmacyBranch.findMany({
      where: { organizationId: actor.organizationId, active: true },
      select: { id: true },
    });
    return { all: true, branchIds: new Set(branches.map((branch) => branch.id)) };
  }
  return { all: false, branchIds: new Set(reach.branchIds) };
}

export async function assertCanAcknowledgeRecallAt(
  db: ScopedDb,
  actor: BranchActor,
  branchId: string
): Promise<void> {
  if (!(await recallActorReach(db, actor)).branchIds.has(branchId))
    throw new TRPCError({ code: 'FORBIDDEN', message: RECALL_ACKNOWLEDGE_REFUSAL });
}

/** A recall-wide action needs reach over every (active) branch it touches. */
export async function assertReachesRecallBranches(
  db: ScopedDb,
  actor: BranchActor,
  branchIds: Iterable<string>
): Promise<void> {
  const reach = await recallActorReach(db, actor);
  if (reach.all) return;
  for (const branchId of branchIds)
    if (!reach.branchIds.has(branchId))
      throw new TRPCError({ code: 'FORBIDDEN', message: RECALL_ALL_BRANCHES_REFUSAL });
}

/**
 * Active branches that hold stock (any disposition) of the given batches or medicines, plus the
 * branches that hold untracked stock of those medicines (it carries no batch number, so a recall
 * naming batches never matches it, yet the recall screen lists those branches).
 */
async function stockBranchIds(
  db: ScopedDb,
  organizationId: string,
  target: { batchIds?: readonly string[]; medicineIds: readonly string[] }
): Promise<Set<string>> {
  const untracked = { untracked: true, batch: { medicineId: { in: [...target.medicineIds] } } };
  const lots = await db.pharmacyInventoryLot.findMany({
    where: {
      organizationId,
      branch: { organizationId, active: true },
      balances: { some: { onHandUnits: { gt: 0 } } },
      OR: target.batchIds
        ? [{ manufacturingBatchId: { in: [...target.batchIds] } }, untracked]
        : [{ batch: { medicineId: { in: [...target.medicineIds] } } }],
    },
    distinct: ['branchId'],
    select: { branchId: true },
  });
  return new Set(lots.map((lot) => lot.branchId));
}

type ReachNotice = { id: string; batchId: string | null; medicineId: string | null };

/**
 * The active branches each recall notice touches: those holding its batch or medicine (or
 * untracked stock of that medicine), plus those where it quarantined stock that is still held.
 * One read of the batches, one of the lots, one of the quarantine actions and one of the active
 * branches serve every notice, however many there are.
 */
export async function recallNoticeBranchIdsFor(
  db: ScopedDb,
  organizationId: string,
  notices: readonly ReachNotice[]
): Promise<Map<string, Set<string>>> {
  const result = new Map<string, Set<string>>(notices.map((notice) => [notice.id, new Set()]));
  if (!notices.length) return result;
  const batchIds = [
    ...new Set(notices.flatMap((notice) => (notice.medicineId ? [] : (notice.batchId ?? [])))),
  ];
  const batchMedicine = new Map<string, string>();
  if (batchIds.length)
    for (const batch of await db.pharmacyManufacturingBatch.findMany({
      where: { organizationId, id: { in: batchIds } },
      select: { id: true, medicineId: true },
    }))
      batchMedicine.set(batch.id, batch.medicineId);
  const medicineOf = (notice: ReachNotice) =>
    notice.medicineId ?? (notice.batchId ? batchMedicine.get(notice.batchId) : undefined);
  const medicineIds = [...new Set(notices.flatMap((notice) => medicineOf(notice) ?? []))];
  if (medicineIds.length) {
    // Same match as `stockBranchIds`, per notice: a batch recall also reaches untracked stock of
    // its medicine (it carries no batch number); a medicine recall reaches every batch of it.
    const lots = await db.pharmacyInventoryLot.findMany({
      where: {
        organizationId,
        branch: { organizationId, active: true },
        balances: { some: { onHandUnits: { gt: 0 } } },
        batch: { medicineId: { in: medicineIds } },
      },
      // A lot has one batch, so (batch, branch, untracked) is all the matching below needs.
      distinct: ['manufacturingBatchId', 'branchId', 'untracked'],
      select: {
        branchId: true,
        manufacturingBatchId: true,
        untracked: true,
        batch: { select: { medicineId: true } },
      },
    });
    for (const notice of notices) {
      const medicineId = medicineOf(notice);
      if (!medicineId) continue;
      const branches = result.get(notice.id)!;
      for (const lot of lots) {
        if (lot.batch.medicineId !== medicineId) continue;
        if (!notice.batchId || lot.untracked || lot.manufacturingBatchId === notice.batchId)
          branches.add(lot.branchId);
      }
    }
  }
  const actions = await db.pharmacyRecallQuarantineAction.findMany({
    where: {
      organizationId,
      recallNoticeId: { in: notices.map((notice) => notice.id) },
      reversedAt: null,
    },
    distinct: ['recallNoticeId', 'branchId'],
    select: { recallNoticeId: true, branchId: true },
  });
  if (actions.length) {
    const active = new Set(
      (
        await db.pharmacyBranch.findMany({
          where: {
            organizationId,
            active: true,
            id: { in: [...new Set(actions.map((action) => action.branchId))] },
          },
          select: { id: true },
        })
      ).map((branch) => branch.id)
    );
    for (const action of actions)
      if (active.has(action.branchId)) result.get(action.recallNoticeId)?.add(action.branchId);
  }
  return result;
}

/** `recallNoticeBranchIdsFor` for one notice. */
export async function recallNoticeBranchIds(
  db: ScopedDb,
  organizationId: string,
  notice: ReachNotice
): Promise<Set<string>> {
  return (await recallNoticeBranchIdsFor(db, organizationId, [notice])).get(notice.id) ?? new Set();
}

/** The same for a recall notice read by id; an unknown notice touches no branch (the action itself refuses it). */
export async function recallNoticeBranchIdsById(
  db: ScopedDb,
  organizationId: string,
  recallNoticeId: string
): Promise<Set<string>> {
  const notice = await db.pharmacyRecallNotice.findFirst({
    where: { id: recallNoticeId, organizationId },
    select: { id: true, batchId: true, medicineId: true },
  });
  return notice ? recallNoticeBranchIds(db, organizationId, notice) : new Set();
}

/**
 * The active branches a DRAP recall draft would touch if confirmed (and so the branches whose
 * stock a dismissal ignores): the stock of the medicine it matched or may match, or only the named
 * batches when it names batches. A draft that matches nothing touches no branch.
 */
export async function drapDraftBranchIds(
  db: ScopedDb,
  organizationId: string,
  ingestId: string
): Promise<Set<string>> {
  const ingest = await db.pharmacyDrapIngest.findFirst({
    where: { organizationId, id: ingestId, kind: 'RECALL' },
    select: { matchStatus: true, matchDetails: true, recallPayload: true },
  });
  if (!ingest) return new Set();
  const details = (ingest.matchDetails ?? {}) as {
    medicineId?: unknown;
    batchIds?: unknown;
    batchesNamed?: unknown;
    candidateMedicineIds?: unknown;
  };
  const medicineIds = [
    ...(typeof details.medicineId === 'string' ? [details.medicineId] : []),
    ...(Array.isArray(details.candidateMedicineIds)
      ? details.candidateMedicineIds.filter((id): id is string => typeof id === 'string')
      : []),
  ];
  if (!medicineIds.length) return new Set();
  const named =
    ingest.matchStatus === 'MATCHED' &&
    !isAllBatches(details.batchesNamed, ingest.recallPayload) &&
    Array.isArray(details.batchIds)
      ? details.batchIds.filter((id): id is string => typeof id === 'string')
      : undefined;
  return stockBranchIds(db, organizationId, { medicineIds, ...(named ? { batchIds: named } : {}) });
}

/**
 * The active branches a recall about to be raised (or a batch about to change state) would reach:
 * those holding the named batch, or any batch (or untracked stock) of the named medicine.
 */
export async function recallTargetBranchIds(
  db: ScopedDb,
  organizationId: string,
  target: { batchId?: string | null; medicineId?: string | null }
): Promise<Set<string>> {
  const medicineId = await recallMedicineId(db, organizationId, {
    batchId: target.batchId ?? null,
    medicineId: target.medicineId ?? null,
  });
  if (!medicineId) return new Set();
  return stockBranchIds(db, organizationId, {
    medicineIds: [medicineId],
    ...(target.batchId ? { batchIds: [target.batchId] } : {}),
  });
}

/** The active branches holding one batch (a batch state change is organisation wide). */
export async function batchBranchIds(
  db: ScopedDb,
  organizationId: string,
  batchId: string
): Promise<Set<string>> {
  const lots = await db.pharmacyInventoryLot.findMany({
    where: {
      organizationId,
      manufacturingBatchId: batchId,
      branch: { organizationId, active: true },
      balances: { some: { onHandUnits: { gt: 0 } } },
    },
    distinct: ['branchId'],
    select: { branchId: true },
  });
  return new Set(lots.map((lot) => lot.branchId));
}
