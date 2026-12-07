import 'server-only';

import { ALL_BRANCHES_ACTION } from '@/lib/pharmacy/branch-reach';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * OW3: how a grant made by the administrator conversion is told apart from one the owner gave:
 * no creator and this reason text (the migrations write both). The owner's "Keep access" rewrites
 * both, so a kept grant is the owner's own from then on. Kept free of the access guard so the guard
 * can use it.
 */
export const CONVERTED_BRANCH_ACCESS_REASON_PREFIX =
  'Converted from administrator branch exception';

/** The reason an owner's "Keep access" leaves on the grant: it is theirs now, not the conversion's. */
export const KEPT_BRANCH_ACCESS_REASON =
  'Kept by the owner after the administrator conversion review';

export const CONVERTED_GRANT_KEPT_AUDIT_ACTION = 'pharmacy.branch_access.converted_grant_kept';

export const CONVERTED_GRANT_REMOVED_AUDIT_ACTION =
  'pharmacy.branch_access.converted_grant_removed_on_demotion';
type ChangeActor = {
  id: string | null;
  name?: string | null;
  role?: string | null;
  source: 'TRPC' | 'REST_API' | 'AUTH' | 'SYSTEM';
};

/**
 * OW3: a converted administrator who is later moved away from role ADMIN loses the reach the
 * conversion kept for them (today, demotion ends it). Only a grant the CONVERSION created is
 * removed: no creator and the conversion's reason text. A grant the owner gave (or kept through
 * "Keep access", which rewrites both) is never removed here. Runs in the caller's transaction and
 * writes one audit row per removed grant. Returns how many grants were removed.
 */
export async function removeConvertedBranchAccessOnDemotion(
  tx: ScopedDb,
  input: {
    organizationId: string;
    userId: string;
    userName: string;
    actor: ChangeActor;
    from: string;
    to: string;
  }
): Promise<number> {
  const rows = await tx.userPermissionOverride.findMany({
    where: {
      organizationId: input.organizationId,
      userId: input.userId,
      capability: ALL_BRANCHES_ACTION,
      effect: 'ALLOW',
      createdById: null,
      reason: { startsWith: CONVERTED_BRANCH_ACCESS_REASON_PREFIX },
    },
    select: { id: true, reason: true },
  });
  if (!rows.length) return 0;
  await tx.userPermissionOverride.deleteMany({
    where: { id: { in: rows.map((row) => row.id) }, organizationId: input.organizationId },
  });
  await tx.auditLog.create({
    data: {
      organizationId: input.organizationId,
      actorType: input.actor.id ? 'USER' : 'SYSTEM',
      actorId: input.actor.id,
      actorName: input.actor.name ?? null,
      actorRole: input.actor.role ?? null,
      source: input.actor.source,
      category: 'TEAM',
      operation: 'DELETE',
      action: CONVERTED_GRANT_REMOVED_AUDIT_ACTION,
      description: `Removed converted all-branches access from ${input.userName}, who is no longer an administrator`,
      targetType: 'User',
      targetId: input.userId,
      targetLabel: input.userName,
      changes: { capability: ALL_BRANCHES_ACTION, before: 'ALLOW', after: null },
      metadata: { role: { before: input.from, after: input.to }, removed: rows.length },
    },
  });
  return rows.length;
}
