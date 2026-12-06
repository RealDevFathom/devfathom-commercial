import 'server-only';

import { decideFromRules } from '@/lib/abac/capabilities';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { ALL_BRANCHES_ACTION } from '@/lib/pharmacy/branch-reach';
import { loadAccessParty } from '@/lib/team/pharmacy-access-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/** The reason text the OW2 conversion migration wrote; this prefix identifies its rows. */
export const CONVERTED_BRANCH_ACCESS_REASON_PREFIX =
  'Converted from administrator branch exception';

export type ConvertedBranchAccess = {
  /** Administrators converted by the migration (all-branches personal exception). */
  converted: { userId: string; name: string }[];
  /** Active non-admin members holding administrator access, with no branch limit today. */
  withoutBranchLimit: { userId: string; name: string; expiresAt: Date | null }[];
};

const EMPTY: ConvertedBranchAccess = { converted: [], withoutBranchLimit: [] };

/** The audit action written once per organisation that has nobody able to review. */
export const NO_OWNER_REVIEW_AUDIT_ACTION = 'pharmacy.branch_access.no_owner_review';

/**
 * OW2: what the owner reviews. Only the owner (definition A) receives anything; everyone else
 * gets empty lists, so no name is revealed. Removing the converted access through the existing
 * team control deletes the override, so the member drops off the first list.
 *
 * The second list is ACTIVE members who are not administrators (role ADMIN) but hold
 * `admin:access` by role or personal exception. From the next update they work only in their
 * assigned branches unless the owner gives them all-branches access.
 */
export async function listConvertedBranchAccess(
  db: ScopedDb,
  input: { organizationId: string; actorId: string; supportSession: boolean },
  now: Date = new Date()
): Promise<ConvertedBranchAccess> {
  if (input.supportSession) return EMPTY;
  const actor = await loadAccessParty(db, input.organizationId, input.actorId, now);
  if (!actor || !hasAllCapabilityAccess(actor)) return EMPTY;
  const live = [{ expiresAt: null }, { expiresAt: { gt: now } }];
  const rows = await db.userPermissionOverride.findMany({
    where: {
      organizationId: input.organizationId,
      capability: ALL_BRANCHES_ACTION,
      effect: 'ALLOW',
      reason: { startsWith: CONVERTED_BRANCH_ACCESS_REASON_PREFIX },
      OR: live,
      user: { organizationId: input.organizationId, status: 'ACTIVE' },
    },
    select: { user: { select: { id: true, name: true } } },
    orderBy: { user: { name: 'asc' } },
  });
  const members = await db.user.findMany({
    where: {
      organizationId: input.organizationId,
      status: 'ACTIVE',
      role: { not: 'ADMIN' },
    },
    select: {
      id: true,
      name: true,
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
        where: { OR: live },
        select: { capability: true, effect: true, expiresAt: true },
      },
    },
    orderBy: { name: 'asc' },
  });
  const withoutBranchLimit: ConvertedBranchAccess['withoutBranchLimit'] = [];
  for (const member of members) {
    if (hasAllCapabilityAccess(member)) continue;
    const rules = [...member.permissionOverrides, ...(member.organizationRole?.permissions ?? [])];
    if (decideFromRules(rules, 'admin:access') !== true) continue;
    // The grant's expiry: a role carries none; a personal exception may.
    const personal = member.permissionOverrides.filter(
      (rule) =>
        rule.effect === 'ALLOW' && ['admin:access', 'admin:*', '*'].includes(rule.capability)
    );
    const byRole = (member.organizationRole?.permissions ?? []).some(
      (rule) =>
        rule.effect === 'ALLOW' && ['admin:access', 'admin:*', '*'].includes(rule.capability)
    );
    const expiries = personal.map((rule) => rule.expiresAt);
    const expiresAt =
      byRole || expiries.some((value) => value === null)
        ? null
        : (expiries.sort((a, b) => b!.getTime() - a!.getTime())[0] ?? null);
    withoutBranchLimit.push({ userId: member.id, name: member.name, expiresAt });
  }
  return {
    converted: rows.map((row) => ({ userId: row.user.id, name: row.user.name })),
    withoutBranchLimit,
  };
}

/**
 * OW2: an organisation with no owner by definition A has nobody who can review the lists
 * above. Detect it and write one audit row for platform support (never guess an owner). Safe to
 * call repeatedly: a row already written for the organisation is not written again. Returns
 * whether a new row was written.
 */
export async function reportOrganisationWithoutOwner(
  db: ScopedDb,
  platformDb: ScopedDb,
  organizationId: string,
  now: Date = new Date()
): Promise<boolean> {
  const candidates = await db.user.findMany({
    where: {
      organizationId,
      status: 'ACTIVE',
      OR: [{ role: 'ADMIN' }, { organizationRole: { key: 'owner', isSystem: true } }],
    },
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
  if (candidates.some((candidate) => hasAllCapabilityAccess(candidate))) return false;
  const existing = await platformDb.platformAuditLog.findFirst({
    where: { organizationId, action: NO_OWNER_REVIEW_AUDIT_ACTION },
    select: { id: true },
  });
  if (existing) return false;
  await platformDb.platformAuditLog.create({
    data: {
      organizationId,
      action: NO_OWNER_REVIEW_AUDIT_ACTION,
      targetType: 'Organization',
      targetId: organizationId,
      reason:
        'No owner can review who works at every branch after the branch-access update; support to set an owner.',
      metadata: { review: 'branch-access-conversion' },
    },
  });
  return true;
}
