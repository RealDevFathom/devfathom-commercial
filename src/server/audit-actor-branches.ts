import { Prisma } from '@/generated/prisma/client';
import { branchReach, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * DEV-913 / DEV-937: the pharmacy branches a person really works at, read from the
 * database. `all` is the pharmacy owner by the one owner rule (role ADMIN with all-capability
 * access: the system Owner role or `*`, no DENY), who reads and acts at every branch. A person
 * who is not role ADMIN is never the owner here, the system Owner role included. Anyone else works at the
 * active branches they are actively assigned to; an unknown or inactive person at
 * none. `anyBranch` is who may act at every branch of the organization: the owner
 * and, as the counter's branch gate allows (`counterBranchAssignmentDenial`), a holder of
 * the personal all-branches grant. It places that person's own entries, never what they may read.
 */
export async function auditActorBranches(
  db: ScopedDb,
  organizationId: string,
  userId: string
): Promise<{ all: boolean; anyBranch: boolean; branchIds: string[] }> {
  const member = await db.user.findFirst({
    where: { id: userId, organizationId },
    select: {
      status: true,
      role: true,
      organizationRole: {
        select: {
          key: true,
          isSystem: true,
          permissions: { select: { capability: true, effect: true } },
        },
      },
      permissionOverrides: {
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
        select: { capability: true, effect: true },
      },
    },
  });
  if (member && member.role === 'ADMIN' && hasAllCapabilityAccess(member))
    return { all: true, anyBranch: true, branchIds: [] };
  if (!member || member.status !== 'ACTIVE') return { all: false, anyBranch: false, branchIds: [] };
  // OW3: `anyBranch` is branch reach, never the role: a holder of the all-branches grant acts at
  // every branch; an administrator without it only at their assigned ones.
  const reach = await branchReach(
    db,
    { organizationId, actorId: userId },
    undefined,
    SWITCHED_PATH_REACH
  );
  const assignments = await db.pharmacyBranchAssignment.findMany({
    where: { organizationId, userId, active: true, branch: { organizationId, active: true } },
    select: { branchId: true },
  });
  return {
    all: false,
    anyBranch: reach.organisationWide,
    branchIds: [...new Set(assignments.map((row) => row.branchId))],
  };
}

/**
 * Rows recorded at one of `branchIds`: the recorded branch, the branches the
 * person works at for an entry recorded away from the branch it named
 * (DEV-937), then the raw request of an entry that recorded no branch at all
 * (written before the recorder kept one). A raw request branch is only what the
 * person named, so it never places a refusal, an entry the recorder moved away
 * from it (`requestedBranchId`), or an entry recorded at another branch.
 */
export function auditAtBranches(branchIds: readonly string[]): Prisma.AuditLogWhereInput {
  if (branchIds.length === 0) return { id: { in: [] } };
  const unrecorded: Prisma.AuditLogWhereInput = {
    AND: [
      { outcome: 'SUCCESS' },
      { metadata: { path: ['branchId'], equals: Prisma.AnyNull } },
      { metadata: { path: ['requestedBranchId'], equals: Prisma.AnyNull } },
    ],
  };
  return {
    OR: branchIds.flatMap((branchId): Prisma.AuditLogWhereInput[] => [
      { metadata: { path: ['branchId'], equals: branchId } },
      { metadata: { path: ['actorBranchIds'], array_contains: [branchId] } },
      { AND: [unrecorded, { input: { path: ['branchId'], equals: branchId } }] },
      { AND: [unrecorded, { input: { path: ['pharmacyBranchId'], equals: branchId } }] },
    ]),
  };
}
