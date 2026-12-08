'use server';
import { revalidatePath } from 'next/cache';
import { unstable_rethrow } from 'next/navigation';
import { TRPCError } from '@trpc/server';
import { createTRPCContext } from '@/server/trpc';
import { pharmacyPrepaidRouter } from '../prepaid-router';
import { PrepaidReferenceUsedError } from '@/lib/pharmacy/prepaid-tiers';
export type PrepaidFormState = {
  status: 'idle' | 'saved' | 'error';
  message: string;
  receipt?: {
    id: string;
    /** The entry's number on the customer's prepaid ledger: the reference people read. */
    sequence?: number;
    amountMinor: number;
    balanceMinor: number;
    refundable: boolean | null;
    tier: string | null;
    createdAt: string;
  };
  /** R3.6: the settings version this save created; the form's next save is checked against it. */
  version?: number;
  /** S3: the payment reference was already used; its first record stands. */
  alreadyRecorded?: boolean;
  /** R3.9: the customer PIN version this reset created. */
  pin?: { customerId: string; version: number };
};
export async function savePrepaid(
  _state: PrepaidFormState,
  form: FormData
): Promise<PrepaidFormState> {
  try {
    const caller = pharmacyPrepaidRouter.createCaller(await createTRPCContext());
    const tiers = JSON.parse(String(form.get('tiers') ?? '[]'));
    // R3.6: the version the form was opened on. A missing value is refused, not read as 0.
    const expectedVersion = String(form.get('expectedVersion') ?? '');
    const saved = await caller.save({
      refundable: form.get('refundable') === 'on',
      tiers,
      expectedVersion: /^\d{1,9}$/.test(expectedVersion) ? Number(expectedVersion) : -1,
    });
    revalidatePath('/pharmacy/loyalty/prepaid');
    return {
      status: 'saved',
      version: saved.version,
      message:
        'Dated tier settings saved. Future upfront payments use these settings; existing funds keep their receipt terms.',
    };
  } catch (error) {
    unstable_rethrow(error);
    return {
      status: 'error',
      message:
        error instanceof TRPCError && error.code === 'FORBIDDEN'
          ? 'Only an authorized owner can save tiers.'
          : error instanceof TRPCError && error.code === 'CONFLICT'
            ? error.message
            : 'Settings were not saved. Enter unique tier names and amounts, and discounts above 0% up to 99.99%.',
    };
  }
}
export async function recordPrepaid(
  _state: PrepaidFormState,
  form: FormData
): Promise<PrepaidFormState> {
  try {
    // R3.2: the movement is read exactly. A missing or unknown kind is refused, never
    // recorded as a payment.
    const kind = form.get('kind');
    if (kind !== 'PAYMENT' && kind !== 'REFUND')
      return {
        status: 'error',
        message: 'Choose whether this is an upfront payment or a refund. Nothing was recorded.',
      };
    const caller = pharmacyPrepaidRouter.createCaller(await createTRPCContext());
    const amount = String(form.get('amount') ?? '');
    if (!/^\d{1,8}(\.\d{1,2})?$/.test(amount))
      return { status: 'error', message: 'Enter a positive amount with up to two decimals.' };
    const [whole, fraction = ''] = amount.split('.');
    const entry = await caller.move({
      branchId: String(form.get('branchId')),
      customerId: String(form.get('customerId')),
      deviceId: String(form.get('deviceId')),
      amountMinor: Number(whole) * 100 + Number(fraction.padEnd(2, '0')),
      idempotencyKey: String(form.get('idempotencyKey')),
      kind,
      ...(form.get('pin') ? { pin: String(form.get('pin')) } : {}),
      // R3.9: a new customer PIN names the PIN version the form was opened on; a missing
      // version is refused, not read as the first one.
      ...(kind === 'PAYMENT' && form.get('customerPin')
        ? {
            customerPin: String(form.get('customerPin')),
            expectedPinVersion: /^\d{1,9}$/.test(String(form.get('expectedPinVersion') ?? ''))
              ? Number(form.get('expectedPinVersion'))
              : -1,
          }
        : {}),
    });
    revalidatePath('/pharmacy/loyalty/prepaid');
    return {
      status: 'saved',
      message:
        kind === 'REFUND'
          ? 'Refund recorded. Print the receipt for the customer.'
          : 'Payment recorded. Print the receipt for the customer.',
      receipt: {
        id: entry.id,
        sequence: entry.sequence,
        amountMinor: entry.amountMinor,
        balanceMinor: entry.balanceAfterMinor,
        refundable: entry.refundable,
        tier: entry.tierAfter,
        createdAt: entry.createdAt.toISOString(),
      },
    };
  } catch (error) {
    unstable_rethrow(error);
    if (error instanceof TRPCError && error.cause instanceof PrepaidReferenceUsedError)
      return { status: 'error', message: error.message, alreadyRecorded: true };
    return {
      status: 'error',
      message:
        error instanceof TRPCError && error.code === 'BAD_REQUEST'
          ? error.message
          : 'Payment was not confirmed. Check owner access, the open drawer and approval credential for refunds. Retry with the same reference; do not collect money again.',
    };
  }
}
export async function setCustomerPrepaidPin(
  _state: PrepaidFormState,
  form: FormData
): Promise<PrepaidFormState> {
  try {
    const caller = pharmacyPrepaidRouter.createCaller(await createTRPCContext());
    // R3.9: the PIN version the form was opened on. A missing value is refused, not read as 0.
    const expectedPinVersion = String(form.get('expectedPinVersion') ?? '');
    const customerId = String(form.get('customerId'));
    const reset = await caller.setPin({
      customerId,
      customerPin: String(form.get('customerPin') ?? ''),
      expectedPinVersion: /^\d{1,9}$/.test(expectedPinVersion) ? Number(expectedPinVersion) : -1,
    });
    return {
      status: 'saved',
      message: 'The customer’s new prepaid PIN is set.',
      pin: { customerId, version: reset.pinVersion },
    };
  } catch (error) {
    unstable_rethrow(error);
    return {
      status: 'error',
      message:
        error instanceof TRPCError && error.code === 'FORBIDDEN'
          ? 'Only the owner can set a customer’s prepaid PIN.'
          : error instanceof TRPCError && error.code === 'CONFLICT'
            ? error.message
            : 'PIN not set. Ask the customer to enter 4 to 8 digits.',
    };
  }
}
