import { can, subjectFromSession, type Action } from '@/lib/abac';
import { capabilityMatches, decideFromRules } from '@/lib/abac/capabilities';
import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { RESET_PARTY_SELECT, ROLE_RANK, type ResetParty } from '@/lib/auth/admin-password-reset';
import { ACTIVE_STATUSES } from '@/lib/auth/session-state';
import type { Prisma } from '@/generated/prisma/client';

type Rule = { capability: string; effect: string };

type Issuer = ResetParty & {
  can: (
    action: Action,
    resource?: { type: 'User'; id?: string; targetRole: string }
  ) => Promise<boolean>;
  /** Restaurant staff invitations have a separate, restricted issuer gate. */
  restaurantInvitation?: boolean;
};

type GrantedRole = {
  id?: string;
  role: string;
  permissions?: readonly Rule[];
  /** A refresh can revoke access even when the resulting role is baseline. */
  changesRole?: boolean;
};

function covers(rule: string, capability: string): boolean {
  if (!capability.endsWith('*')) return capabilityMatches(rule, capability, 'DENY');
  return (
    rule === '*' ||
    rule === capability ||
    (rule.endsWith(':*') && capability.startsWith(rule.slice(0, -1)))
  );
}

export async function canGrantRole(issuer: Issuer, role: GrantedRole): Promise<boolean> {
  if (!issuer.status || !ACTIVE_STATUSES.has(issuer.status)) return false;
  const rules = [...issuer.permissionOverrides, ...(issuer.organizationRole?.permissions ?? [])];
  if (rules.some((rule) => rule.capability === '*' && rule.effect === 'DENY')) return false;

  const admin = await issuer.can('admin:access');
  const staff = issuer.restaurantInvitation && (await issuer.can('staff:manage'));
  if (!admin && !staff) return false;

  const targetRank = ROLE_RANK[role.role];
  const owner = hasAllCapabilityAccess(issuer);
  if (!targetRank || (!owner && targetRank > (ROLE_RANK[issuer.role] ?? 0))) return false;

  const resource = {
    type: 'User' as const,
    ...(role.id ? { id: role.id } : {}),
    targetRole: role.role,
  };
  const permissions = role.permissions ?? [];
  const grants = permissions.filter(({ effect }) => effect === 'ALLOW');
  const needsRoleGrant = role.changesRole || role.role !== 'EMPLOYEE' || role.permissions != null;
  if (needsRoleGrant) {
    if (decideFromRules(rules, 'team:setRole') === false) return false;
    const staffGrant = staff && role.role === 'EMPLOYEE' && !role.changesRole;
    if (!staffGrant && !(await issuer.can('team:setRole', resource))) return false;
  }

  for (const { capability } of grants) {
    if (decideFromRules(rules, capability) === false) return false;
    if (
      rules.some(
        (rule) =>
          rule.effect === 'DENY' &&
          (covers(rule.capability, capability) ||
            (capability.endsWith('*') && covers(capability, rule.capability)))
      )
    )
      return false;
    if (capability === '*') {
      if (!owner) return false;
    } else if (capability.endsWith(':*')) {
      if (
        !owner &&
        !rules.some((rule) => rule.effect === 'ALLOW' && covers(rule.capability, capability))
      )
        return false;
    } else if (!owner && !(await issuer.can(capability as Action))) {
      return false;
    }
  }
  return true;
}

export async function loadRoleGrantIssuer(
  db: Prisma.TransactionClient,
  id: string,
  now: Date = new Date()
): Promise<Issuer | null> {
  const user = await db.user.findUnique({
    where: { id },
    select: {
      ...RESET_PARTY_SELECT,
      permissionOverrides: {
        where: { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        select: { capability: true, effect: true },
      },
    },
  });
  if (!user) return null;
  const subject = subjectFromSession({ id, ...user });
  return {
    ...user,
    can: (action, resource) => can(subject, action, resource, { db, now, source: 'TRPC' }),
  };
}
