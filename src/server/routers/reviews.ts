import { memberOptions } from './member-options';
import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import type { Prisma } from '@/generated/prisma/client';
import { can, subjectFromSession } from '@/lib/abac';
import { ALL_VERTICALS, isRestaurantVertical } from '@/lib/vertical-catalog';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { admittedBranchIdsFor } from '../pharmacy-access';
import { resolveRestaurantReadBranchIds } from '../restaurant-actor';
import { router, protectedProcedure, hrProcedure, type TRPCContext } from '../trpc';
import { annotateAudit } from '../audit';

/**
 * IMP-HR-04 — performance-review workflow.
 *
 * Two entities (schema already exists):
 *  - ReviewCycle: a named evaluation window (OPEN | CLOSED). HR/Admin manage these.
 *  - Review: one reviewer's evaluation of one subject within a cycle
 *    (DRAFT | SUBMITTED), unique per [cycleId, subjectId, reviewerId].
 *
 * Authorization model:
 *  - Cycle CRUD + reviewer assignment are HR/Admin only (`hrProcedure`, backed by
 *    the ABAC 'hr:access' capability + audited).
 *  - Submitting a review is gated to the *assigned reviewer* inside the resolver.
 *  - Read visibility (`listReviews`) is scoped per role: HR access admits reviews in scope;
 *    a reviewer sees the reviews they were assigned; a subject sees only
 *    SUBMITTED reviews written about them (drafts about you stay private).
 */

// Compact, privacy-safe projection of the people attached to a review.
const personSelect = {
  id: true,
  name: true,
  avatar: true,
  title: true,
  department: true,
} as const;

// Cycle header for a review row.
const cycleSelect = {
  id: true,
  name: true,
  status: true,
  startDate: true,
  endDate: true,
} as const;

const reviewInclude = {
  cycle: { select: cycleSelect },
  subject: { select: personSelect },
  reviewer: { select: personSelect },
} as const;

type ReviewContext = TRPCContext & { session: NonNullable<TRPCContext['session']> };

// Cycles and reviews have no branch column. Use their creator and participants'
// live memberships. Both names and the feedback are returned by each review read.
async function memberScope(ctx: ReviewContext): Promise<Prisma.UserWhereInput> {
  const { organizationId, vertical } = ctx.entitlements;
  if (isRestaurantVertical(vertical)) {
    const ids = await resolveRestaurantReadBranchIds(ctx);
    const branch = { organizationId, active: true, id: { in: ids } };
    return {
      organizationId,
      OR: [
        { id: ctx.session.user.id },
        { restaurantBranchAssignments: { some: { organizationId, branch } } },
        {
          restaurantStaffProfiles: {
            some: { organizationId, status: 'ACTIVE', primaryBranch: branch },
          },
        },
      ],
    };
  }
  switch (vertical) {
    case 'PHARMACY': {
      const ids = [...(await admittedBranchIdsFor(ctx))];
      if (ids.length === 0) return { organizationId, id: { in: [] } };
      return {
        organizationId,
        OR: [
          { id: ctx.session.user.id },
          {
            pharmacyBranchAssignments: {
              some: {
                organizationId,
                active: true,
                branchId: { in: ids },
                branch: { organizationId, active: true },
              },
            },
          },
        ],
      };
    }
    case 'HOSPITALITY':
      return {
        organizationId,
        hotelPropertyAssignments: {
          some: {
            organizationId,
            active: true,
            property: {
              organizationId,
              active: true,
              assignments: {
                some: {
                  organizationId,
                  userId: ctx.session.user.id,
                  active: true,
                },
              },
            },
          },
        },
      };
    default:
      if (ALL_VERTICALS.some((registered) => registered === vertical)) return { organizationId };
      throw new TRPCError({ code: 'FORBIDDEN' });
  }
}

function reviewScope(member: Prisma.UserWhereInput) {
  return { subject: member, reviewer: member };
}

async function lockCycle(tx: Prisma.TransactionClient, organizationId: string, id: string) {
  await tx.$queryRaw`SELECT id FROM review_cycles
    WHERE "organizationId" = ${organizationId} AND id = ${id} FOR NO KEY UPDATE`;
}

async function managementCycle(
  ctx: ReviewContext,
  tx: Prisma.TransactionClient,
  id: string,
  member: Prisma.UserWhereInput
) {
  const where = { organizationId: ctx.entitlements.organizationId, createdBy: member, id };
  if (await tx.reviewCycle.findFirst({ where, select: { id: true } })) {
    await lockCycle(tx, ctx.entitlements.organizationId, id);
    const cycle = await tx.reviewCycle.findFirst({ where });
    if (cycle) return cycle;
  }
  throw new TRPCError({ code: 'NOT_FOUND', message: 'Review cycle not found.' });
}

function setCycleStatus(ctx: ReviewContext, id: string, status: 'CLOSED' | 'OPEN') {
  return ctx.db.$transaction(async (tx) => {
    const member = await memberScope({ ...ctx, db: tx as ScopedDb });
    const cycle = await managementCycle(ctx, tx, id, member);
    if (cycle.status === status) return cycle;
    const updated = await tx.reviewCycle.update({ where: { id }, data: { status } });
    annotateAudit(ctx, {
      targetType: 'ReviewCycle',
      targetId: id,
      targetLabel: cycle.name,
      description: `${status === 'CLOSED' ? 'Closed' : 'Reopened'} review cycle "${cycle.name}"`,
      changes: { status: { before: cycle.status, after: status } },
    });
    return updated;
  });
}

export const reviewsRouter = router({
  memberOptions: hrProcedure.query(async ({ ctx }) => memberOptions(ctx, await memberScope(ctx))),
  /* ---------------------------------------------------------------------------
   * Cycle management — HR / Admin only.
   * ------------------------------------------------------------------------- */

  // Create a new review cycle. The current HR/Admin user is recorded as creator.
  createCycle: hrProcedure
    .input(
      z.object({
        name: z.string().min(1).max(200),
        startDate: z.date(),
        endDate: z.date(),
      })
    )
    .mutation(async ({ ctx, input }) => {
      if (input.endDate < input.startDate) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'The end date must be on or after the start date.',
        });
      }

      const cycle = await ctx.db.reviewCycle.create({
        data: {
          name: input.name.trim(),
          startDate: input.startDate,
          endDate: input.endDate,
          createdById: ctx.session.user.id,
        },
      });

      annotateAudit(ctx, {
        targetType: 'ReviewCycle',
        targetId: cycle.id,
        targetLabel: cycle.name,
        description: `Created review cycle "${cycle.name}"`,
      });

      return cycle;
    }),

  // Admitted cycles with their visible review counts, newest first (HR/Admin overview).
  listCycles: hrProcedure.query(async ({ ctx }) => {
    const member = await memberScope(ctx);
    return ctx.db.reviewCycle.findMany({
      where: { createdBy: member },
      orderBy: { createdAt: 'desc' },
      include: {
        createdBy: { select: { id: true, name: true } },
        _count: { select: { reviews: { where: reviewScope(member) } } },
      },
    });
  }),

  closeCycle: hrProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) => setCycleStatus(ctx, input.id, 'CLOSED')),

  reopenCycle: hrProcedure
    .input(z.object({ id: z.string() }))
    .mutation(({ ctx, input }) => setCycleStatus(ctx, input.id, 'OPEN')),

  // Assign a reviewer to evaluate a subject within a cycle (creates a DRAFT).
  // The composite unique [cycleId, subjectId, reviewerId] prevents duplicates;
  // we use createMany + skipDuplicates for a race-safe insert and surface a clean
  // CONFLICT when the assignment already exists.
  addReview: hrProcedure
    .input(
      z.object({
        cycleId: z.string(),
        subjectId: z.string(),
        reviewerId: z.string(),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.$transaction(async (tx) => {
        const member = await memberScope({ ...ctx, db: tx as ScopedDb });
        const cycle = await managementCycle(ctx, tx, input.cycleId, member);
        if (cycle.status !== 'OPEN') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'Reviewers can only be assigned while the cycle is open.',
          });
        }

        // Both participants must exist (clean error instead of an FK 500).
        const people = await tx.user.findMany({
          where: { AND: [member, { id: { in: [input.subjectId, input.reviewerId] } }] },
          select: { id: true, name: true, role: true, department: true, status: true },
        });
        const byId = new Map(people.map((p) => [p.id, p]));
        const reviewer = byId.get(input.reviewerId);
        if (!byId.has(input.subjectId) || !reviewer) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Subject or reviewer not found.' });
        }

        // A manager may span branches that the reviewer cannot read. Use the
        // same live participant scope that submitReview will use for this draft.
        const reviewerScope = await memberScope({
          ...ctx,
          db: tx as ScopedDb,
          session: { ...ctx.session, user: { ...ctx.session.user, ...reviewer } },
        });
        const subject = await tx.user.findFirst({
          where: { AND: [reviewerScope, { id: input.subjectId }] },
          select: { id: true },
        });
        if (!subject) {
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Subject or reviewer not found.' });
        }

        // Race-safe insert; count === 0 means the assignment already existed.
        const result = await tx.review.createMany({
          data: [
            {
              cycleId: input.cycleId,
              subjectId: input.subjectId,
              reviewerId: input.reviewerId,
            },
          ],
          skipDuplicates: true,
        });
        if (result.count === 0) {
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'That reviewer is already assigned to evaluate this person in this cycle.',
          });
        }

        const review = await tx.review.findUnique({
          where: {
            cycleId_subjectId_reviewerId: {
              cycleId: input.cycleId,
              subjectId: input.subjectId,
              reviewerId: input.reviewerId,
            },
          },
          include: reviewInclude,
        });

        annotateAudit(ctx, {
          targetType: 'Review',
          targetId: review?.id,
          targetLabel: `${byId.get(input.reviewerId)?.name} → ${byId.get(input.subjectId)?.name}`,
          description: `Assigned ${byId.get(input.reviewerId)?.name} to review ${byId.get(input.subjectId)?.name} in "${cycle.name}"`,
        });

        return review;
      })
    ),

  /* ---------------------------------------------------------------------------
   * Reviewer / subject facing.
   * ------------------------------------------------------------------------- */

  // Record the assigned reviewer’s first submission. A retry returns that record, even
  // after the cycle has closed.
  submitReview: protectedProcedure
    .input(
      z.object({
        id: z.string(),
        rating: z.number().int().min(1).max(5),
        strengths: z.string().max(5000).optional(),
        improvements: z.string().max(5000).optional(),
        comments: z.string().max(5000).optional(),
      })
    )
    .mutation(({ ctx, input }) =>
      ctx.db.$transaction(async (tx) => {
        const member = await memberScope({ ...ctx, db: tx as ScopedDb });
        const where = { ...reviewScope(member), id: input.id, reviewerId: ctx.session.user.id };
        const assigned = await tx.review.findFirst({ where, select: { cycleId: true } });
        if (!assigned) throw new TRPCError({ code: 'NOT_FOUND', message: 'Review not found.' });
        await lockCycle(tx, ctx.entitlements.organizationId, assigned.cycleId);
        const review = await tx.review.findFirst({
          where: { ...where, cycleId: assigned.cycleId },
          include: reviewInclude,
        });
        if (!review) throw new TRPCError({ code: 'NOT_FOUND', message: 'Review not found.' });
        if (review.status === 'SUBMITTED') return review;
        if (review.cycle.status !== 'OPEN') {
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'This review cycle is closed.',
          });
        }

        const updated = await tx.review.update({
          where: { ...where, cycleId: assigned.cycleId, status: 'DRAFT' },
          data: {
            rating: input.rating,
            strengths: input.strengths?.trim() || null,
            improvements: input.improvements?.trim() || null,
            comments: input.comments?.trim() || null,
            status: 'SUBMITTED',
            submittedAt: new Date(),
          },
          include: reviewInclude,
        });

        annotateAudit(ctx, {
          targetType: 'Review',
          targetId: updated.id,
          targetLabel: updated.subject.name,
          description: `Submitted review of ${updated.subject.name} for "${review.cycle.name}"`,
          changes: { status: { before: review.status, after: 'SUBMITTED' } },
        });

        return updated;
      })
    ),

  // List reviews, scoped to what the caller is allowed to see:
  //  - HR access: reviews whose participants are in scope.
  //  - everyone else: reviews they were assigned to write, OR SUBMITTED reviews
  //    written about them. (DRAFT feedback about you is never exposed.)
  listReviews: protectedProcedure
    .input(z.object({ cycleId: z.string().optional() }).optional())
    .query(async ({ ctx, input }) => {
      const me = ctx.session.user.id;
      const cycleFilter = input?.cycleId ? { cycleId: input.cycleId } : {};

      const member = await memberScope(ctx);
      const hr = await can(subjectFromSession(ctx.session.user), 'hr:access', undefined, {
        db: ctx.db,
        source: 'TRPC',
        ip: ctx.requestMeta.ip,
      });
      const where = {
        ...cycleFilter,
        ...reviewScope(member),
        ...(!hr && { OR: [{ reviewerId: me }, { subjectId: me, status: 'SUBMITTED' }] }),
      };

      return ctx.db.review.findMany({
        where,
        include: reviewInclude,
        orderBy: [{ createdAt: 'desc' }],
      });
    }),

  // Convenience for the employee surface: reviews I still need to fill in, plus
  // submitted feedback written about me.
  myReviews: protectedProcedure.query(async ({ ctx }) => {
    const me = ctx.session.user.id;

    const scope = reviewScope(await memberScope(ctx));
    const [assigned, aboutMe] = await Promise.all([
      // Everything assigned to me (DRAFT to complete + my own submitted ones).
      ctx.db.review.findMany({
        where: { ...scope, reviewerId: me },
        include: reviewInclude,
        orderBy: [{ status: 'asc' }, { createdAt: 'desc' }],
      }),
      // Only SUBMITTED feedback about me is visible to the subject.
      ctx.db.review.findMany({
        where: { ...scope, subjectId: me, status: 'SUBMITTED' },
        include: reviewInclude,
        orderBy: { submittedAt: 'desc' },
      }),
    ]);

    return { assigned, aboutMe };
  }),
});
