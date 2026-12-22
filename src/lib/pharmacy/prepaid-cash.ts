import 'server-only';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { LedgerScope } from './stock-ledger';
import { foldExpectedCash, type DrawerMovement } from './settlement';
import {
  movePrepaid,
  postPrepaidCash,
  PrepaidError,
  prepaidPinIsSet,
  setPrepaidPin,
} from './prepaid-tiers';

export const PREPAID_REFUND_EXCEEDS_DRAWER =
  'The drawer does not hold enough cash for this refund. Refund no more than the drawer’s expected cash.';

/**
 * DEV-863: an upfront cash payment or a prepaid cash refund through an open drawer. The caller
 * has locked the drawer's business day (lockOpenPharmacyDrawer) and checked the operator, in
 * this same transaction. A retried key replays the first record: no second balance change,
 * drawer movement or journal entry.
 */
export async function recordPrepaidCash(
  db: ScopedDb,
  scope: LedgerScope,
  drawer: { id: string },
  input: {
    customerId: string;
    kind: 'PAYMENT' | 'REFUND';
    amountMinor: number;
    idempotencyKey: string;
  } & (
    | { customerPin?: undefined; expectedPinVersion?: undefined }
    /** R3.9: a new PIN names the PIN version its form was opened on, like an owner reset. */
    | { customerPin: string; expectedPinVersion: number }
  )
) {
  // The customer chooses their spend PIN when they first pay; nothing spends without it.
  if (
    input.kind === 'PAYMENT' &&
    !input.customerPin &&
    !(await prepaidPinIsSet(db, scope.organizationId, input.customerId))
  )
    throw new PrepaidError('The customer must choose a prepaid PIN with their first payment.');
  const entry = await movePrepaid(db, scope, {
    customerId: input.customerId,
    kind: input.kind,
    amountMinor: input.amountMinor,
    idempotencyKey: input.idempotencyKey,
  });
  if (entry.replayed) return entry;
  if (input.kind === 'REFUND') {
    // R3.3: refund cash comes out of this drawer, so it may never pay out more than the drawer
    // is expected to hold. The day lock the caller holds serializes every cash movement.
    const movements = await db.pharmacyDrawerMovement.findMany({
      where: { organizationId: scope.organizationId, drawerSessionId: drawer.id },
      select: { kind: true, amountMinor: true },
    });
    // An open drawer has no closing count; the fold reads every cash movement it holds.
    const cash = movements.filter((m): m is DrawerMovement => m.kind !== 'CLOSING_COUNT');
    if (input.amountMinor > foldExpectedCash(cash))
      throw new PrepaidError(PREPAID_REFUND_EXCEEDS_DRAWER);
  }
  // R3.9: compare-and-set like a reset. A stale PIN refuses the whole payment, money included.
  if (input.kind === 'PAYMENT' && input.customerPin)
    await setPrepaidPin(db, scope, {
      customerId: input.customerId,
      pin: input.customerPin,
      expectedPinVersion: input.expectedPinVersion,
    });
  await db.pharmacyDrawerMovement.create({
    data: {
      organizationId: scope.organizationId,
      drawerSessionId: drawer.id,
      kind: input.kind === 'PAYMENT' ? 'PAID_IN' : 'PAID_OUT',
      amountMinor: input.amountMinor,
      reason: `Prepaid ${entry.id}`,
      actorId: scope.actorId,
    },
  });
  await postPrepaidCash(db, scope, entry);
  return entry;
}
