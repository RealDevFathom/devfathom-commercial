import 'server-only';

import { decideFromRules } from '@/lib/abac/capabilities';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * OW1: where a person may work, in one place.
 *
 * Only the owner (`hasAllCapabilityAccess`) works at every branch of their own accord. The
 * owner can give any person the same reach with the exact-grant-only all-branches
 * capability (a personal exception, ticked as "All branches" on the team screen). Everyone
 * else, administrators and `admin:access` holders included, works only at the branches they
 * are assigned to. A live DENY on any rule takes the reach away.
 *
 * A support session acts as the user it names: pass that user. Nothing here looks at who is
 * supporting, so a support session can never reach more than the user it acts as.
 *
 * This module only answers the question; no router or helper reads it yet.
 */
export type BranchReach = { kind: 'all' } | { kind: 'assigned'; branchIds: string[] };

export const ALL_BRANCHES_ACTION = 'pharmacy:all-branches';

export async function resolveBranchReach(
  db: ScopedDb,
  user: { organizationId: string; id: string },
  now: Date = new Date()
): Promise<BranchReach> {
  const person = await db.user.findFirst({
    where: { id: user.id, organizationId: user.organizationId },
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
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        select: { capability: true, effect: true },
      },
    },
  });
  if (!person || person.status !== 'ACTIVE') return { kind: 'assigned', branchIds: [] };
  if (hasAllCapabilityAccess(person)) return { kind: 'all' };
  // OW2: the grant belongs to a person, never a role. A role's ALLOW is ignored; a role's
  // DENY still defeats it (deny wins).
  const rules = [
    ...person.permissionOverrides,
    ...(person.organizationRole?.permissions ?? []).filter((rule) => rule.effect === 'DENY'),
  ];
  if (decideFromRules(rules, ALL_BRANCHES_ACTION) === true) return { kind: 'all' };
  const assignments = await db.pharmacyBranchAssignment.findMany({
    where: {
      organizationId: user.organizationId,
      userId: user.id,
      active: true,
      branch: { organizationId: user.organizationId, active: true },
    },
    select: { branchId: true },
    orderBy: { branchId: 'asc' },
  });
  return { kind: 'assigned', branchIds: assignments.map((row) => row.branchId) };
}

/** Whether the reach covers a branch. New branches are covered automatically for `all`. */
export function canActAtBranch(reach: BranchReach, branchId: string): boolean {
  return reach.kind === 'all' || reach.branchIds.includes(branchId);
}
