import { TRPCError } from '@trpc/server';

import { PharmacyInventoryError } from './inventory';

const ACTION_FAILURE_MESSAGES = {
  inventory: 'The inventory action could not be completed. Review the fields and try again.',
  finance: 'The finance action could not be completed. Review the fields and try again.',
} as const;

/** Fixed copy shown when an inventory action is refused because the actor lacks inventory access. */
export const PHARMACY_INVENTORY_ACCESS_DENIED_MESSAGE =
  'You don’t have inventory access — ask an owner.';

export const PHARMACY_FINANCE_ACCESS_DENIED_MESSAGE =
  'Ask your workspace owner for finance access to view these pharmacy accounts.';

export const PHARMACY_FINANCE_MANAGE_DENIED_MESSAGE =
  'Ask your workspace owner for permission to manage pharmacy account transactions.';

type SupplierPaymentRefusalReason = 'RECORDED_BY_PAYER' | 'APPROVAL_REQUIRED';

function paymentNotice(reason: SupplierPaymentRefusalReason) {
  return reason === 'RECORDED_BY_PAYER'
    ? 'Someone else must post a payment you recorded.'
    : 'Enter the approving administrator’s PIN or authenticator code.';
}

export class SupplierPaymentRefusal extends TRPCError {
  constructor(readonly reason: SupplierPaymentRefusalReason) {
    super({ code: 'FORBIDDEN', message: paymentNotice(reason) });
  }
}

/** Only a refusal raised by the supplier approval policy has a public payment notice. */
export function supplierPaymentRefusalNotice(error: unknown) {
  return error instanceof SupplierPaymentRefusal ? paymentNotice(error.reason) : null;
}

/** Return user-safe copy without exposing details from an unexpected server failure. */
export function pharmacyActionErrorMessage(surface: keyof typeof ACTION_FAILURE_MESSAGES): string {
  return ACTION_FAILURE_MESSAGES[surface];
}

/**
 * True only for a tRPC FORBIDDEN rejection. Reads nothing but the error class and its
 * code, so no message, cause, or other server detail can leak through this check.
 */
export function isPharmacyActionForbidden(error: unknown): boolean {
  return error instanceof TRPCError && error.code === 'FORBIDDEN';
}

/** Shown in place of the recall form to someone without pharmacy safety permission. */
export const PHARMACY_RECALL_SAFETY_DENIED_MESSAGE =
  'Only someone with safety permission can issue a recall. Ask an owner.';

const COUNT_NEEDS_SECOND_PERSON_MESSAGE =
  'A second person has to approve this count because you started it. Ask a colleague to approve it.';
const COUNT_SOLO_ONLY_MESSAGE =
  'Only an owner who works alone can approve their own count, with their own PIN.';
const TRANSFERS_SWITCHED_OFF_MESSAGE =
  'Branch transfers are switched off. Ask an owner to switch them on.';

/**
 * Plain sentences for inventory refusals that would otherwise fall to the generic copy: a count
 * the same person started, a transfer while transfers are off, and a recall raised without
 * pharmacy safety permission. Reads only the error class, its code and the server's fixed
 * refusal code, never a free-text message, so nothing else can leak through it.
 */
export function inventoryActionRefusal(action: string, error: unknown): string | null {
  if (!(error instanceof TRPCError)) return null;
  if (action === 'approve-count') {
    if (error.cause instanceof PharmacyInventoryError && error.cause.reason === 'COAUTH_REQUIRED')
      return COUNT_NEEDS_SECOND_PERSON_MESSAGE;
    if (error.code === 'FORBIDDEN') return COUNT_SOLO_ONLY_MESSAGE;
  }
  if (
    (action === 'allocate-transfer' ||
      action === 'approve-transfer' ||
      action === 'dispatch-transfer') &&
    error.code === 'FORBIDDEN' &&
    error.message === 'BRANCH_TRANSFERS_DISABLED'
  )
    return TRANSFERS_SWITCHED_OFF_MESSAGE;
  if (action === 'create-recall' && error.code === 'FORBIDDEN')
    return PHARMACY_RECALL_SAFETY_DENIED_MESSAGE;
  return null;
}
