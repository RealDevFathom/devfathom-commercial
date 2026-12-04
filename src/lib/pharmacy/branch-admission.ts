import 'server-only';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * P05a: where a person may act. A capability (for example a custom role that grants
 * administration) says what they may do; this says at which branch. A branch id in a
 * payload is admitted only when it is an active branch of the tenant AND either
 *
 * - the person is the tenant's owner: an ACTIVE tenant ADMIN whose role is the built-in
 *   Owner / Operator, Owner or Administrator role, or who has no role yet (the account that set the
 *   pharmacy up), or
 * - the person holds an active assignment to that branch.
 *
 * A custom role never admits a branch by itself, whatever it grants.
 */
export type BranchActor = { organizationId: string; actorId: string };

/** Inventory also admits other verified administrators, subject to its inventory capability. */
export async function pharmacyBranchAdminKind(
  db: ScopedDb,
  actor: BranchActor
): Promise<'system-owner' | 'legacy-owner' | 'other-admin' | null> {
  const user = await db.user.findFirst({
    where: {
      id: actor.actorId,
      organizationId: actor.organizationId,
      role: 'ADMIN',
      status: 'ACTIVE',
    },
    select: { organizationRole: { select: { key: true, isSystem: true } } },
  });
  if (!user) return null;
  const role = user.organizationRole;
  if (role?.isSystem && role.key === 'owner-operator') return 'system-owner';
  if (role === null || (role?.isSystem && (role.key === 'owner' || role.key === 'admin')))
    return 'legacy-owner';
  return 'other-admin';
}

export async function isBranchOwner(db: ScopedDb, actor: BranchActor): Promise<boolean> {
  const kind = await pharmacyBranchAdminKind(db, actor);
  return kind === 'system-owner' || kind === 'legacy-owner';
}

/** Of the tenant's active branches, the ids `actor` is admitted to (see above). */
export async function admittedBranchIds(
  db: ScopedDb,
  actor: BranchActor,
  branchIds?: readonly string[]
): Promise<Set<string>> {
  const where = {
    organizationId: actor.organizationId,
    active: true,
    ...(branchIds ? { id: { in: [...branchIds] } } : {}),
  };
  if (await isBranchOwner(db, actor)) {
    const branches = await db.pharmacyBranch.findMany({ where, select: { id: true } });
    return new Set(branches.map((branch) => branch.id));
  }
  const assignments = await db.pharmacyBranchAssignment.findMany({
    where: {
      organizationId: actor.organizationId,
      userId: actor.actorId,
      active: true,
      branch: where,
    },
    select: { branchId: true },
  });
  return new Set(assignments.map((row) => row.branchId));
}

export async function isAdmittedBranch(
  db: ScopedDb,
  actor: BranchActor,
  branchId: string
): Promise<boolean> {
  return (await admittedBranchIds(db, actor, [branchId])).has(branchId);
}
