import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { LedgerScope } from './stock-ledger';
import { UNBOOKED_PROVIDER_REFUND_STATUSES } from './provider-refund-state';

/**
 * DEV-1073: a refund to the payment company that is not settled (reserved, sent with no answer,
 * or waiting for a person) may already have left the business. The shift, the day and the
 * accounting period it belongs to cannot close until it is settled, so their reports never miss
 * it and its booking never lands in a closed day. The migration's triggers hold the same list.
 */
type Scope = Pick<LedgerScope, 'organizationId' | 'branchId'>;

/** Unsettled provider refunds on the branch's business day, optionally only one counter's. */
export function countOpenProviderRefundAttempts(
  db: ScopedDb,
  scope: Scope,
  where: { businessDate: Date; deviceId?: string }
) {
  return db.pharmacyProviderRefundAttempt.count({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      businessDate: where.businessDate,
      ...(where.deviceId ? { deviceId: where.deviceId } : {}),
      status: { in: [...UNBOOKED_PROVIDER_REFUND_STATUSES] },
    },
  });
}

/** Unsettled provider refunds whose booking instant falls in [startsAt, endsAt). */
export function countOpenProviderRefundAttemptsInPeriod(
  db: ScopedDb,
  scope: Scope,
  period: { startsAt: Date; endsAt: Date }
) {
  return db.pharmacyProviderRefundAttempt.count({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      postingAt: { gte: period.startsAt, lt: period.endsAt },
      status: { in: [...UNBOOKED_PROVIDER_REFUND_STATUSES] },
    },
  });
}
