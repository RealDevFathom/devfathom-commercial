import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { writeProviderRefundAudit } from './provider-refund-audit';
import {
  currentPharmacyBusinessDate,
  refundPharmacyTender,
  type PharmacySettlementOptions,
} from './settlement';
import type { LedgerScope } from './stock-ledger';

/**
 * DEV-1073: a manager's decision on a provider refund that needs a person (NEEDS_REVIEW).
 *
 * BOOK     "The payment company refunded it": the refund is booked, once, on today's open business
 *          day and the counter the manager is at. The attempt records who decided, why, and the
 *          provider reference they saw. The refund stays the original cashier's.
 * RELEASE  "The payment company did not refund it": the attempt closes as declined and stops
 *          counting against the tender. The database refuses this once a provider reference shows
 *          approval, so a refund that was paid can never be released.
 *
 * Both write an audit entry in the same transaction as the decision. The caller runs this inside
 * one tenant transaction and has already checked the manager's gate.
 */
export type ProviderRefundReviewDecision =
  | { decision: 'BOOK'; attemptId: string; note: string; providerRef: string; deviceId: string }
  | { decision: 'RELEASE'; attemptId: string; note: string };

export type ProviderRefundReviewResult =
  | { outcome: 'BOOKED'; attemptId: string; refundId: string; replayed: boolean }
  | { outcome: 'RELEASED'; attemptId: string; replayed: boolean };

export class ProviderRefundReviewError extends Error {
  constructor(
    readonly reason:
      'NOT_FOUND' | 'NOT_IN_REVIEW' | 'ALREADY_APPROVED' | 'REFERENCE_MISMATCH' | 'INVALID_NOTE'
  ) {
    super(PROVIDER_REFUND_REVIEW_ERROR_MESSAGES[reason]);
  }
}

export const PROVIDER_REFUND_REVIEW_ERROR_MESSAGES = {
  NOT_FOUND: 'That refund was not found at this branch.',
  NOT_IN_REVIEW:
    'This refund is no longer waiting for a person. It may already be settled. Refresh to see where it stands.',
  ALREADY_APPROVED:
    'The payment provider already approved this refund, so it cannot be released. Record it instead.',
  REFERENCE_MISMATCH:
    'That is not the reference the payment provider gave for this refund. Enter the reference you saw.',
  INVALID_NOTE: 'Say why in a few words (3 to 200 characters).',
} as const;

export async function resolveProviderRefundReview(
  db: ScopedDb,
  scope: LedgerScope,
  input: ProviderRefundReviewDecision,
  options: PharmacySettlementOptions = {}
): Promise<ProviderRefundReviewResult> {
  const note = input.note.trim();
  if (note.length < 3 || note.length > 200) throw new ProviderRefundReviewError('INVALID_NOTE');
  // One decision at a time per refund: the row lock makes a double submit see the first one.
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_provider_refund_attempts WHERE id=${input.attemptId}
      AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
  );
  const attempt = await db.pharmacyProviderRefundAttempt.findFirst({
    where: {
      id: input.attemptId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
  });
  if (!attempt) throw new ProviderRefundReviewError('NOT_FOUND');

  // The same decision again is answered, never done twice.
  if (input.decision === 'BOOK' && attempt.resolution === 'BOOKED')
    return {
      outcome: 'BOOKED',
      attemptId: attempt.id,
      refundId: attempt.refundId!,
      replayed: true,
    };
  if (input.decision === 'RELEASE' && attempt.resolution === 'RELEASED')
    return { outcome: 'RELEASED', attemptId: attempt.id, replayed: true };
  if (attempt.status !== 'NEEDS_REVIEW') throw new ProviderRefundReviewError('NOT_IN_REVIEW');

  if (input.decision === 'RELEASE') {
    // A provider reference shows approval; the database refuses too, this is its plain words.
    if (attempt.providerRef) throw new ProviderRefundReviewError('ALREADY_APPROVED');
    await db.pharmacyProviderRefundAttempt.update({
      where: { id: attempt.id },
      data: {
        status: 'DECLINED',
        resolvedAt: new Date(),
        reviewReason: null,
        resolution: 'RELEASED',
        resolvedById: scope.actorId,
        resolutionNote: note,
      },
    });
    await writeProviderRefundAudit(
      db,
      scope,
      { ...attempt, status: 'DECLINED' },
      'resolvedReleased',
      {
        note,
        cashierId: attempt.actorId,
      }
    );
    return { outcome: 'RELEASED', attemptId: attempt.id, replayed: false };
  }

  const seen = input.providerRef.trim();
  if (!seen) throw new ProviderRefundReviewError('REFERENCE_MISMATCH');
  if (attempt.providerRef && attempt.providerRef !== seen)
    throw new ProviderRefundReviewError('REFERENCE_MISMATCH');
  const today = await currentPharmacyBusinessDate(db, scope);
  // The refund is the original cashier's; the manager is the one who decided.
  const bookScope: LedgerScope = { ...scope, actorId: attempt.actorId };
  const booked = await refundPharmacyTender(
    db,
    bookScope,
    {
      originalTenderId: attempt.originalTenderId,
      deviceId: attempt.deviceId,
      businessDate: attempt.businessDate,
      amountMinor: attempt.amountMinor,
      reason: attempt.reason,
      idempotencyKey: attempt.operationRef,
      providerPhase: {
        kind: 'BOOK',
        attemptId: attempt.id,
        providerRef: seen,
        landing: { businessDate: today, deviceId: input.deviceId, postingAt: new Date() },
        resolution: { decidedById: scope.actorId, note, seenProviderRef: seen },
      },
    },
    options
  );
  if (!('refundId' in booked)) throw new ProviderRefundReviewError('NOT_IN_REVIEW');
  await writeProviderRefundAudit(
    db,
    scope,
    { ...attempt, status: 'APPROVED', providerRef: seen },
    'resolvedBooked',
    {
      note,
      refundId: String(booked.refundId),
      seenProviderRef: seen,
      cashierId: attempt.actorId,
      businessDate: today.toISOString().slice(0, 10),
      deviceId: input.deviceId,
    }
  );
  return {
    outcome: 'BOOKED',
    attemptId: attempt.id,
    refundId: String(booked.refundId),
    replayed: false,
  };
}
