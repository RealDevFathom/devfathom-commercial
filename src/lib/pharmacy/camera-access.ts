import type { Prisma } from '@/generated/prisma/client';
import { branchReach, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

type CameraScope = {
  organizationId: string;
  user: { id: string; role?: string | null; organizationId?: string | null };
};

/**
 * DEV-740 pharmacy live camera branch boundary, shared by the tRPC router and the
 * stream route so both apply one rule on every request.
 *
 * OW3: the one branch-reach rule (`branchReach`). The branch must be an active branch of the
 * organization and the person must reach it: the owner and a holder of the personal
 * all-branches grant reach every active branch, anyone else only the branches they
 * are actively assigned to. Role ADMIN does not cross branches. Restaurant staff profiles are
 * never consulted. Both the single check and the listing filter read this one resolution.
 */
async function cameraBranchIds(db: ScopedDb, scope: CameraScope): Promise<string[]> {
  const { organizationId, user } = scope;
  if (!organizationId || !user.id || user.organizationId !== organizationId) return [];
  return (
    await branchReach(db, { organizationId, actorId: user.id }, undefined, SWITCHED_PATH_REACH)
  ).branchIds;
}

export async function hasPharmacyCameraBranchAccess(
  db: ScopedDb,
  scope: CameraScope & { branchId: string }
): Promise<boolean> {
  if (!scope.branchId) return false;
  return (await cameraBranchIds(db, scope)).includes(scope.branchId);
}

/** The same rule as {@link hasPharmacyCameraBranchAccess}, as a database filter for listing. */
export async function pharmacyCameraBranchFilter(
  db: ScopedDb,
  scope: CameraScope
): Promise<Prisma.PharmacyBranchWhereInput> {
  return {
    organizationId: scope.organizationId,
    active: true,
    id: { in: await cameraBranchIds(db, scope) },
  };
}
