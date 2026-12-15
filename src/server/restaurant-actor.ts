import { TRPCError } from '@trpc/server';

import { can, subjectFromSession } from '@/lib/abac';
import { assertInOrganization } from '@/server/org-refs';
import type { TRPCContext } from '@/server/trpc';

const ACTOR_DENIED = new TRPCError({
  code: 'FORBIDDEN',
  message: 'Your account is not linked to an active staff profile authorized for this branch.',
});

/**
 * Resolve an authenticated web user to one eligible in-tenant restaurant actor.
 * Inactive branches may be allowed for history and terminal lifecycle transitions;
 * operational writes require active branches by default.
 */
export async function resolveRestaurantActor(
  ctx: TRPCContext,
  branchIds: string[],
  options: { allowInactiveBranches?: boolean } = {}
) {
  const user = ctx.session?.user;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });

  const actors = await ctx.db.restaurantStaffProfile.findMany({
    where: { userId: user.id, status: 'ACTIVE' },
    select: { id: true, primaryBranchId: true },
    orderBy: { id: 'asc' },
    take: 2,
  });
  if (actors.length !== 1) throw ACTOR_DENIED;
  const actor = actors[0]!;

  const requiredBranchIds = [...new Set(branchIds)];
  const assigned = await ctx.db.restaurantBranchAssignment.findMany({
    where: { userId: user.id, branchId: { in: requiredBranchIds } },
    select: { branchId: true },
  });
  const authorizedBranchIds = new Set(assigned.map(({ branchId }) => branchId));
  if (actor.primaryBranchId) authorizedBranchIds.add(actor.primaryBranchId);

  const assignedToEveryBranch = requiredBranchIds.every((branchId) =>
    authorizedBranchIds.has(branchId)
  );
  if (!assignedToEveryBranch) {
    const configuresAllBranches = await can(
      subjectFromSession(user),
      'restaurant:configure',
      undefined,
      { db: ctx.db, source: 'TRPC', ip: ctx.requestMeta.ip }
    );
    if (!configuresAllBranches) throw ACTOR_DENIED;
  }

  const organizationId = ctx.entitlements?.organizationId ?? user.organizationId;
  if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });
  await assertInOrganization(ctx.db.restaurantBranch, organizationId, requiredBranchIds, {
    active: options.allowInactiveBranches ? undefined : true,
  });
  return { staffProfileId: actor.id };
}

/**
 * Derive the active branches a reader may query. Customer directory, detail,
 * and export can also use tenant-wide scope (undefined) for authorized readers,
 * so customers without branch history and records from inactive branches count.
 */
export function resolveRestaurantReadBranchIds(ctx: TRPCContext): Promise<string[]>;
export function resolveRestaurantReadBranchIds(
  ctx: TRPCContext,
  purpose: 'customer-records'
): Promise<string[] | undefined>;
export async function resolveRestaurantReadBranchIds(
  ctx: TRPCContext,
  purpose?: 'customer-records'
): Promise<string[] | undefined> {
  const user = ctx.session?.user;
  if (!user) throw new TRPCError({ code: 'UNAUTHORIZED' });

  const actors = await ctx.db.restaurantStaffProfile.findMany({
    where: { userId: user.id, status: 'ACTIVE' },
    select: { id: true, primaryBranchId: true },
    orderBy: { id: 'asc' },
    take: 2,
  });
  if (actors.length !== 1 && !(purpose === 'customer-records' && actors.length === 0)) {
    throw ACTOR_DENIED;
  }

  const organizationId = ctx.entitlements?.organizationId ?? user.organizationId;
  if (!organizationId) throw new TRPCError({ code: 'UNAUTHORIZED' });

  const configuresAllBranches = await can(
    subjectFromSession(user),
    'restaurant:configure',
    undefined,
    {
      db: ctx.db,
      source: 'TRPC',
      ip: ctx.requestMeta.ip,
    }
  );
  if (purpose === 'customer-records') {
    if (configuresAllBranches && actors.length === 1) return undefined;
    if (configuresAllBranches && actors.length === 0) {
      const owner = await ctx.db.user.findFirst({
        where: {
          id: user.id,
          organizationId,
          status: 'ACTIVE',
          role: 'ADMIN',
          organizationRole: { key: 'owner', isSystem: true },
        },
        select: { id: true },
      });
      if (owner) return undefined;
    }
    if (actors.length !== 1) throw ACTOR_DENIED;
  }
  const assigned = configuresAllBranches
    ? []
    : await ctx.db.restaurantBranchAssignment.findMany({
        where: { userId: user.id },
        select: { branchId: true },
      });
  const candidateIds = configuresAllBranches
    ? undefined
    : ([
        ...new Set(
          [actors[0]!.primaryBranchId, ...assigned.map(({ branchId }) => branchId)].filter(Boolean)
        ),
      ] as string[]);
  const branches = await ctx.db.restaurantBranch.findMany({
    where: {
      organizationId,
      active: true,
      ...(candidateIds ? { id: { in: candidateIds } } : {}),
    },
    select: { id: true },
  });
  if (branches.length === 0) throw ACTOR_DENIED;
  return branches.map(({ id }) => id);
}
