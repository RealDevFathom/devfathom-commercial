import 'server-only';

import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { redactForLog } from './card-terminal/cardholder-data';
import {
  bookApprovedProviderRefund,
  markProviderRefundDeclined,
  markProviderRefundNeedsReview,
  recordProviderRefundBookingFailure,
  type ProviderRefundDeps,
  type ProviderRefundRunner,
} from './provider-refund';
import { writeProviderRefundAudit } from './provider-refund-audit';
import {
  PROVIDER_REFUND_REVIEW_REASONS,
  PROVIDER_REFUND_STALE_AFTER_MS,
  RECOVERABLE_PROVIDER_REFUND_STATUSES,
  recoveryAction,
  type ProviderRefundStatus,
} from './provider-refund-state';
import type { PharmacyPaymentAdapter } from './settlement';
import type { LedgerScope } from './stock-ledger';

/**
 * DEV-1073: finishes provider refunds that were interrupted (the request was cut, the server
 * restarted, the provider did not answer, booking was rolled back after the provider approved).
 * For each attempt still PENDING or UNKNOWN after a few minutes:
 *
 * - never sent: closed as declined, since the provider was never called;
 * - provider reference known: the refund is booked, once;
 * - otherwise the provider is asked for the status of the SAME operation reference where its
 *   adapter can answer: approved is booked, declined is recorded, and no answer keeps waiting;
 * - an adapter that cannot answer, or too many unanswered checks, leaves it NEEDS_REVIEW for a
 *   person. A refund is never sent a second time from here.
 *
 * No live provider is connected today, so in production no adapter resolves and every old
 * attempt ends in review. Runs from the platform jobs route and from the manager's own button.
 */

export type ProviderRefundCandidate = {
  id: string;
  organizationId: string;
  branchId: string;
  actorId: string;
  provider: string;
};

export type ProviderRefundRecoveryOptions = {
  /** Which adapter serves an attempt's provider. No live provider is bound. */
  resolveAdapter?: (scope: LedgerScope, provider: string) => Promise<PharmacyPaymentAdapter | null>;
  /** One committed tenant transaction per call, as the attempt's own cashier. */
  runnerFor?: (scope: LedgerScope) => ProviderRefundRunner;
  listDue?: (staleBefore: Date, take: number) => Promise<ProviderRefundCandidate[]>;
  staleAfterMs?: number;
  /**
   * The manager who asked for this check. The refund is still booked as the attempt's own cashier;
   * the manager is recorded as the one who rechecked, with an audit entry.
   */
  recheckedById?: string;
};

/** NO PROVIDER IS BOUND. Binding one is its own reviewed change, with certification evidence. */
export const resolveProviderRefundAdapter: NonNullable<
  ProviderRefundRecoveryOptions['resolveAdapter']
> = async () => null;

export function tenantRunner(scope: LedgerScope): ProviderRefundRunner {
  return (work) => withTenantDb(scope.organizationId, work, { userId: scope.actorId });
}

function listDueAttempts(staleBefore: Date, take: number) {
  return withPlatformDb((db) =>
    db.pharmacyProviderRefundAttempt.findMany({
      where: {
        status: { in: [...RECOVERABLE_PROVIDER_REFUND_STATUSES] },
        updatedAt: { lte: staleBefore },
      },
      orderBy: [{ updatedAt: 'asc' }, { id: 'asc' }],
      select: { id: true, organizationId: true, branchId: true, actorId: true, provider: true },
      take,
    })
  );
}

export type ProviderRefundRecovery =
  'BOOKED' | 'DECLINED' | 'WAITING' | 'NEEDS_REVIEW' | 'UNCHANGED' | 'SKIPPED';

/** Recovers one attempt. Safe to repeat: every step is guarded by the attempt's status. */
export async function recoverProviderRefundAttempt(
  scope: LedgerScope,
  attemptId: string,
  options: ProviderRefundRecoveryOptions & { now?: Date } = {}
): Promise<ProviderRefundRecovery> {
  const now = options.now ?? new Date();
  const run = (options.runnerFor ?? tenantRunner)(scope);
  const outcome = await recoverOne(scope, attemptId, options, now, run);
  if (options.recheckedById && outcome !== 'SKIPPED') {
    // Who asked, and what came of it. The check's own changes have already committed.
    const asker = { ...scope, actorId: options.recheckedById };
    await run(async (db) => {
      const attempt = await db.pharmacyProviderRefundAttempt.findFirst({
        where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
      });
      if (!attempt) return;
      await writeProviderRefundAudit(db, asker, attempt, 'rechecked', {
        outcome,
        attemptCashierId: attempt.actorId,
      });
    });
  }
  return outcome;
}

async function recoverOne(
  scope: LedgerScope,
  attemptId: string,
  options: ProviderRefundRecoveryOptions & { now?: Date },
  now: Date,
  run: ProviderRefundRunner
): Promise<ProviderRefundRecovery> {
  const attempt = await run((db) =>
    db.pharmacyProviderRefundAttempt.findFirst({
      where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
    })
  );
  if (!attempt) return 'SKIPPED';
  // The refund is the attempt's own cashier's, whoever asked for the check or runs the job.
  const bookScope: LedgerScope = { ...scope, actorId: attempt.actorId };
  const bookRun = (options.runnerFor ?? tenantRunner)(bookScope);
  if (options.recheckedById)
    await run((db) =>
      db.pharmacyProviderRefundAttempt.updateMany({
        where: {
          id: attempt.id,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          status: { in: ['PENDING', 'UNKNOWN', 'NEEDS_REVIEW'] },
        },
        data: { recheckedById: options.recheckedById, recheckedAt: now },
      })
    );
  const adapter = await (options.resolveAdapter ?? resolveProviderRefundAdapter)(
    scope,
    attempt.provider
  );
  const action = recoveryAction(
    { ...attempt, status: attempt.status as ProviderRefundStatus },
    {
      now,
      adapterCanAnswer: typeof adapter?.status === 'function',
      ...(options.staleAfterMs === undefined ? {} : { staleAfterMs: options.staleAfterMs }),
    }
  );
  if (action === 'NONE') return 'UNCHANGED';

  if (action === 'CLOSE_UNSENT')
    return (await markProviderRefundDeclined({ run }, scope, attempt.id, true))
      ? 'DECLINED'
      : 'UNCHANGED';

  if (action === 'NEEDS_REVIEW') {
    await markProviderRefundNeedsReview(
      { run },
      scope,
      attempt.id,
      attempt.providerRef
        ? PROVIDER_REFUND_REVIEW_REASONS.BOOKING_FAILED
        : adapter?.status
          ? PROVIDER_REFUND_REVIEW_REASONS.STILL_UNKNOWN
          : PROVIDER_REFUND_REVIEW_REASONS.NO_STATUS_CHECK
    );
    return 'NEEDS_REVIEW';
  }

  if (action === 'BOOK_KNOWN_REF') {
    // The provider already approved: booking it needs no adapter.
    return book({ run: bookRun }, bookScope, attempt.id, attempt.providerRef!, now);
  }

  // Asking the provider needs an adapter; without one, a person decides.
  if (!adapter) {
    await markProviderRefundNeedsReview({ run }, scope, attempt.id);
    return 'NEEDS_REVIEW';
  }

  // ASK_PROVIDER: outside any transaction. The check is counted first, so a provider that never
  // answers cannot be asked forever.
  await run((db) =>
    db.pharmacyProviderRefundAttempt.updateMany({
      where: { id: attempt.id, organizationId: scope.organizationId, branchId: scope.branchId },
      data: { statusChecks: { increment: 1 } },
    })
  );
  let answer: Awaited<ReturnType<NonNullable<PharmacyPaymentAdapter['status']>>>;
  try {
    answer = await adapter.status!({ capability: 'REFUND', operationRef: attempt.operationRef });
  } catch {
    return 'WAITING';
  }
  if (answer.state === 'APPROVED')
    return book({ run: bookRun }, bookScope, attempt.id, answer.providerRef, now);
  if (answer.state === 'DECLINED') {
    await markProviderRefundDeclined({ run }, scope, attempt.id);
    return 'DECLINED';
  }
  return 'WAITING';
}

async function book(
  deps: Pick<ProviderRefundDeps, 'run'>,
  scope: LedgerScope,
  attemptId: string,
  providerRef: string,
  now: Date
): Promise<ProviderRefundRecovery> {
  try {
    await deps.run((db) =>
      db.pharmacyProviderRefundAttempt.updateMany({
        where: {
          id: attemptId,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          status: { in: ['PENDING', 'UNKNOWN'] },
          providerRef: null,
        },
        data: { status: 'UNKNOWN', providerRef },
      })
    );
    await bookApprovedProviderRefund(deps, scope, attemptId, providerRef);
    return 'BOOKED';
  } catch (error) {
    console.error(
      '[pharmacy-provider-refund] recovery could not book the refund',
      redactForLog({ attemptId, error: error instanceof Error ? error.name : 'unknown' })
    );
    // Counted: too many failures, or too long, and a manager takes over.
    const toReview = await recordProviderRefundBookingFailure(
      deps,
      scope,
      attemptId,
      providerRef,
      now
    ).catch(() => false);
    return toReview ? 'NEEDS_REVIEW' : 'WAITING';
  }
}

export async function processDueProviderRefundRecovery(
  now = new Date(),
  limit = 25,
  options: ProviderRefundRecoveryOptions = {}
) {
  const take = Math.max(1, Math.min(500, Math.floor(limit)));
  const staleAfterMs = options.staleAfterMs ?? PROVIDER_REFUND_STALE_AFTER_MS;
  const candidates = await (options.listDue ?? listDueAttempts)(
    new Date(now.getTime() - staleAfterMs),
    take
  );
  const result = {
    attempts: candidates.length,
    booked: 0,
    declined: 0,
    waiting: 0,
    needsReview: 0,
    failed: 0,
  };
  for (const candidate of candidates) {
    const scope = {
      organizationId: candidate.organizationId,
      branchId: candidate.branchId,
      actorId: candidate.actorId,
    };
    try {
      const outcome = await recoverProviderRefundAttempt(scope, candidate.id, {
        ...options,
        now,
      });
      if (outcome === 'BOOKED') result.booked += 1;
      else if (outcome === 'DECLINED') result.declined += 1;
      else if (outcome === 'NEEDS_REVIEW') result.needsReview += 1;
      else result.waiting += 1;
    } catch (error) {
      result.failed += 1;
      console.error(
        '[pharmacy-provider-refund] recovery failed',
        redactForLog({
          organizationId: candidate.organizationId,
          branchId: candidate.branchId,
          error: error instanceof Error ? error.message : 'unknown',
        })
      );
    }
  }
  return result;
}
