import {
  ALL_BRANCHES_CAPABILITY,
  ALL_BRANCHES_ROLE_REFUSAL,
} from '@/lib/abac/pharmacy-sub-role-weight';
import { TRPCError } from '@trpc/server';
import { can, subjectFromSession } from '@/lib/abac';
import { capabilityMatches } from '@/lib/abac/capabilities';
import { ALL_ACTIONS, type Action } from '@/lib/abac/policies';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { isAccessOwner, loadAccessParty } from '@/lib/team/pharmacy-access-guard';

type CanDb = NonNullable<Parameters<typeof can>[3]>['db'];
type SessionUser = Parameters<typeof subjectFromSession>[0];

const ACTION_NAMES: ReadonlySet<string> = new Set(ALL_ACTIONS);

/**
 * #435: `admin:access` lets a member into the admin procedures, but granting or
 * revoking a role is its own `team:setRole` capability. Every server path that
 * assigns, changes or creates a member's role, or edits a role's permission
 * set, goes through this one check so a custom role or DENY override is
 * enforced before any role is written.
 */
export async function assertCanSetRole(
  user: SessionUser,
  db: CanDb,
  resource: { type: 'User'; id?: string; targetRole?: string } = { type: 'User' }
) {
  const allowed = await can(subjectFromSession(user), 'team:setRole', resource, {
    source: 'TRPC',
    db,
  });
  if (!allowed) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'You do not have permission to change member roles.',
    });
  }
}

/** The capabilities a role grants (ALLOW) that the actor would be handing out. */
export function allowedCapabilities(
  permissions: readonly { capability: string; effect: string }[]
): string[] {
  return permissions.filter((row) => row.effect === 'ALLOW').map((row) => row.capability);
}

/**
 * A `*` or `ns:*` grant hands out every action it matches, so expand it and
 * require the actor to hold each one. Exact capabilities that are not known
 * actions are dropped (see assertHoldsCapabilities).
 */
export function expandGrantedActions(capabilities: readonly string[]): string[] {
  const expanded = new Set<string>();
  for (const capability of new Set(capabilities)) {
    if (ACTION_NAMES.has(capability)) expanded.add(capability);
    else if (capability === '*' || capability.endsWith(':*')) {
      for (const action of ALL_ACTIONS) {
        if (capabilityMatches(capability, action, 'ALLOW')) expanded.add(action);
      }
    }
  }
  return [...expanded];
}

/** The workspace owner holds every capability by definition. */
export async function isWorkspaceOwner(
  user: { id: string; organizationId?: string },
  db: CanDb
): Promise<boolean> {
  if (!user.organizationId) return false;
  const scoped = db as unknown as ScopedDb;
  const now = new Date();
  // A lookup that fails only means the actor is not proven to be the owner.
  return loadAccessParty(scoped, user.organizationId, user.id, now)
    .then((party) => (party ? isAccessOwner(scoped, party, now) : false))
    .catch(() => false);
}

/**
 * Nobody may grant a permission they do not hold themselves. The workspace
 * owner holds every capability by definition (the same rule the pharmacy access
 * guard applies), so only a non-owner is checked. Capabilities that are not
 * known ABAC actions (legacy or pharmacy-specific keys) are not evaluable here
 * and are left to their own guards.
 */
export async function assertHoldsCapabilities(
  user: SessionUser & { organizationId?: string },
  db: CanDb,
  capabilities: readonly string[]
) {
  // OW2: the all-branches ability is given to a person, never to a role: not even by the owner.
  if (capabilities.includes(ALL_BRANCHES_CAPABILITY))
    throw new TRPCError({ code: 'FORBIDDEN', message: ALL_BRANCHES_ROLE_REFUSAL });
  const evaluable = expandGrantedActions(capabilities);
  if (evaluable.length === 0) return;
  if (await isWorkspaceOwner(user, db)) return;
  const subject = subjectFromSession(user);
  for (const capability of evaluable) {
    if (!(await can(subject, capability as Action, undefined, { source: 'TRPC', db }))) {
      throw new TRPCError({
        code: 'FORBIDDEN',
        message: 'You cannot grant a permission you do not hold yourself.',
      });
    }
  }
}
