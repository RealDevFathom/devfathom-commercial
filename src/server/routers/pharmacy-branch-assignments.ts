import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { hasAllCapabilityAccess } from '@/lib/abac/owner-access';
import { Prisma } from '@/generated/prisma/client';
import { OPEN_ATTEMPT_STATUSES } from '@/lib/pharmacy/card-terminal/open-attempts';
import { ACTIVE_STATUSES } from '@/lib/auth/session-state';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import { annotateAudit } from '@/server/audit';
import { branchReach, SWITCHED_PATH_REACH } from '@/lib/pharmacy/branch-admission';

import { adminProcedure, assertModuleLicensed, router, type TRPCContext } from '../trpc';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';

const PHARMACY_ASSIGNABLE_ROLE_KEYS = new Set(PHARMACY_ROLE_TEMPLATES.map((role) => role.key));

const memberSelect = {
  id: true,
  name: true,
  email: true,
  organizationRole: {
    select: {
      key: true,
      name: true,
      permissions: { select: { capability: true, effect: true } },
    },
  },
} as const;

type AssignableRole = {
  key: string;
  name: string;
  permissions: { capability: string; effect: string }[];
};

function pharmacyOrganizationId(ctx: TRPCContext): string {
  const organizationId = ctx.entitlements?.organizationId;
  const user = ctx.session?.user;
  if (!organizationId || !user?.id) throw new TRPCError({ code: 'UNAUTHORIZED' });
  if (
    ctx.organization?.vertical !== 'PHARMACY' ||
    ctx.organization.id !== organizationId ||
    user.organizationId !== organizationId
  ) {
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
  }
  return organizationId;
}

function pharmacyCapability(capability: string): boolean {
  return (
    capability === '*' || capability.startsWith('pharmacy.') || capability.startsWith('pharmacy:')
  );
}

export function mayAssignPharmacyBranch(role: AssignableRole | null): boolean {
  if (!role) return false;
  if (PHARMACY_ASSIGNABLE_ROLE_KEYS.has(role.key)) return true;
  return role.permissions.some(
    (rule) => rule.effect === 'ALLOW' && pharmacyCapability(rule.capability)
  );
}

async function assignableMember(ctx: TRPCContext, organizationId: string, userId: string) {
  const member = await ctx.db.user.findFirst({
    where: {
      id: userId,
      organizationId,
      status: { in: [...ACTIVE_STATUSES] as Array<'ACTIVE' | 'ON_LEAVE'> },
    },
    select: memberSelect,
  });
  if (!member || !mayAssignPharmacyBranch(member.organizationRole)) return null;
  return member;
}

/** DEV-907: owner authority comes from the live member row, never the session role. */
async function isOwner(
  ctx: TRPCContext,
  organizationId: string,
  db: Pick<TRPCContext['db'], 'user'> = ctx.db
): Promise<boolean> {
  const actor = await db.user.findFirst({
    where: { id: ctx.session!.user.id, organizationId },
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
  // Owner means all-capability access AND role ADMIN, as `assertCanKeepConvertedBranchAccess`
  // and the branch reach rule define it.
  return Boolean(actor && actor.role === 'ADMIN' && hasAllCapabilityAccess(actor));
}

export const BRANCH_ASSIGNMENT_AUTHORITY_REFUSAL =
  'Only the owner, or someone the owner has given all-branch access, can change who works at a branch.';
/**
 * For someone whose all-branches access was written by the administrator conversion and the owner
 * has not kept yet: the same refusal, and the plain way out. Assigning never counts such access.
 */
export const BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL =
  'Your all-branch access is waiting for the owner to confirm it. Ask the owner to open Team and choose Keep access. If your pharmacy has no owner yet, ask DevFathom support to set one.';
export const BRANCH_ASSIGNMENT_SELF_REFUSAL = 'You cannot assign yourself to a branch.';

/**
 * OW4: who may assign or unassign. `admin:access` says who may open the screen; changing who
 * works at a branch is the owner's power, and the owner can hand it on only through the exact
 * all-branches grant. A role ADMIN or an `admin:access` holder alone may not. The
 * narrow reach is used on purpose: a grant the administrator conversion wrote and the owner has
 * not yet kept does not let anyone hand reach on to others.
 * The returned reach is the widest the person may give: they can never assign someone to a branch
 * they do not reach themselves.
 */
async function assignmentAuthority(ctx: TRPCContext, organizationId: string) {
  const actor = { organizationId, actorId: ctx.session!.user.id };
  const reach = await branchReach(ctx.db, actor);
  if (!reach.organisationWide) {
    // Not loosened: this only chooses which plain refusal to give. A conversion grant that is
    // still waiting for the owner counts for nothing here, so say who can confirm it.
    const waiting = await branchReach(ctx.db, actor, undefined, {
      countUnacknowledgedConversion: true,
    });
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: waiting.organisationWide
        ? BRANCH_ASSIGNMENT_AWAITING_OWNER_REFUSAL
        : BRANCH_ASSIGNMENT_AUTHORITY_REFUSAL,
    });
  }
  return reach;
}

export const pharmacyBranchAssignmentsRouter = router({
  cashModes: adminProcedure.query(async ({ ctx }) => {
    assertModuleLicensed(ctx, 'pharmacy-core');
    const organizationId = pharmacyOrganizationId(ctx);
    if (ctx.support || ctx.session.user.isSupportSession || !(await isOwner(ctx, organizationId)))
      return null;
    return ctx.db.pharmacyBranch.findMany({
      where: { organizationId, active: true },
      select: { id: true, name: true, code: true, cashShiftsEnabled: true },
      orderBy: [{ name: 'asc' }, { code: 'asc' }],
    });
  }),

  setCashMode: adminProcedure
    .input(z.strictObject({ branchId: z.string().trim().min(1).max(128), enabled: z.boolean() }))
    .mutation(async ({ ctx, input }) => {
      assertModuleLicensed(ctx, 'pharmacy-core');
      const organizationId = pharmacyOrganizationId(ctx);
      const actorId = ctx.session.user.id;
      const forbidden = () =>
        new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the pharmacy owner can change how a branch closes.',
        });
      if (ctx.support || ctx.session.user.isSupportSession) throw forbidden();
      return ctx.db.$transaction(async (tx) => {
        await tx.$queryRaw(
          Prisma.sql`SELECT id FROM users WHERE id = ${actorId} AND "organizationId" = ${organizationId} FOR SHARE`
        );
        if (!(await isOwner(ctx, organizationId, tx))) throw forbidden();
        const where = { organizationId, id: input.branchId, active: true };
        const branch = await tx.pharmacyBranch.findFirst({
          where,
          select: { cashShiftsEnabled: true },
        });
        if (!branch)
          throw new TRPCError({
            code: 'NOT_FOUND',
            message: 'Choose an active branch in this pharmacy.',
          });
        if (branch.cashShiftsEnabled !== input.enabled) {
          // Drawer opening and terminal preflight hold the shared side through commit.
          await tx.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_branches
            WHERE id = ${input.branchId} AND "organizationId" = ${organizationId} FOR UPDATE`);
          const scope = { organizationId, branchId: input.branchId };
          if (
            await tx.pharmacyCardTerminalAttempt.count({
              where: { ...scope, status: { in: [...OPEN_ATTEMPT_STATUSES] } },
            })
          )
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                'A card payment at this branch is still being finished. Settle or resolve it, then change how the branch closes.',
            });
          const open = { ...scope, status: 'OPEN' as const };
          if (await tx.pharmacyCashShift.count({ where: open }))
            throw new TRPCError({
              code: 'CONFLICT',
              message:
                'Close the open cash shifts and drawers at this branch before changing how it closes.',
            });
          if (await tx.pharmacyDrawerSession.count({ where: open }))
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'Close the open drawers at this branch before changing how it closes.',
            });

          const updated = await tx.pharmacyBranch.updateMany({
            where: { ...where, cashShiftsEnabled: branch.cashShiftsEnabled },
            data: { cashShiftsEnabled: input.enabled },
          });
          if (!updated.count)
            throw new TRPCError({
              code: 'CONFLICT',
              message: 'The branch changed while you were editing. Reload and try again.',
            });
          await tx.auditLog.create({
            data: {
              organizationId,
              actorId,
              actorType: 'USER',
              source: 'TRPC',
              category: 'PHARMACY',
              operation: 'UPDATE',
              action: 'pharmacy.branch.cashMode',
              targetType: 'PharmacyBranch',
              targetId: input.branchId,
              outcome: 'SUCCESS',
              changes: {
                cashShiftsEnabled: { before: branch.cashShiftsEnabled, after: input.enabled },
              },
            },
          });
        }
        return { enabled: input.enabled };
      });
    }),

  /** DEV-907: the owner's "also in stock at another branch" counter switch. */
  otherBranchAvailability: adminProcedure.query(async ({ ctx }) => {
    const organizationId = pharmacyOrganizationId(ctx);
    const [organization, owner] = await Promise.all([
      ctx.db.organization.findUnique({
        where: { id: organizationId },
        select: { pharmacyOtherBranchAvailability: true },
      }),
      isOwner(ctx, organizationId),
    ]);
    return {
      enabled: organization?.pharmacyOtherBranchAvailability === true,
      canChange: owner,
    };
  }),

  /** DEV-907: only the owner turns the line on or off; every change is audited. */
  setOtherBranchAvailability: adminProcedure
    .input(z.object({ enabled: z.boolean() }).strict())
    .mutation(async ({ ctx, input }) => {
      const organizationId = pharmacyOrganizationId(ctx);
      // DEV-1053: owner only means the owner's own session. A support session acting as the
      // owner is refused before anything is read or written, as `setCashMode` refuses it.
      if (
        ctx.support ||
        ctx.session.user.isSupportSession ||
        !(await isOwner(ctx, organizationId))
      ) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'Only the owner can change this setting.',
        });
      }
      const saved = await ctx.db.organization.update({
        where: { id: organizationId },
        data: { pharmacyOtherBranchAvailability: input.enabled },
        select: { pharmacyOtherBranchAvailability: true },
      });
      annotateAudit(ctx, {
        operation: 'UPDATE',
        targetType: 'Organization',
        targetId: organizationId,
        description: `${saved.pharmacyOtherBranchAvailability ? 'Turned on' : 'Turned off'} other-branch availability at the counter`,
        metadata: { pharmacyOtherBranchAvailability: saved.pharmacyOtherBranchAvailability },
      });
      return { enabled: saved.pharmacyOtherBranchAvailability };
    }),

  list: adminProcedure.query(async ({ ctx }) => {
    const organizationId = pharmacyOrganizationId(ctx);
    // OW4: only the branches the person reaches (every branch for the owner or an all-branches
    // holder), and only the assignments at those branches.
    const reach = await branchReach(
      ctx.db,
      { organizationId, actorId: ctx.session!.user.id },
      undefined,
      SWITCHED_PATH_REACH
    );
    const reached = { in: reach.branchIds };
    // The same narrow decision `assign` and `unassign` make, so the screen can hide what the
    // server would refuse. The server still decides.
    const mayAssign = (await branchReach(ctx.db, { organizationId, actorId: ctx.session!.user.id }))
      .organisationWide;
    const currentUserId = ctx.session!.user.id;
    const [branches, people, rows] = await Promise.all([
      ctx.db.pharmacyBranch.findMany({
        where: { organizationId, active: true, id: reached },
        select: { id: true, code: true, name: true },
        orderBy: { name: 'asc' },
      }),
      ctx.db.user.findMany({
        where: {
          organizationId,
          status: { in: [...ACTIVE_STATUSES] as Array<'ACTIVE' | 'ON_LEAVE'> },
        },
        select: memberSelect,
        orderBy: { name: 'asc' },
      }),
      ctx.db.pharmacyBranchAssignment.findMany({
        where: { organizationId, active: true, branchId: reached },
        select: { id: true, branchId: true, userId: true },
        orderBy: { createdAt: 'asc' },
      }),
    ]);
    const members = people.flatMap((person) =>
      mayAssignPharmacyBranch(person.organizationRole) && person.id !== currentUserId
        ? [
            {
              id: person.id,
              name: person.name,
              email: person.email,
              roleName: person.organizationRole?.name ?? 'Member',
            },
          ]
        : []
    );
    const branchName = new Map(branches.map((branch) => [branch.id, branch.name]));
    // The caller is left out of the dropdown, not out of the list: their own assignments still show.
    const memberName = new Map(
      people
        .filter((person) => mayAssignPharmacyBranch(person.organizationRole))
        .map((person) => [person.id, person.name])
    );
    return {
      mayAssign,
      currentUserId,
      branches,
      members,
      assignments: rows.flatMap((row) => {
        const userName = memberName.get(row.userId);
        const assignedBranch = branchName.get(row.branchId);
        if (!userName || !assignedBranch) return [];
        return [
          {
            id: row.id,
            branchId: row.branchId,
            userId: row.userId,
            branchName: assignedBranch,
            userName,
          },
        ];
      }),
    };
  }),

  assign: adminProcedure
    .meta(refuseSupportSession)
    .input(
      z
        .object({
          branchId: z.string().trim().min(1).max(128),
          userId: z.string().trim().min(1).max(128),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      const organizationId = pharmacyOrganizationId(ctx);
      const reach = await assignmentAuthority(ctx, organizationId);
      // Nobody, the owner included, gives themselves a branch: a person's own reach is set by
      // someone else.
      if (input.userId === ctx.session!.user.id)
        throw new TRPCError({ code: 'FORBIDDEN', message: BRANCH_ASSIGNMENT_SELF_REFUSAL });
      if (!reach.branchIds.includes(input.branchId)) {
        throw new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' });
      }
      const member = await assignableMember(ctx, organizationId, input.userId);
      if (!member) {
        throw new TRPCError({
          code: 'FORBIDDEN',
          message: 'That member cannot be assigned to a pharmacy branch.',
        });
      }
      const row = await ctx.db.pharmacyBranchAssignment.upsert({
        where: {
          organizationId_branchId_userId: {
            organizationId,
            branchId: input.branchId,
            userId: input.userId,
          },
        },
        create: {
          organizationId,
          branchId: input.branchId,
          userId: input.userId,
          active: true,
        },
        update: { active: true },
        select: { id: true },
      });
      annotateAudit(ctx, {
        targetType: 'PharmacyBranchAssignment',
        targetId: row.id,
        metadata: { action: 'assign', branchId: input.branchId, userId: input.userId },
      });
      return { id: row.id };
    }),

  unassign: adminProcedure
    .meta(refuseSupportSession)
    .input(z.object({ assignmentId: z.string().trim().min(1).max(128) }).strict())
    .mutation(async ({ ctx, input }) => {
      const organizationId = pharmacyOrganizationId(ctx);
      const reach = await assignmentAuthority(ctx, organizationId);
      const row = await ctx.db.pharmacyBranchAssignment.findFirst({
        where: { id: input.assignmentId, organizationId, active: true },
        select: { id: true, branchId: true, userId: true },
      });
      // A branch outside the person's reach reads as absent.
      if (!row || !reach.branchIds.includes(row.branchId))
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Assignment was not found.' });
      await ctx.db.pharmacyBranchAssignment.update({
        where: { id: row.id },
        data: { active: false },
      });
      annotateAudit(ctx, {
        targetType: 'PharmacyBranchAssignment',
        targetId: row.id,
        metadata: { action: 'unassign', branchId: row.branchId, userId: row.userId },
      });
      return { id: row.id };
    }),
});
