import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { redactForLog } from './card-terminal/cardholder-data';
import type { LedgerScope } from './stock-ledger';

/**
 * DEV-1073: the audit entry for one provider refund decision. It is written in the SAME
 * transaction as the attempt change it describes, so it commits exactly when the change does.
 * It carries the attempt's state, who decided and the references only: no card number or secret.
 */
export type ProviderRefundAuditEvent =
  'sentToReview' | 'resolvedBooked' | 'resolvedReleased' | 'rechecked';

export async function writeProviderRefundAudit(
  db: ScopedDb,
  scope: LedgerScope,
  attempt: {
    id: string;
    branchId: string;
    saleId: string;
    originalTenderId: string;
    amountMinor: number;
    status: string;
    providerRef: string | null;
  },
  event: ProviderRefundAuditEvent,
  detail: Record<string, string | number | boolean | null> = {},
  /** `SYSTEM` for the recovery job, which acts for the attempt's cashier. */
  actor: 'USER' | 'SYSTEM' = 'USER'
) {
  await db.auditLog.create({
    data: {
      organizationId: scope.organizationId,
      ...(actor === 'SYSTEM'
        ? { actorType: 'SYSTEM' as const, source: 'SYSTEM' as const }
        : { actorType: 'USER' as const, source: 'TRPC' as const, actorId: scope.actorId }),
      category: 'PHARMACY',
      operation: 'UPDATE',
      action: `pharmacyProviderRefund.attempt.${event}`,
      targetType: 'PharmacyProviderRefundAttempt',
      targetId: attempt.id,
      metadata: redactForLog({
        ...detail,
        branchId: attempt.branchId,
        attemptId: attempt.id,
        saleId: attempt.saleId,
        tenderId: attempt.originalTenderId,
        amountMinor: attempt.amountMinor,
        status: attempt.status,
        providerRef: attempt.providerRef,
        ...(actor === 'SYSTEM' ? { onBehalfOfUserId: scope.actorId } : {}),
      }) as Prisma.InputJsonObject,
    },
  });
}
