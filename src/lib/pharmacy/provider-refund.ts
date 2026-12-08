import 'server-only';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  PharmacySettlementError,
  providerRefundPayloadHash,
  refundPharmacyTender,
  requireReleaseSafeAdapter,
  type PharmacyPaymentAdapter,
  type PharmacySettlementOptions,
} from './settlement';
import { writeProviderRefundAudit } from './provider-refund-audit';
import {
  bookingGivenUp,
  PROVIDER_REFUND_REVIEW_REASONS,
  type ProviderRefundStatus,
} from './provider-refund-state';
import type { LedgerScope } from './stock-ledger';

/**
 * DEV-1073: a provider refund is never called inside a database transaction.
 *
 *   1. Reserve   one committed transaction checks the refund and records the attempt as PENDING,
 *                keyed by the operation reference (the idempotency key).
 *   2. Claim     one tiny committed transaction marks the attempt sent. Only the caller that wins
 *                the claim calls the provider, so a double submit sends one refund.
 *   3. Provider  called with no transaction open.
 *   4. Settle    a second committed transaction books the refund (APPROVED), records DECLINED, or
 *                leaves the attempt UNKNOWN when the answer is not known. Recovery finishes it.
 *
 * Cash and every other tender that never reaches a provider keep one transaction and do not pass
 * through here.
 */

/** Runs the work in its own committed transaction for the scope's organization. */
export type ProviderRefundRunner = <T>(work: (db: ScopedDb) => Promise<T>) => Promise<T>;

export type ProviderRefundInput = {
  originalTenderId: string;
  deviceId: string;
  businessDate: Date;
  amountMinor: number;
  reason: string;
  idempotencyKey: string;
  requireReturnedValue?: boolean;
};

export type ProviderRefundOutcome =
  | {
      outcome: 'APPROVED';
      attemptId: string;
      refundId: string;
      amountMinor: number;
      originalTenderId: string;
      replayed: boolean;
    }
  | { outcome: 'DECLINED'; attemptId: string }
  /** The provider's answer is not known yet. Recovery will check; do not refund again. */
  | { outcome: 'UNKNOWN'; attemptId: string }
  | { outcome: 'NEEDS_REVIEW'; attemptId: string }
  /** Another request holds this refund right now. */
  | { outcome: 'IN_PROGRESS'; attemptId: string };

export type ProviderRefundDeps = {
  /** Each call commits on its own. Never one shared transaction. */
  run: ProviderRefundRunner;
  adapter: PharmacyPaymentAdapter;
  /**
   * A caller whose double submit lost the race waits this long for the winner's answer before it
   * reports the refund as in progress. Default 3000.
   */
  settleWaitMs?: number;
};

type Attempt = {
  id: string;
  status: ProviderRefundStatus;
  sentAt: Date | null;
  providerRef: string | null;
  refundId: string | null;
  payloadHash: string | null;
};

async function findAttempt(db: ScopedDb, scope: LedgerScope, operationRef: string) {
  return db.pharmacyProviderRefundAttempt.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      operationRef,
    },
    select: {
      id: true,
      status: true,
      sentAt: true,
      providerRef: true,
      refundId: true,
      payloadHash: true,
    },
  }) as Promise<Attempt | null>;
}

function isUniqueViolation(error: unknown) {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

/** The attempt's refund command, rebuilt from the stored attempt, for booking or replay. */
async function storedCommand(db: ScopedDb, scope: LedgerScope, attemptId: string) {
  const attempt = await db.pharmacyProviderRefundAttempt.findFirstOrThrow({
    where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
  });
  return {
    attempt,
    input: {
      originalTenderId: attempt.originalTenderId,
      deviceId: attempt.deviceId,
      businessDate: attempt.businessDate,
      amountMinor: attempt.amountMinor,
      reason: attempt.reason,
      idempotencyKey: attempt.operationRef,
    },
  };
}

/** Books the approved refund in its own transaction. Used by the live call and by recovery. */
export async function bookApprovedProviderRefund(
  deps: Pick<ProviderRefundDeps, 'run'> & Partial<Pick<ProviderRefundDeps, 'adapter'>>,
  scope: LedgerScope,
  attemptId: string,
  providerRef: string,
  options: PharmacySettlementOptions = {},
  original?: Pick<ProviderRefundInput, 'requireReturnedValue'>
) {
  return deps.run(async (db) => {
    const { input } = await storedCommand(db, scope, attemptId);
    return refundPharmacyTender(
      db,
      scope,
      {
        ...input,
        ...(original?.requireReturnedValue === undefined
          ? {}
          : { requireReturnedValue: original.requireReturnedValue }),
        ...(deps.adapter ? { adapter: deps.adapter } : {}),
        providerPhase: { kind: 'BOOK', attemptId, providerRef },
      },
      options
    );
  });
}

/** Leaves the attempt UNKNOWN, keeping the provider's reference if it is already known. */
async function markUnknown(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  attemptId: string,
  providerRef?: string
) {
  await deps.run((db) =>
    db.pharmacyProviderRefundAttempt.updateMany({
      where: {
        id: attemptId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: { in: ['PENDING', 'UNKNOWN'] },
      },
      data: { status: 'UNKNOWN', ...(providerRef ? { providerRef } : {}) },
    })
  );
}

/**
 * Records that booking an approval the provider already gave failed once more. The approval stays
 * UNKNOWN with the provider's reference, so recovery tries again; after too many tries, or too
 * long, it goes to a manager (NEEDS_REVIEW) with an audit entry, and recovery stops trying.
 * Returns whether it was handed to a manager.
 */
export async function recordProviderRefundBookingFailure(
  deps: Pick<ProviderRefundDeps, 'run'>,
  scope: LedgerScope,
  attemptId: string,
  providerRef: string | null,
  now: Date = new Date()
): Promise<boolean> {
  return deps.run(async (db) => {
    const where = {
      id: attemptId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: { in: ['PENDING', 'UNKNOWN'] as ('PENDING' | 'UNKNOWN')[] },
    };
    const updated = await db.pharmacyProviderRefundAttempt.updateMany({
      where,
      data: {
        status: 'UNKNOWN',
        bookAttempts: { increment: 1 },
        ...(providerRef ? { providerRef } : {}),
      },
    });
    if (updated.count !== 1) return false;
    const attempt = await db.pharmacyProviderRefundAttempt.findFirstOrThrow({
      where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
    });
    if (!bookingGivenUp(attempt, now)) return false;
    return sendToReview(db, scope, attempt, PROVIDER_REFUND_REVIEW_REASONS.BOOKING_FAILED);
  });
}

type StoredAttempt = Awaited<
  ReturnType<ScopedDb['pharmacyProviderRefundAttempt']['findFirstOrThrow']>
>;

/** Moves an open attempt to NEEDS_REVIEW and writes the audit entry, in the caller's transaction. */
async function sendToReview(
  db: ScopedDb,
  scope: LedgerScope,
  attempt: StoredAttempt,
  reason: string
): Promise<boolean> {
  const moved = await db.pharmacyProviderRefundAttempt.updateMany({
    where: {
      id: attempt.id,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: { in: ['PENDING', 'UNKNOWN'] },
    },
    data: { status: 'NEEDS_REVIEW', reviewReason: reason },
  });
  if (moved.count !== 1) return false;
  await writeProviderRefundAudit(
    db,
    scope,
    { ...attempt, status: 'NEEDS_REVIEW' },
    'sentToReview',
    { from: attempt.status, reviewReason: reason, bookAttempts: attempt.bookAttempts },
    'SYSTEM'
  );
  return true;
}

export async function markProviderRefundDeclined(
  deps: Pick<ProviderRefundDeps, 'run'>,
  scope: LedgerScope,
  attemptId: string,
  onlyIfUnsent = false
) {
  const result = await deps.run((db) =>
    db.pharmacyProviderRefundAttempt.updateMany({
      where: {
        id: attemptId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        // A refund waiting for a person is settled only by that person's recorded decision.
        status: { in: ['PENDING', 'UNKNOWN'] },
        providerRef: null,
        ...(onlyIfUnsent ? { status: 'PENDING', sentAt: null } : {}),
      },
      data: { status: 'DECLINED', resolvedAt: new Date(), reviewReason: null },
    })
  );
  return result.count === 1;
}

export async function markProviderRefundNeedsReview(
  deps: Pick<ProviderRefundDeps, 'run'>,
  scope: LedgerScope,
  attemptId: string,
  reason: string = PROVIDER_REFUND_REVIEW_REASONS.NO_STATUS_CHECK
) {
  await deps.run(async (db) => {
    const attempt = await db.pharmacyProviderRefundAttempt.findFirst({
      where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
    });
    if (attempt) await sendToReview(db, scope, attempt, reason);
  });
}

function sameCommand(attempt: Pick<Attempt, 'payloadHash'>, input: ProviderRefundInput) {
  // An attempt recorded before the hash existed is compared by the idempotency record alone.
  return attempt.payloadHash === null || attempt.payloadHash === providerRefundPayloadHash(input);
}

/**
 * Refunds a provider-paid tender. Safe to call again with the same idempotency key: it never
 * sends a second provider refund and never books a second refund. The same key with a different
 * tender, amount, reason, counter or day is refused (IDEMPOTENCY_CONFLICT).
 */
export async function refundPharmacyTenderViaProvider(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  input: ProviderRefundInput,
  options: PharmacySettlementOptions = {}
): Promise<ProviderRefundOutcome> {
  // Refuses an uncertified or mock adapter before any attempt is recorded.
  requireReleaseSafeAdapter(deps.adapter);

  // 1. Reserve (committed). A retry finds the attempt already there.
  let existing = await deps.run((db) => findAttempt(db, scope, input.idempotencyKey));
  if (!existing) {
    try {
      const reserved = await deps.run((db) =>
        refundPharmacyTender(
          db,
          scope,
          { ...input, adapter: deps.adapter, providerPhase: { kind: 'RESERVE' } },
          options
        )
      );
      if ('refundId' in reserved)
        // A replay of a refund that is already booked.
        return {
          outcome: 'APPROVED',
          attemptId: (await deps.run((db) => findAttempt(db, scope, input.idempotencyKey)))!.id,
          refundId: String(reserved.refundId),
          amountMinor: Number((reserved as { amountMinor: number }).amountMinor),
          originalTenderId: input.originalTenderId,
          replayed: true,
        };
    } catch (error) {
      // A concurrent double submit lost the race to record the attempt: fall through to it.
      if (!isUniqueViolation(error)) throw error;
    }
    existing = await deps.run((db) => findAttempt(db, scope, input.idempotencyKey));
    if (!existing) throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  }
  if (!sameCommand(existing, input)) throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  return continueProviderRefund(deps, scope, input, existing, options);
}

async function continueProviderRefund(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  input: ProviderRefundInput,
  attempt: Attempt,
  options: PharmacySettlementOptions
): Promise<ProviderRefundOutcome> {
  switch (attempt.status) {
    case 'APPROVED': {
      const { input: command } = await deps.run((db) => storedCommand(db, scope, attempt.id));
      return {
        outcome: 'APPROVED',
        attemptId: attempt.id,
        refundId: attempt.refundId!,
        amountMinor: command.amountMinor,
        originalTenderId: command.originalTenderId,
        replayed: true,
      };
    }
    case 'DECLINED':
      return { outcome: 'DECLINED', attemptId: attempt.id };
    case 'NEEDS_REVIEW':
      return { outcome: 'NEEDS_REVIEW', attemptId: attempt.id };
    case 'UNKNOWN':
      // Already sent once. A retry never sends again; it settles from what is known.
      return settleKnownOrReport(deps, scope, input, attempt, options);
    case 'PENDING':
      break;
  }
  if (attempt.sentAt) return settleKnownOrReport(deps, scope, input, attempt, options);

  // 2. Claim (committed). Exactly one caller wins and calls the provider.
  const claimed = await deps.run((db) =>
    db.pharmacyProviderRefundAttempt.updateMany({
      where: {
        id: attempt.id,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'PENDING',
        sentAt: null,
      },
      data: { sentAt: new Date() },
    })
  );
  // The winner is calling the provider now: wait briefly for its answer, then report that.
  if (claimed.count !== 1) return awaitWinner(deps, scope, input, attempt.id, options);

  // 3. The provider, with no transaction open.
  let result: { approved: boolean; providerRef: string };
  try {
    const stored = await deps.run((db) => storedCommand(db, scope, attempt.id));
    result = await deps.adapter.execute({
      capability: 'REFUND',
      amountMinor: stored.attempt.amountMinor,
      operationRef: stored.attempt.operationRef,
      priorRef: stored.attempt.priorProviderRef,
    });
  } catch {
    // Timeout or crash: the provider may or may not have refunded. Never decide either way.
    await markUnknown(deps, scope, attempt.id);
    return { outcome: 'UNKNOWN', attemptId: attempt.id };
  }

  // 4. Settle (committed).
  if (!result.approved) {
    await markProviderRefundDeclined(deps, scope, attempt.id);
    return { outcome: 'DECLINED', attemptId: attempt.id };
  }
  return bookOrKeep(deps, scope, input, attempt.id, result.providerRef, options);
}

/** A double submit that lost the claim answers with the winner's result once it is settled. */
async function awaitWinner(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  input: ProviderRefundInput,
  attemptId: string,
  options: PharmacySettlementOptions
): Promise<ProviderRefundOutcome> {
  const waitMs = deps.settleWaitMs ?? 3000;
  const until = Date.now() + waitMs;
  for (;;) {
    const current = await deps.run((db) => findAttempt(db, scope, input.idempotencyKey));
    if (current && current.status !== 'PENDING') {
      // Settled, or left for recovery: report what the winner left, never act on it twice.
      if (current.status === 'UNKNOWN') return { outcome: 'UNKNOWN', attemptId };
      return continueProviderRefund(deps, scope, input, current, options);
    }
    if (Date.now() >= until) return { outcome: 'IN_PROGRESS', attemptId };
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

/** Books an approval. If booking fails the attempt stays UNKNOWN with the provider's reference. */
async function bookOrKeep(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  input: ProviderRefundInput,
  attemptId: string,
  providerRef: string,
  options: PharmacySettlementOptions
): Promise<ProviderRefundOutcome> {
  try {
    const booked = await bookApprovedProviderRefund(
      deps,
      scope,
      attemptId,
      providerRef,
      options,
      input
    );
    if (!('refundId' in booked)) throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
    return {
      outcome: 'APPROVED',
      attemptId,
      refundId: String(booked.refundId),
      amountMinor: Number((booked as { amountMinor: number }).amountMinor),
      originalTenderId: input.originalTenderId,
      replayed: booked.replayed === true,
    };
  } catch (error) {
    console.error(
      '[pharmacy-provider-refund] booking failed after the provider approved; recovery will retry',
      error instanceof Error ? error.name : 'error'
    );
    const toReview = await recordProviderRefundBookingFailure(
      deps,
      scope,
      attemptId,
      providerRef
    ).catch(() => false);
    return toReview ? { outcome: 'NEEDS_REVIEW', attemptId } : { outcome: 'UNKNOWN', attemptId };
  }
}

async function settleKnownOrReport(
  deps: ProviderRefundDeps,
  scope: LedgerScope,
  input: ProviderRefundInput,
  attempt: Attempt,
  options: PharmacySettlementOptions
): Promise<ProviderRefundOutcome> {
  if (attempt.providerRef)
    return bookOrKeep(deps, scope, input, attempt.id, attempt.providerRef, options);
  // Sent and not answered yet: another request is calling the provider. Wait briefly for it.
  if (attempt.status === 'PENDING') return awaitWinner(deps, scope, input, attempt.id, options);
  return { outcome: 'UNKNOWN', attemptId: attempt.id };
}
