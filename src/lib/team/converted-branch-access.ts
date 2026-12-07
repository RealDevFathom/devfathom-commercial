import 'server-only';

import { TRPCError } from '@trpc/server';
import { decideFromRules } from '@/lib/abac/capabilities';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { ALL_BRANCHES_ACTION } from '@/lib/pharmacy/branch-reach';
import {
  CONVERTED_BRANCH_ACCESS_REASON_PREFIX,
  CONVERTED_GRANT_KEPT_AUDIT_ACTION,
  KEPT_BRANCH_ACCESS_REASON,
} from '@/lib/team/converted-grant';
import { loadAccessParty } from '@/lib/team/pharmacy-access-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

export type ConvertedBranchAccess = {
  /** Administrators converted by the migrations (all-branches personal exception). */
  converted: { userId: string; name: string }[];
  /**
   * OW3: administrators who were NOT converted because a live deny on everything (`*`) or on all
   * pharmacy access (`pharmacy:*`) would defeat the grant. They work only at their assigned
   * branches unless the owner removes the deny or decides otherwise.
   */
  notConverted: { userId: string; name: string; reason: string }[];
  /** Active non-admin members holding administrator access, with no branch limit today. */
  withoutBranchLimit: { userId: string; name: string; expiresAt: Date | null }[];
};

const EMPTY: ConvertedBranchAccess = { converted: [], notConverted: [], withoutBranchLimit: [] };

/** The review's reason for an administrator who was not converted. */
export const NOT_CONVERTED_DENY_REASON =
  'A deny on everything or on all pharmacy access stopped the conversion. They work only at the branches they are assigned to.';

/** The statuses the conversion covers: an administrator on leave keeps their reach on return. */
const CONVERTED_STATUSES = ['ACTIVE', 'ON_LEAVE'] as const;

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
      user: { organizationId: input.organizationId, status: { in: [...CONVERTED_STATUSES] } },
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
  // Administrators the conversion skipped for a live wildcard deny, read from the same rules.
  const admins = await db.user.findMany({
    where: {
      organizationId: input.organizationId,
      status: { in: [...CONVERTED_STATUSES] },
      role: 'ADMIN',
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
        select: { capability: true, effect: true },
      },
    },
    orderBy: { name: 'asc' },
  });
  const notConverted = admins
    .filter(
      (admin) =>
        !hasAllCapabilityAccess(admin) &&
        [...admin.permissionOverrides, ...(admin.organizationRole?.permissions ?? [])].some(
          (rule) => rule.effect === 'DENY' && ['*', 'pharmacy:*'].includes(rule.capability)
        ) &&
        !admin.permissionOverrides.some(
          (rule) => rule.capability === ALL_BRANCHES_ACTION && rule.effect === 'ALLOW'
        )
    )
    .map((admin) => ({ userId: admin.id, name: admin.name, reason: NOT_CONVERTED_DENY_REASON }));
  return {
    converted: rows.map((row) => ({ userId: row.user.id, name: row.user.name })),
    notConverted,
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

/**
 * OW3: the owner's "Keep access" on the review card. Only the live owner (definition A, never a
 * support session) may do it. It turns the conversion's grant into the owner's own: the creator is
 * set to the owner and the reason rewritten, so it leaves the review list and is no longer removed
 * on demotion. Audited. Returns false when there is no converted grant to keep.
 */
export async function keepConvertedBranchAccess(
  db: ScopedDb,
  input: {
    organizationId: string;
    actorId: string;
    userId: string;
    supportSession: boolean;
  },
  now: Date = new Date()
): Promise<boolean> {
  if (input.supportSession)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the owner can keep this access.' });
  const actor = await loadAccessParty(db, input.organizationId, input.actorId, now);
  if (!actor || !hasAllCapabilityAccess(actor))
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Only the owner can keep this access.' });
  const row = await db.userPermissionOverride.findFirst({
    where: {
      organizationId: input.organizationId,
      userId: input.userId,
      capability: ALL_BRANCHES_ACTION,
      effect: 'ALLOW',
      reason: { startsWith: CONVERTED_BRANCH_ACCESS_REASON_PREFIX },
      user: { organizationId: input.organizationId },
    },
    select: { id: true, user: { select: { name: true } } },
  });
  if (!row) return false;
  await db.userPermissionOverride.update({
    where: { id: row.id },
    data: { reason: KEPT_BRANCH_ACCESS_REASON, createdById: input.actorId },
  });
  await db.auditLog.create({
    data: {
      organizationId: input.organizationId,
      actorType: 'USER',
      actorId: actor.id,
      actorName: actor.name,
      actorRole: actor.role,
      source: 'TRPC',
      category: 'TEAM',
      operation: 'UPDATE',
      action: CONVERTED_GRANT_KEPT_AUDIT_ACTION,
      description: `Kept all-branches access for ${row.user.name}`,
      targetType: 'User',
      targetId: input.userId,
      targetLabel: row.user.name,
      changes: { capability: ALL_BRANCHES_ACTION, review: { before: 'converted', after: 'kept' } },
      metadata: { reviewedBy: actor.id },
    },
  });
  return true;
}
