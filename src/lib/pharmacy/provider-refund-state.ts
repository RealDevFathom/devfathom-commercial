/**
 * DEV-1073: the lifecycle of one provider refund attempt, as plain rules with no database. The
 * migration's trigger enforces the same moves.
 *
 * PENDING       committed before the provider is called (sentAt empty until the call is claimed).
 * APPROVED      the provider approved and the refund is booked, in one transaction.
 * DECLINED      the provider refused, or the attempt was never sent. Nothing was refunded.
 * UNKNOWN       the provider's answer was not seen (timeout, crash, booking failed). Recoverable.
 * NEEDS_REVIEW  recovery could not settle it. A person checks with the provider.
 */
export const PROVIDER_REFUND_STATUSES = [
  'PENDING',
  'APPROVED',
  'DECLINED',
  'UNKNOWN',
  'NEEDS_REVIEW',
] as const;
export type ProviderRefundStatus = (typeof PROVIDER_REFUND_STATUSES)[number];

/** Money may have left and no refund is booked yet: these still count against the tender. */
export const UNBOOKED_PROVIDER_REFUND_STATUSES = ['PENDING', 'UNKNOWN', 'NEEDS_REVIEW'] as const;

/** Recovery picks up these once they are old enough. NEEDS_REVIEW waits for a person. */
export const RECOVERABLE_PROVIDER_REFUND_STATUSES = ['PENDING', 'UNKNOWN'] as const;

/** An attempt is old enough for recovery after this long without a change. */
export const PROVIDER_REFUND_STALE_AFTER_MS = 5 * 60_000;

/** After this many status questions with no answer, a person takes over. */
export const PROVIDER_REFUND_MAX_STATUS_CHECKS = 5;

const MOVES: Record<ProviderRefundStatus, readonly ProviderRefundStatus[]> = {
  PENDING: ['PENDING', 'APPROVED', 'DECLINED', 'UNKNOWN', 'NEEDS_REVIEW'],
  UNKNOWN: ['UNKNOWN', 'APPROVED', 'DECLINED', 'NEEDS_REVIEW'],
  NEEDS_REVIEW: ['NEEDS_REVIEW', 'APPROVED', 'DECLINED'],
  APPROVED: [],
  DECLINED: [],
};

export function canMoveProviderRefund(from: ProviderRefundStatus, to: ProviderRefundStatus) {
  return MOVES[from].includes(to);
}

export function isSettledProviderRefund(status: ProviderRefundStatus) {
  return status === 'APPROVED' || status === 'DECLINED';
}

export type RecoverableAttempt = {
  status: ProviderRefundStatus;
  sentAt: Date | null;
  providerRef: string | null;
  statusChecks: number;
  updatedAt: Date;
};

export type RecoveryAction =
  /** Nothing to do: settled, waiting for a person, or not old enough yet. */
  | 'NONE'
  /** Never sent, so nothing can have been refunded: close it as declined. */
  | 'CLOSE_UNSENT'
  /** The provider's reference is already known: book the refund. */
  | 'BOOK_KNOWN_REF'
  /** Ask the provider by operation reference. */
  | 'ASK_PROVIDER'
  /** No way to find out: leave it visibly for a person. */
  | 'NEEDS_REVIEW';

export function recoveryAction(
  attempt: RecoverableAttempt,
  context: { now: Date; staleAfterMs?: number; adapterCanAnswer: boolean }
): RecoveryAction {
  if (!RECOVERABLE_PROVIDER_REFUND_STATUSES.includes(attempt.status as 'PENDING' | 'UNKNOWN'))
    return 'NONE';
  const staleAfter = context.staleAfterMs ?? PROVIDER_REFUND_STALE_AFTER_MS;
  if (context.now.getTime() - attempt.updatedAt.getTime() < staleAfter) return 'NONE';
  if (attempt.status === 'PENDING' && !attempt.sentAt) return 'CLOSE_UNSENT';
  if (attempt.providerRef) return 'BOOK_KNOWN_REF';
  if (!context.adapterCanAnswer || attempt.statusChecks >= PROVIDER_REFUND_MAX_STATUS_CHECKS)
    return 'NEEDS_REVIEW';
  return 'ASK_PROVIDER';
}

export const PROVIDER_REFUND_REVIEW_REASONS = {
  NO_STATUS_CHECK:
    'The payment company cannot tell us if this refund went through. Check with them before refunding again.',
  STILL_UNKNOWN:
    'The payment company has not said if this refund went through. Check with them before refunding again.',
} as const;
