import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { Prisma } from '@/generated/prisma/client';
import { annotateAuditBranch } from '../audit-branch';
import { assertProcurementBranch } from '../pharmacy-procurement-scope';
import { assertInOrganization } from '../org-refs';
import {
  denyByDefaultProcedure,
  publicProcedure,
  router,
  type ProcedureMeta,
  type TRPCContext,
} from '../trpc';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import {
  SupplierLinkError,
  getSupplierActionPage,
  issueSupplierActionLink,
  recordManualSupplierEvidence,
  submitSupplierEvidence,
} from '@/lib/pharmacy/supplier-action-links';
import { supplierLinkGetInput, supplierLinkSubmitInput } from '@/lib/auth/anonymous-inputs';

const id = z.string().trim().min(1).max(200);
const kind = z.enum([
  'ACKNOWLEDGEMENT',
  'REJECTION',
  'PARTIAL_ACCEPTANCE',
  'ETA',
  'SUBSTITUTION_PROPOSAL',
]);
const genericLinkError = () =>
  new TRPCError({
    code: 'NOT_FOUND',
    message: 'This supplier link is invalid, expired, or revoked.',
  });
/**
 * PR J (#979): issuing, revoking and acting on supplier links is procurement
 * work. Every staff procedure is deny-by-default with `pharmacy:procurement`,
 * and the branch must be an active branch the caller is assigned to (or the
 * caller is a live tenant owner), not merely a branch of the tenant.
 */
const staff = denyByDefaultProcedure;
const PROCUREMENT = { capabilities: ['pharmacy:procurement'] } as const satisfies ProcedureMeta;

async function assertBranch(ctx: TRPCContext, branchId: string) {
  await assertProcurementBranch(ctx, branchId);
}

function mapError(error: unknown): never {
  if (!(error instanceof SupplierLinkError)) throw error;
  if (error.reason === 'EXPIRY_NOT_FUTURE')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Expiry must be in the future.' });
  if (error.reason === 'EXPIRY_TOO_LATE')
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'Expiry must be within 30 days.' });
  if (error.reason === 'INVALID_LINK' || error.exhausted) throw genericLinkError();
  throw new TRPCError({
    code:
      error.reason === 'LINK_LIMIT_EXCEEDED'
        ? 'TOO_MANY_REQUESTS'
        : error.reason === 'IDEMPOTENCY_CONFLICT'
          ? 'CONFLICT'
          : 'BAD_REQUEST',
    message: error.reason,
  });
}

export const pharmacySupplierLinksRouter = router({
  get: publicProcedure.input(supplierLinkGetInput).query(async ({ ctx, input }) => {
    try {
      return await getSupplierActionPage(ctx.db, input.token);
    } catch (error) {
      mapError(error);
    }
  }),
  submit: publicProcedure.input(supplierLinkSubmitInput).mutation(async ({ ctx, input }) => {
    try {
      const result = await submitSupplierEvidence(ctx.db, input);
      return ctx.session?.user
        ? result
        : { id: result.id, kind: result.kind, version: result.version };
    } catch (error) {
      mapError(error);
    }
  }),
  createRelationship: staff
    .meta(PROCUREMENT)
    .input(z.object({ branchId: id, supplierId: id }).strict())
    .mutation(async ({ ctx, input }) => {
      await assertBranch(ctx, input.branchId);
      await assertInOrganization(ctx.db.pharmacySupplier, ctx.entitlements.organizationId, [
        input.supplierId,
      ]);
      return ctx.db.pharmacySupplierRelationship.create({
        data: { ...input, organizationId: ctx.entitlements.organizationId },
      });
    }),
  issue: staff
    .meta(refuseSupportSession)
    .meta(PROCUREMENT)
    .input(
      z
        .object({
          branchId: id,
          relationshipId: id,
          purchaseOrderId: id,
          expiresAt: z.date().optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await assertBranch(ctx, input.branchId);
      try {
        return await issueSupplierActionLink(ctx.db, {
          ...input,
          organizationId: ctx.entitlements.organizationId,
          actorUserId: ctx.session.user.id,
        });
      } catch (error) {
        if (error instanceof SupplierLinkError && error.reason === 'ORDER_NOT_OPEN')
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message:
              'Only approved, sent or receiving orders with items still to arrive can have a supplier link.',
          });
        mapError(error);
      }
    }),
  revoke: staff
    .meta(refuseSupportSession)
    .meta(PROCUREMENT)
    .input(z.object({ linkId: id }).strict())
    .mutation(async ({ ctx, input }) => {
      // The link's own branch is the boundary: a caller may revoke only links
      // issued at a branch they are assigned to.
      const link = await ctx.db.pharmacySupplierActionLink.findFirst({
        where: { id: input.linkId, organizationId: ctx.entitlements.organizationId },
        select: { id: true, branchId: true },
      });
      if (!link) throw genericLinkError();
      annotateAuditBranch(ctx, link.branchId);
      try {
        await assertBranch(ctx, link.branchId);
      } catch (error) {
        // A link at a branch the caller cannot act at looks the same as an absent one.
        if (error instanceof TRPCError && error.code === 'FORBIDDEN') throw genericLinkError();
        throw error;
      }
      const scope = {
        id: link.id,
        organizationId: ctx.entitlements.organizationId,
        branchId: link.branchId,
      };
      // Revoking is final: only the first revoke stamps `revokedAt`; a repeat
      // returns the link as it already is.
      await ctx.db.pharmacySupplierActionLink.updateMany({
        where: { ...scope, revokedAt: null },
        data: { revokedAt: new Date() },
      });
      return ctx.db.pharmacySupplierActionLink.findFirstOrThrow({
        where: scope,
        // DEV-848: never return `tokenHash`; it verifies the supplier's bearer link.
        select: {
          id: true,
          branchId: true,
          supplierRelationshipId: true,
          purchaseOrderId: true,
          expiresAt: true,
          revokedAt: true,
          createdByUserId: true,
          createdAt: true,
        },
      });
    }),
  recordManual: staff
    .meta(PROCUREMENT)
    .input(
      z
        .object({
          actionLinkId: id,
          branchId: id,
          kind,
          source: z.enum(['PHONE', 'WHATSAPP']),
          sourceEvidence: z.string().trim().min(1).max(2000),
          idempotencyKey: id,
          payload: z.record(z.string(), z.unknown()),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await assertBranch(ctx, input.branchId);
      try {
        return await recordManualSupplierEvidence(ctx.db, input);
      } catch (error) {
        mapError(error);
      }
    }),
  approveProposal: staff
    .meta(PROCUREMENT)
    .input(
      z
        .object({
          submissionId: id,
          branchId: id,
          approved: z.boolean(),
          reason: z.string().trim().max(1000).optional(),
        })
        .strict()
    )
    .mutation(async ({ ctx, input }) => {
      await assertBranch(ctx, input.branchId);
      const submission = await ctx.db.pharmacySupplierSubmission.findFirst({
        where: {
          id: input.submissionId,
          branchId: input.branchId,
          organizationId: ctx.entitlements.organizationId,
        },
      });
      if (!submission) throw new TRPCError({ code: 'NOT_FOUND' });
      const organizationId = ctx.entitlements.organizationId;
      const reason = input.reason ?? null;
      // One decision per submission. The lock serialises concurrent retries; an
      // identical repeat returns the recorded decision, a different one is refused.
      return (
        ctx.db.$transaction as unknown as <T>(work: (tx: typeof ctx.db) => Promise<T>) => Promise<T>
      )(async (tx) => {
        await (tx as unknown as Prisma.TransactionClient).$queryRaw(
          Prisma.sql`SELECT pg_advisory_xact_lock(hashtextextended(${`supplier-approval:${organizationId}:${input.submissionId}`}, 0))`
        );
        const existing = await tx.pharmacySupplierSubmissionApproval.findFirst({
          where: { organizationId, branchId: input.branchId, submissionId: input.submissionId },
          orderBy: { createdAt: 'asc' },
        });
        if (existing) {
          if (existing.approved === input.approved && (existing.reason ?? null) === reason)
            return existing;
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This proposal already has a recorded decision.',
          });
        }
        return tx.pharmacySupplierSubmissionApproval.create({
          data: {
            organizationId,
            branchId: input.branchId,
            submissionId: input.submissionId,
            actorUserId: ctx.session.user.id,
            approved: input.approved,
            reason: input.reason,
          },
        });
      });
    }),
});
