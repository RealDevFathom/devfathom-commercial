import 'server-only';

import { TRPCError } from '@trpc/server';
import { branchReach, reachesBranch, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * OW4: finance, accounts, general journal and ledger reports act on one branch at a time. Holding
 * the capability (or being role ADMIN) says what a person may do; this says at which branch.
 * The branch must be an active branch the person reaches through `branchReach`: the owner, a
 * holder of the all-branches grant, or someone assigned to it. The refusal carries the same
 * refusal the surface already gave for a missing or foreign branch, so a branch the person does
 * not reach cannot be told apart from one that does not exist. Run it BEFORE the branch lookup.
 */
export async function requireFinanceBranchReach(
  db: ScopedDb,
  actor: { organizationId: string; actorId: string },
  branchId: string,
  refusal: { code: TRPCError['code']; message: string }
): Promise<void> {
  if (!(await reachesBranch(db, actor, branchId, SWITCHED_PATH_REACH)))
    throw new TRPCError(refusal);
}

/**
 * OW4: the branches an accounts, finance or report screen may offer a person: the ones they reach.
 * The routers refuse any other branch whatever the URL says; this keeps the picker from offering
 * a branch that would only be refused. Returns a test for one branch id.
 */
export async function reachedBranchFilter(
  db: ScopedDb,
  actor: { organizationId: string; actorId: string }
): Promise<(branchId: string) => boolean> {
  const reach = await branchReach(db, actor, undefined, SWITCHED_PATH_REACH);
  const ids = new Set(reach.branchIds);
  return (branchId) => ids.has(branchId);
}

/** The same, as the branch ids themselves, for a query. */
export async function reachedBranchIds(
  db: ScopedDb,
  actor: { organizationId: string; actorId: string }
): Promise<string[]> {
  return (await branchReach(db, actor, undefined, SWITCHED_PATH_REACH)).branchIds;
}
