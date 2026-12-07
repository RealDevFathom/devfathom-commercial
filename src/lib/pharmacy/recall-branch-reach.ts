import 'server-only';

import { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  branchReach,
  isBranchOwner,
  SWITCHED_PATH_REACH,
  type BranchActor,
} from './branch-admission';
import { isAllBatches } from './drap-recall-lock';
import { recallMedicineId } from './untracked-stock';

/**
 * RC3: recalls and safety staff act for their OWN assigned branches only. The organisation owner and
 * a holder of the exact personal all-branches grant reach every branch (`branchReach`). A recall
 * is never closed automatically: a person does it, and only a person who reaches every branch the
 * recall touches.
 */

/** The one refusal when someone acknowledges a recall for a branch they do not work at. */
export const RECALL_ACKNOWLEDGE_REFUSAL =
  'You can only acknowledge a recall for a branch you work at. Ask the pharmacy owner, or someone with access to every branch.';

/** The one refusal for a recall-wide action (confirm, dismiss, close, reverse, raise) the person cannot reach. */
export const RECALL_ALL_BRANCHES_REFUSAL =
  'This recall reaches branches you do not work at. Only the pharmacy owner, or someone with access to every branch, can do this.';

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

/**
 * The active branches a recall notice touches: those holding its batch or medicine (or untracked
 * stock of that medicine), plus those where it quarantined stock that is still held.
 */
export async function recallNoticeBranchIds(
  db: ScopedDb,
  organizationId: string,
  notice: { id: string; batchId: string | null; medicineId: string | null }
): Promise<Set<string>> {
  const medicineId = await recallMedicineId(db, organizationId, notice);
  const branches = medicineId
    ? await stockBranchIds(db, organizationId, {
        medicineIds: [medicineId],
        ...(notice.batchId ? { batchIds: [notice.batchId] } : {}),
      })
    : new Set<string>();
  const actions = await db.pharmacyRecallQuarantineAction.findMany({
    where: {
      organizationId,
      recallNoticeId: notice.id,
      reversedAt: null,
    },
    distinct: ['branchId'],
    select: { branchId: true },
  });
  if (actions.length) {
    const active = await db.pharmacyBranch.findMany({
      where: { organizationId, active: true, id: { in: actions.map((action) => action.branchId) } },
      select: { id: true },
    });
    for (const branch of active) branches.add(branch.id);
  }
  return branches;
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
