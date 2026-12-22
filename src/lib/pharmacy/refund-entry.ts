import 'server-only';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { anyCardTerminalTender } from './card-terminal/open-attempts';
import { refundPharmacyTenderViaProvider, type ProviderRefundDeps } from './provider-refund';
import { resolveProviderRefundAdapter, tenantRunner } from './provider-refund-recovery';
import { PREPAID_PROVIDER } from './prepaid-tiers';
import {
  PharmacySettlementError,
  refundPharmacyTender,
  type PharmacySettlementOptions,
} from './settlement';
import type { LedgerScope } from './stock-ledger';

/**
 * DEV-1073: the one function every production refund goes through.
 *
 * A refund to a certified payment company is never sent from inside a database transaction: if
 * that transaction rolled back after the provider approved, money would have left with nothing
 * booked. A tender paid through a certified provider therefore takes the attempt path
 * (`refundPharmacyTenderViaProvider`: record the attempt, call the provider, then book). Every
 * other tender (cash, prepaid, a manual card or wallet slip, a card-terminal charge refunded
 * through its own process) keeps the single transaction of `refundPharmacyTender`, unchanged.
 * The local simulator moves no money and keeps the single transaction too.
 *
 * `refundPharmacyTender` itself still refuses a provider call without an attempt
 * (PROVIDER_REFUND_NEEDS_ATTEMPT), so a caller that skips this function cannot move money either.
 */

type RefundCommand = Parameters<typeof refundPharmacyTender>[2];

/** What a provider refund that is not booked yet looks like to a caller. */
export type ProviderRefundPending = {
  providerRefundPending: true;
  outcome: 'UNKNOWN' | 'IN_PROGRESS' | 'NEEDS_REVIEW';
  attemptId: string;
};

/**
 * The provider path for this scope, or null when no certified provider serves the tender. NO
 * PROVIDER IS BOUND TODAY (`resolveProviderRefundAdapter`), so every provider tender is refused
 * as uncertified, exactly as before. Binding one is its own reviewed change.
 */
export async function providerRefundDepsFor(
  scope: LedgerScope,
  provider: string | null
): Promise<ProviderRefundDeps | null> {
  if (!provider) return null;
  const adapter = await resolveProviderRefundAdapter(scope, provider);
  return adapter ? { run: tenantRunner(scope), adapter } : null;
}

/**
 * Refunds one tender. `providerRefunds` is the provider path the caller may use: null where the
 * caller cannot leave its own transaction (a refund booked together with a stock return), in which
 * case a provider tender is refused as uncertified rather than called from inside it.
 */
export async function refundPharmacyTenderRouted(
  db: ScopedDb,
  scope: LedgerScope,
  input: RefundCommand,
  options: PharmacySettlementOptions,
  providerRefunds: ProviderRefundDeps | null
) {
  const tender = await db.pharmacyTender.findFirst({
    where: {
      id: input.originalTenderId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    select: { id: true, type: true, provider: true },
  });
  const providerBacked =
    tender !== null &&
    (tender.type === 'CARD' || tender.type === 'WALLET') &&
    tender.provider !== PREPAID_PROVIDER &&
    !input.adapter?.localSandbox &&
    // A card-terminal charge goes back through its own review route, never this one.
    !(input.adapter === undefined && (await anyCardTerminalTender(db, scope, [tender]))) &&
    // A cashier's manual cash fallback for a card or wallet slip never reaches a provider.
    !(input.adapter === undefined && input.manualCashFallback === true);
  if (!providerBacked) return refundPharmacyTender(db, scope, input, options);
  if (!providerRefunds) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
  const { adapter: _ignored, providerPhase: _phase, ...command } = input;
  void _ignored;
  void _phase;
  const outcome = await refundPharmacyTenderViaProvider(providerRefunds, scope, command, options);
  if (outcome.outcome === 'APPROVED')
    return {
      refundId: outcome.refundId,
      manualReversalRequired: false,
      originalTenderId: outcome.originalTenderId,
      amountMinor: outcome.amountMinor,
      replayed: outcome.replayed,
    };
  if (outcome.outcome === 'DECLINED') throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
  return {
    providerRefundPending: true,
    outcome: outcome.outcome,
    attemptId: outcome.attemptId,
  } satisfies ProviderRefundPending;
}
