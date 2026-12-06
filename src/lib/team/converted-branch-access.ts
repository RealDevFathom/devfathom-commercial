import 'server-only';

import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { ALL_BRANCHES_ACTION } from '@/lib/pharmacy/branch-reach';
import { loadAccessParty } from '@/lib/team/pharmacy-access-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/** The reason text the OW2 conversion migration wrote; this prefix identifies its rows. */
export const CONVERTED_BRANCH_ACCESS_REASON_PREFIX =
  'Converted from administrator branch exception';

/**
 * OW2: the members whose all-branches access came from the administrator conversion, for the
 * owner to review. Only the owner (definition A) receives anything; everyone else gets an
 * empty list, so no name is revealed. Removing the access through the existing team control
 * deletes the override, so the member drops off the list.
 */
export async function listConvertedBranchAccess(
  db: ScopedDb,
  input: { organizationId: string; actorId: string; supportSession: boolean },
  now: Date = new Date()
): Promise<{ userId: string; name: string }[]> {
  if (input.supportSession) return [];
  const actor = await loadAccessParty(db, input.organizationId, input.actorId, now);
  if (!actor || !hasAllCapabilityAccess(actor)) return [];
  const rows = await db.userPermissionOverride.findMany({
    where: {
      organizationId: input.organizationId,
      capability: ALL_BRANCHES_ACTION,
      effect: 'ALLOW',
      reason: { startsWith: CONVERTED_BRANCH_ACCESS_REASON_PREFIX },
      OR: [{ expiresAt: null }, { expiresAt: { gt: now } }],
      user: { organizationId: input.organizationId, status: 'ACTIVE' },
    },
    select: { user: { select: { id: true, name: true } } },
    orderBy: { user: { name: 'asc' } },
  });
  return rows.map((row) => ({ userId: row.user.id, name: row.user.name }));
}
