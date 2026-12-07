import 'server-only';

import { TRPCError } from '@trpc/server';
import type { Prisma } from '@/generated/prisma/client';
import { decideFromRules } from '@/lib/abac/capabilities';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { ALL_BRANCHES_ACTION } from '@/lib/pharmacy/branch-reach';
import { currentBranchReachScope } from '@/lib/pharmacy/branch-reach-scope';
import { CONVERTED_BRANCH_ACCESS_REASON_PREFIX } from '@/lib/team/converted-grant';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * P05a: where a person may act. A capability (for example a custom role that grants
 * administration) says what they may do; this says at which branch. A branch id in a
 * payload is admitted only when it is an active branch of the tenant AND either
 *
 * - the person is the tenant's owner: an ACTIVE tenant ADMIN whose role is the built-in
 *   Owner / Operator, Owner or Administrator role, or who has no role yet (the account that set the
 *   pharmacy up), or
 * - the person reaches the branch by `branchReach`: the owner, a holder of the personal
 *   all-branches grant, or a person with an active assignment to that branch.
 *
 * A custom role never admits a branch by itself, whatever it grants, and role ADMIN does not
 * either.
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
  // OW3: the 'legacy-owner' / 'system-owner' kinds stay admitted everywhere in this step. Every
  // other person reaches what `branchReach` gives: every active branch for the owner or a holder of
  // the all-branches grant, otherwise only their assigned active branches. Role ADMIN alone never
  // widens it.
  if (await isBranchOwner(db, actor)) {
    const branches = await db.pharmacyBranch.findMany({ where, select: { id: true } });
    return new Set(branches.map((branch) => branch.id));
  }
  const reach = await branchReach(db, actor, undefined, GROUP_B_REACH);
  const wanted = branchIds ? new Set(branchIds) : null;
  return new Set(reach.branchIds.filter((id) => !wanted || wanted.has(id)));
}

/**
 * OW3: a database pre-filter for "people who might reach every branch", for the member lists
 * that narrow candidates before the exact check (`branchReach`, `counterBranchAssignmentDenial`)
 * runs on each. It is a superset on purpose: role ADMIN (an owner by definition A is always an
 * ADMIN with `*` or holds the system `owner` role) and anyone with a personal ALLOW row of the
 * all-branches grant. It never decides access; the exact check does.
 */
export function mayReachAllBranchesWhere(organizationId: string): Prisma.UserWhereInput {
  return {
    OR: [
      { role: 'ADMIN' },
      { organizationRole: { key: 'owner', isSystem: true } },
      {
        permissionOverrides: {
          some: { organizationId, capability: ALL_BRANCHES_ACTION, effect: 'ALLOW' },
        },
      },
    ],
  };
}

/** OW3: whether the person works at every branch (the owner or a holder of the grant). */
export async function reachesAllBranches(
  db: ScopedDb,
  actor: BranchActor,
  options?: BranchReachOptions
): Promise<boolean> {
  return (await branchReach(db, actor, undefined, options)).organisationWide;
}

/** OW3: whether `branchId` is an active branch the person reaches, by `branchReach` alone. */
export async function reachesBranch(
  db: ScopedDb,
  actor: BranchActor,
  branchId: string,
  options?: BranchReachOptions
): Promise<boolean> {
  return (await branchReach(db, actor, undefined, options)).branchIds.includes(branchId);
}

export async function isAdmittedBranch(
  db: ScopedDb,
  actor: BranchActor,
  branchId: string
): Promise<boolean> {
  return (await admittedBranchIds(db, actor, [branchId])).has(branchId);
}

/**
 * OW2: the one rule for where a person may work. Nothing calls it yet; the existing helpers
 * above keep their own meaning until they are switched to it.
 *
 * `organisationWide` is true only for a live, ACTIVE user who is the owner by definition A
 * (`hasAllCapabilityAccess`) or who holds a live, unexpired ALLOW of the all-branches grant
 * on their own overrides. Deny wins: a DENY on the user or on their role defeats the grant,
 * and a role's ALLOW of it is ignored (the grant belongs to a person, never a role). Everyone
 * else, administrators included, reaches only their active assignments to active branches.
 *
 * Pass the acted-as user for a support session: the live row of that user is read, so a
 * support session can never reach more than the user it acts as.
 */
/**
 * The ways a caller chooses how wide `branchReach` is. The default (no options) is the NARROW
 * answer; a path that needs the wide rule must ask for it by name.
 *
 * - `ownerWithoutAdminRole` (wide): the owner by the system `owner` role counts even when the
 *   person is not role ADMIN. By default a system Owner who is not role ADMIN is not an owner
 *   here, as every switched path required before.
 * - `countUnacknowledgedConversion` (wide): a grant the administrator conversion created and the
 *   owner has not yet acknowledged with "Keep access" counts. By default it does not: medicine
 *   setup, onboarding, owner import, staged review, pack label, safety, supplier compliance and
 *   own-pin never admitted an administrator across branches, so the conversion's grant must not
 *   start to there until the owner keeps it (or gives the grant personally, a different row).
 * - `assignedWhileOnLeave`: staff on leave keep their assigned branches, as every path admitted
 *   them before (a session stays valid while on leave; suspended or inactive people never have
 *   one). Organisation-wide reach always needs an ACTIVE person. Off by default.
 */
export type BranchReachOptions = {
  ownerWithoutAdminRole?: boolean;
  countUnacknowledgedConversion?: boolean;
  assignedWhileOnLeave?: boolean;
};

/** What every path switched in OW3 admitted before: role ADMIN for the owner, on leave still admitted when assigned. */
export const SWITCHED_PATH_REACH: BranchReachOptions = {
  countUnacknowledgedConversion: true,
  assignedWhileOnLeave: true,
};

/** The medicine, onboarding, owner import, staged review, pack label, safety, supplier compliance and own-pin paths. */
export const GROUP_B_REACH: BranchReachOptions = {
  assignedWhileOnLeave: true,
};

/** Ordering admitted a system Owner who is not role ADMIN, and counted an unacknowledged conversion grant, on develop. */
export const ORDERING_REACH: BranchReachOptions = {
  ownerWithoutAdminRole: true,
  countUnacknowledgedConversion: true,
};

export type BranchReach = {
  organisationWide: boolean;
  reason: 'owner' | 'all-branches-holder' | null;
  branchIds: string[];
};

/**
 * Memoised inside a request scope only (`runInBranchReachScope`, opened per procedure call):
 * results are kept per `db` handle, organisation, person and options, never beyond the call and
 * never across them. Without a scope, or when a clock is passed, nothing is memoised.
 */
export function branchReach(
  db: ScopedDb,
  actor: BranchActor,
  now?: Date,
  options: BranchReachOptions = {}
): Promise<BranchReach> {
  const scope = now ? undefined : currentBranchReachScope();
  if (!scope) return resolveBranchReach(db, actor, now ?? new Date(), options);
  let perDb = scope.get(db);
  if (!perDb) {
    perDb = new Map();
    scope.set(db, perDb);
  }
  const key = JSON.stringify([
    actor.organizationId,
    actor.actorId,
    options.ownerWithoutAdminRole === true,
    options.countUnacknowledgedConversion === true,
    options.assignedWhileOnLeave === true,
  ]);
  let hit = perDb.get(key);
  if (!hit) {
    hit = resolveBranchReach(db, actor, new Date(), options);
    perDb.set(key, hit);
    const own = perDb;
    hit.catch(() => own.delete(key));
  }
  return hit;
}

async function resolveBranchReach(
  db: ScopedDb,
  actor: BranchActor,
  now: Date,
  options: BranchReachOptions
): Promise<BranchReach> {
  const user = await db.user.findFirst({
    where: { id: actor.actorId, organizationId: actor.organizationId },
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
        select: { capability: true, effect: true, createdById: true, reason: true },
      },
    },
  });
  if (!user) return { organisationWide: false, reason: null, branchIds: [] };

  let reason: BranchReach['reason'] = null;
  if (user.status === 'ACTIVE') {
    if (hasAllCapabilityAccess(user) && (options.ownerWithoutAdminRole || user.role === 'ADMIN'))
      reason = 'owner';
    else {
      const rules = [
        ...user.permissionOverrides.filter(
          (rule) => options.countUnacknowledgedConversion || !isUnacknowledgedConversion(rule)
        ),
        ...(user.organizationRole?.permissions ?? []).filter((rule) => rule.effect === 'DENY'),
      ];
      if (decideFromRules(rules, ALL_BRANCHES_ACTION) === true) reason = 'all-branches-holder';
    }
  }

  if (reason) {
    const branches = await db.pharmacyBranch.findMany({
      where: { organizationId: actor.organizationId, active: true },
      select: { id: true },
      orderBy: { id: 'asc' },
    });
    return { organisationWide: true, reason, branchIds: branches.map((branch) => branch.id) };
  }
  if (user.status !== 'ACTIVE' && !(options.assignedWhileOnLeave && user.status === 'ON_LEAVE'))
    return { organisationWide: false, reason: null, branchIds: [] };
  const assignments = await db.pharmacyBranchAssignment.findMany({
    where: {
      organizationId: actor.organizationId,
      userId: actor.actorId,
      active: true,
      branch: { organizationId: actor.organizationId, active: true },
    },
    select: { branchId: true },
    orderBy: { branchId: 'asc' },
  });
  return {
    organisationWide: false,
    reason: null,
    branchIds: assignments.map((row) => row.branchId),
  };
}

/**
 * A row of the all-branches grant that the administrator conversion wrote and the owner has not
 * acknowledged: no creator and the conversion's reason text. "Keep access" rewrites both.
 */
function isUnacknowledgedConversion(rule: {
  capability: string;
  effect: string;
  createdById?: string | null;
  reason?: string | null;
}): boolean {
  return (
    rule.capability === ALL_BRANCHES_ACTION &&
    rule.effect === 'ALLOW' &&
    (rule.createdById ?? null) === null &&
    (rule.reason ?? '').startsWith(CONVERTED_BRANCH_ACCESS_REASON_PREFIX)
  );
}

/** The same refusal whether the branch is missing, inactive, foreign or simply not theirs. */
export const BRANCH_REACH_REFUSAL = 'You do not have access to this branch.';

export async function assertBranchReach(
  db: ScopedDb,
  actor: BranchActor,
  branchId: string,
  now?: Date,
  options?: BranchReachOptions
): Promise<BranchReach> {
  const reach = await branchReach(db, actor, now, options);
  if (!reach.branchIds.includes(branchId))
    throw new TRPCError({ code: 'FORBIDDEN', message: BRANCH_REACH_REFUSAL });
  return reach;
}

export const ORG_WIDE_HOLDER_AUDIT_ACTION = 'pharmacy.branch.org_wide_holder_access';

/**
 * The audit annotation for a use of the grant, following the inventory
 * `admin_branch_exception` pattern: the caller writes the row (action, target branch, this
 * metadata) before acting. The owner works at every branch of their own accord and needs
 * none; only a holder is annotated, with reason `org-wide-holder`. Support sessions record
 * who is supporting and who they act as.
 */
export function branchReachAuditAnnotation(
  reach: Pick<BranchReach, 'reason'>,
  branchId: string,
  support?: { supportSessionId?: string; platformUserId?: string; actingAsTenantUserId: string }
): { action: string; metadata: Record<string, unknown> } | null {
  if (reach.reason !== 'all-branches-holder') return null;
  return {
    action: ORG_WIDE_HOLDER_AUDIT_ACTION,
    metadata: {
      branchId,
      reason: 'org-wide-holder',
      ...(support ? { ...support } : {}),
    },
  };
}
