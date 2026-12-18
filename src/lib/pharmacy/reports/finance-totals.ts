import 'server-only';
import { TRPCError } from '@trpc/server';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  branchReach,
  SWITCHED_PATH_REACH,
  type BranchActor,
  type BranchReachOptions,
} from '../branch-admission';
import { assignedRegisterBranchIds } from '../controlled-register';

// This is only a restriction. The live permission and module checks still run on each read.
// A custom role named "Finance" must never acquire access by matching a display name.
export async function financeTotalsOnly(db: ScopedDb, actor: BranchActor) {
  const user = await db.user.findUnique({
    where: { id: actor.actorId, organizationId: actor.organizationId },
    select: { organizationRole: { select: { key: true, isSystem: true } } },
  });
  if (!user)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Report access is no longer available.' });
  return user.organizationRole?.isSystem === true && user.organizationRole.key === 'finance';
}

export async function cashRefundReach(
  db: ScopedDb,
  actor: BranchActor,
  options: BranchReachOptions = SWITCHED_PATH_REACH
) {
  const reach = await branchReach(db, actor, undefined, options);
  // A personal all-branches grant is independent of an active assignment. For Finance,
  // even an unfiltered total must be restricted to assigned active branches.
  if (reach.reason !== 'all-branches-holder' || !(await financeTotalsOnly(db, actor))) return reach;
  const assigned = new Set(
    await assignedRegisterBranchIds(db, actor.organizationId, actor.actorId)
  );
  return {
    organisationWide: false,
    reason: null,
    branchIds: reach.branchIds.filter((id) => assigned.has(id)),
  };
}

export function isCashRefundSignal(row: { kind: string }) {
  return ['CASH_VARIANCE', 'GHOST_RETURN', 'TENDER_MISMATCH'].includes(row.kind);
}
