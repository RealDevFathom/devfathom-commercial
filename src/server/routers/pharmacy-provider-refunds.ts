import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { hasModule } from '@/lib/entitlements';
import { counterErrorMessage } from '@/lib/pharmacy/counter-messages';
import {
  recoverProviderRefundAttempt,
  resolveProviderRefundAdapter,
} from '@/lib/pharmacy/provider-refund-recovery';
import {
  ProviderRefundReviewError,
  resolveProviderRefundReview,
} from '@/lib/pharmacy/provider-refund-review';
import { PROVIDER_REFUND_REVIEW_REASONS } from '@/lib/pharmacy/provider-refund-state';
import { actorMayRefund } from '@/lib/pharmacy/refund-authorization';
import { PharmacySettlementError } from '@/lib/pharmacy/settlement';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { protectedProcedure, router, type TRPCContext } from '../trpc';
import { requireCounterReceiptAccess } from './pharmacy-sales';

/**
 * DEV-1073: provider refunds that were interrupted. A manager or owner sees which refunds are
 * still being checked or need a person, and can ask for another check now. The check never sends
 * a refund again; it asks the provider about the same operation, or leaves the refund for review.
 * Gated like the card-terminal refund review: counter access, a manager or owner, finance module.
 */

const branchId = z.string().trim().min(1).max(128);

const FORBIDDEN = 'Only a manager or owner can review a refund that did not finish.';

async function requireReviewer(ctx: TRPCContext, branch: string) {
  if (!hasModule(ctx.entitlements, 'pharmacy-finance'))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Pharmacy finance access is required to review refunds.',
    });
  const scope = await requireCounterReceiptAccess(ctx, branch, true);
  if (!(await actorMayRefund(ctx.db as ScopedDb, ctx.session!.user)))
    throw new TRPCError({ code: 'FORBIDDEN', message: FORBIDDEN });
  return scope;
}

/** Plain words for what stopped a decision, never a code. */
function plainFailure(error: unknown): never {
  if (error instanceof ProviderRefundReviewError)
    throw new TRPCError({
      code: error.reason === 'NOT_FOUND' ? 'NOT_FOUND' : 'CONFLICT',
      message: error.message,
    });
  if (error instanceof PharmacySettlementError)
    throw new TRPCError({ code: 'CONFLICT', message: counterErrorMessage(error) });
  throw error;
}

const PLAIN_STATUS = {
  PENDING: 'Refund sent, waiting for the payment provider',
  UNKNOWN: 'Refund sent, waiting for the payment provider',
  NEEDS_REVIEW: 'Needs a person to check',
} as const;

const TENDER_LABEL: Record<string, string> = {
  CARD: 'Card',
  WALLET: 'Wallet',
  JAZZCASH: 'JazzCash',
  EASYPAISA: 'Easypaisa',
  RAAST: 'Raast',
  BANK_TRANSFER: 'Bank transfer',
};

/** The payment company's name in words, never an internal code. */
function providerName(provider: string) {
  return provider
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
    .replace(/(^|\s)\S/g, (letter) => letter.toUpperCase());
}

/** Only the sentences this feature writes ever reach the screen, never a provider's own text. */
const KNOWN_NOTES = new Set<string>(Object.values(PROVIDER_REFUND_REVIEW_REASONS));

export const pharmacyProviderRefundsRouter = router({
  /** Refunds sent to the payment company that are not settled yet, newest first. */
  open: protectedProcedure.input(z.object({ branchId }).strict()).query(async ({ ctx, input }) => {
    const scope = await requireReviewer(ctx, input.branchId);
    const rows = await ctx.db.pharmacyProviderRefundAttempt.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: { in: ['PENDING', 'UNKNOWN', 'NEEDS_REVIEW'] },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: 100,
      select: {
        id: true,
        status: true,
        amountMinor: true,
        createdAt: true,
        updatedAt: true,
        reviewReason: true,
        originalTenderId: true,
        saleId: true,
        provider: true,
        providerRef: true,
        bookAttempts: true,
        recheckedAt: true,
      },
    });
    const [tenders, sales] = await Promise.all([
      ctx.db.pharmacyTender.findMany({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          id: { in: rows.map((row) => row.originalTenderId) },
        },
        select: { id: true, type: true },
      }),
      ctx.db.pharmacySale.findMany({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          id: { in: rows.map((row) => row.saleId) },
        },
        select: { id: true, receiptNumber: true },
      }),
    ]);
    const tenderType = new Map(tenders.map((tender) => [tender.id, tender.type]));
    const receipt = new Map(sales.map((sale) => [sale.id, sale.receiptNumber]));
    return rows.map((row) => ({
      id: row.id,
      receiptNumber: receipt.get(row.saleId) ?? null,
      tenderLabel: TENDER_LABEL[tenderType.get(row.originalTenderId) ?? ''] ?? 'Card or wallet',
      providerName: providerName(row.provider),
      amountMinor: row.amountMinor,
      createdAt: row.createdAt,
      updatedAt: row.updatedAt,
      originalTenderId: row.originalTenderId,
      needsReview: row.status === 'NEEDS_REVIEW',
      statusText: PLAIN_STATUS[row.status as keyof typeof PLAIN_STATUS],
      note: row.reviewReason && KNOWN_NOTES.has(row.reviewReason) ? row.reviewReason : null,
      // The payment company's reference is known: the refund can only be recorded, not released.
      providerApproved: row.providerRef !== null,
      recheckedAt: row.recheckedAt,
    }));
  }),
  /**
   * Checks one refund again now. Never refunds a second time. A support session never runs it:
   * it can end in a booked refund.
   */
  recheck: protectedProcedure
    .meta(refuseSupportSession)
    .input(z.object({ branchId, attemptId: z.string().trim().min(1).max(128) }).strict())
    .mutation(async ({ ctx, input }) => {
      const scope = await requireReviewer(ctx, input.branchId);
      const outcome = await recoverProviderRefundAttempt(scope, input.attemptId, {
        resolveAdapter: resolveProviderRefundAdapter,
        // A manager asking now does not wait for the usual delay.
        staleAfterMs: 0,
        // The refund stays the original cashier's; this manager is recorded as the one who asked.
        recheckedById: scope.actorId,
      });
      return { outcome };
    }),
  /**
   * A manager settles a refund that needs a person. "book": the payment company refunded it, so
   * it is recorded once, on today's open day and the counter the manager is at, with the
   * reference they saw. "release": the payment company did not refund it, so it stops counting
   * (the database refuses this once a reference shows approval). Always audited.
   */
  resolve: protectedProcedure
    .meta(refuseSupportSession)
    .input(
      z.discriminatedUnion('decision', [
        z
          .object({
            decision: z.literal('BOOK'),
            branchId,
            attemptId: z.string().trim().min(1).max(128),
            note: z.string().trim().min(3).max(200),
            providerRef: z.string().trim().min(1).max(128),
            deviceId: z.string().trim().min(1).max(128),
          })
          .strict(),
        z
          .object({
            decision: z.literal('RELEASE'),
            branchId,
            attemptId: z.string().trim().min(1).max(128),
            note: z.string().trim().min(3).max(200),
          })
          .strict(),
      ])
    )
    .mutation(async ({ ctx, input }) => {
      const scope = await requireReviewer(ctx, input.branchId);
      try {
        return await resolveProviderRefundReview(
          ctx.db as ScopedDb,
          scope,
          input.decision === 'BOOK'
            ? {
                decision: 'BOOK',
                attemptId: input.attemptId,
                note: input.note,
                providerRef: input.providerRef,
                deviceId: input.deviceId,
              }
            : { decision: 'RELEASE', attemptId: input.attemptId, note: input.note }
        );
      } catch (error) {
        plainFailure(error);
      }
    }),
});
