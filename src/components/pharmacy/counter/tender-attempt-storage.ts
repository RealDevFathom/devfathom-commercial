import { browserUuid } from '@/lib/browser-uuid';
import { z } from '@/lib/zod-csp';
import type { inferRouterInputs } from '@trpc/server';
import type { AppRouter } from '@/server/routers/_app';
import {
  isManualTender,
  MANUAL_CARD_APPROVAL_CODE,
  BANK_TRANSFER_REFERENCE_MAX_LENGTH,
  hasValidTenderProviderReference,
  legacyCardSlip,
  optionalCardCaptureSchema,
  manualCardCaptureSchema,
  manualTenderCaptureSchema,
} from '@/lib/pharmacy/manual-payments';

export type TenderAttemptInput = inferRouterInputs<AppRouter>['pharmacySales']['tender'];
type LegacyProof = { legacyCardDigest: string; slipDigest?: string };
export type TenderAttemptScope = { organizationId: string; accountId: string; branchId: string };
export type TenderDraft = { amount: string; cashReceived: string };
export type TenderAttempt = {
  version: 1 | 2;
  scope: TenderAttemptScope;
  input: TenderAttemptInput;
  draft: TenderDraft;
  /** In memory only. A historic card may be checked, never submitted or discarded. */
  legacyProof?: Promise<LegacyProof | null>;
};

const id = z.string().trim().min(1).max(128);
const scopeSchema = z.object({ organizationId: id, accountId: id, branchId: id }).strict();
const minor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const amountText = z
  .string()
  .max(32)
  .regex(/^\s*(?:\d{1,12}(?:\.\d{1,2})?)?\s*$/);
const storedSchema = z
  .object({
    version: z.union([z.literal(1), z.literal(2)]),
    scope: scopeSchema,
    input: z
      .object({
        branchId: id,
        saleId: id,
        deviceId: id,
        businessDate: z.string().datetime({ offset: false }),
        type: z.enum([
          'CASH',
          'CARD',
          'BANK_TRANSFER',
          'WALLET',
          'CREDIT',
          'KHATA',
          'RAAST',
          'JAZZCASH',
          'EASYPAISA',
        ]),
        amountMinor: minor.positive(),
        cashReceivedMinor: minor.optional(),
        idempotencyKey: z.string().trim().min(1).max(160),
        familyAccountId: id.optional(),
        ownerOverride: z.boolean().optional(),
        overrideReason: z.string().trim().min(1).max(500).optional(),
        providerRef: z.string().max(BANK_TRANSFER_REFERENCE_MAX_LENGTH).optional(),
        payerName: z.string().trim().min(1).max(100).optional(),
        referenceSkipped: z.boolean().optional(),
        approvalCode: z.string().regex(MANUAL_CARD_APPROVAL_CODE).optional(),
        buyerName: z.string().trim().min(1).max(200).optional(),
      })
      .strict(),
    draft: z.object({ amount: amountText, cashReceived: amountText }).strict(),
  })
  .strict();

export const TENDER_STORAGE_MESSAGE =
  'Payment recovery storage is unavailable or unreadable. No new payment can be sent. Keep this browser data and ask a supervisor for help; do not clear it to retry payment.';

// The existing counter device uses localStorage. The offline terminal document
// is device-bound, has no account scope, and permits replay/discard: it cannot
// hold an online uncertain tender. This record has no queue, expiry or replay.
export function tenderAttemptStorageKey(scope: TenderAttemptScope): string {
  const parsed = scopeSchema.parse(scope);
  return `devfathom.pharmacy.counter.attempt:${JSON.stringify([
    parsed.organizationId,
    parsed.accountId,
    parsed.branchId,
  ])}`;
}

function sameScope(a: TenderAttemptScope, b: TenderAttemptScope): boolean {
  return (
    a.organizationId === b.organizationId &&
    a.accountId === b.accountId &&
    a.branchId === b.branchId
  );
}

function textMinor(value: string): number | null {
  if (!value.trim()) return null;
  const [major, fraction = ''] = value.trim().split('.');
  return Number(major) * 100 + Number(fraction.padEnd(2, '0'));
}

async function digest(input: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify(input));
  const result = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(result), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

function decode(raw: string, scope: TenderAttemptScope, recovering = false): TenderAttempt {
  if (raw.length > 4096) throw new Error(TENDER_STORAGE_MESSAGE);
  const stored = storedSchema.parse(JSON.parse(raw));
  const input = stored.input;
  const legacy =
    recovering && input.type === 'CARD' && legacyCardSlip(input.providerRef, input.approvalCode);
  if (!legacy && !hasValidTenderProviderReference(input)) throw new Error(TENDER_STORAGE_MESSAGE);
  if (stored.version === 2 && input.type !== 'CARD') throw new Error(TENDER_STORAGE_MESSAGE);
  const date = new Date(input.businessDate);
  if (isManualTender(input.type)) {
    if (input.approvalCode !== undefined) throw new Error(TENDER_STORAGE_MESSAGE);
    manualTenderCaptureSchema.parse({
      type: input.type,
      providerRef: input.providerRef,
      payerName: input.payerName,
      referenceSkipped: input.referenceSkipped,
    });
  } else if (input.type === 'CARD') {
    if (input.payerName !== undefined || input.referenceSkipped !== undefined)
      throw new Error(TENDER_STORAGE_MESSAGE);
    const schema =
      stored.version === 1 && (input.providerRef !== undefined || input.approvalCode !== undefined)
        ? manualCardCaptureSchema
        : optionalCardCaptureSchema;
    if (!legacy)
      schema.parse({
        providerRef: input.providerRef,
        approvalCode: input.approvalCode,
      });
  } else if (input.type === 'BANK_TRANSFER') {
    // Old uncertain transfers without references still need outcome recovery.
    if (
      input.approvalCode !== undefined ||
      input.payerName !== undefined ||
      input.referenceSkipped !== undefined
    )
      throw new Error(TENDER_STORAGE_MESSAGE);
  } else if (
    input.approvalCode !== undefined ||
    input.providerRef !== undefined ||
    input.payerName !== undefined ||
    input.referenceSkipped !== undefined
  ) {
    throw new Error(TENDER_STORAGE_MESSAGE);
  }
  if (
    (input.type === 'KHATA' && !input.familyAccountId) ||
    ((input.familyAccountId !== undefined ||
      input.ownerOverride !== undefined ||
      input.overrideReason !== undefined) &&
      !['KHATA', 'CREDIT'].includes(input.type)) ||
    !sameScope(stored.scope, scope) ||
    input.branchId !== scope.branchId ||
    !Number.isFinite(date.getTime()) ||
    date.toISOString() !== input.businessDate ||
    (stored.draft.amount.trim() && textMinor(stored.draft.amount) !== input.amountMinor) ||
    (input.type === 'CASH' &&
      textMinor(stored.draft.cashReceived) !== (input.cashReceivedMinor ?? null)) ||
    (input.type !== 'CASH' &&
      (input.cashReceivedMinor !== undefined || stored.draft.cashReceived !== '')) ||
    (input.cashReceivedMinor !== undefined && input.cashReceivedMinor < input.amountMinor)
  ) {
    throw new Error(TENDER_STORAGE_MESSAGE);
  }
  if (legacy) {
    // The storage schema preserves the router's original field order. Never put the old
    // reference, approval or buyer in a draft, URL or result returned to the counter.
    const { buyerName, ...slip } = input;
    const { branchId, saleId, deviceId, amountMinor, idempotencyKey } = input;
    const legacyProof = Promise.all([digest(input), buyerName ? digest(slip) : undefined])
      .then(([legacyCardDigest, slipDigest]) => ({
        legacyCardDigest,
        ...(slipDigest && { slipDigest }),
      }))
      .catch(() => null);
    return {
      ...stored,
      input: {
        branchId,
        saleId,
        deviceId,
        businessDate: date,
        type: 'CARD',
        amountMinor,
        idempotencyKey,
      },
      legacyProof,
    };
  }
  return { ...stored, input: { ...input, businessDate: date } };
}

export type TenderAttemptRead =
  { status: 'empty' } | { status: 'pending'; attempt: TenderAttempt } | { status: 'blocked' };

export function readTenderAttempt(scope: TenderAttemptScope): TenderAttemptRead {
  try {
    // Read exactly the authenticated scope's key; never enumerate other accounts.
    const raw = window.localStorage.getItem(tenderAttemptStorageKey(scope));
    return raw === null
      ? { status: 'empty' }
      : { status: 'pending', attempt: decode(raw, scope, true) };
  } catch {
    return { status: 'blocked' };
  }
}

export function persistTenderAttempt(attempt: TenderAttempt): void {
  const raw = JSON.stringify(attempt);
  decode(raw, attempt.scope); // Strict allowlist rejects extra/private fields before writing.
  const key = tenderAttemptStorageKey(attempt.scope);
  if (window.localStorage.getItem(key) !== null) throw new Error(TENDER_STORAGE_MESSAGE);
  window.localStorage.setItem(key, raw);
  if (window.localStorage.getItem(key) !== raw) throw new Error(TENDER_STORAGE_MESSAGE);
}

/**
 * DEV-712: a supervisor's discard claims its attempt's key for good. The counter's amount-based
 * key would come out the same for the next payment of that amount on that bill, so a
 * discarded key gets a fresh attempt suffix; any other key is kept, so a double tap replays.
 */
export function freshTenderKey(key: string, discarded: ReadonlySet<string>): string {
  if (!discarded.has(key)) return key;
  return `${key}:retry:${browserUuid()}`;
}

/** Only call after server acceptance or a proven transactional rejection. */
export function clearTenderAttempt(attempt: TenderAttempt): void {
  if (attempt.legacyProof) throw new Error(TENDER_STORAGE_MESSAGE);
  const key = tenderAttemptStorageKey(attempt.scope);
  const raw = window.localStorage.getItem(key);
  if (raw !== null && JSON.stringify(decode(raw, attempt.scope)) !== JSON.stringify(attempt)) {
    throw new Error(TENDER_STORAGE_MESSAGE);
  }
  window.localStorage.removeItem(key);
  if (window.localStorage.getItem(key) !== null) throw new Error(TENDER_STORAGE_MESSAGE);
}

/** Clear only the exact legacy card that an authenticated outcome read confirmed. */
export async function clearAcceptedLegacyCard(attempt: TenderAttempt) {
  const key = tenderAttemptStorageKey(attempt.scope);
  const raw = window.localStorage.getItem(key);
  if (!raw) throw new Error(TENDER_STORAGE_MESSAGE);
  const current = decode(raw, attempt.scope, true);
  const proof = await attempt.legacyProof;
  if (
    !proof ||
    proof.legacyCardDigest !== (await current.legacyProof)?.legacyCardDigest ||
    JSON.stringify(attempt) !== JSON.stringify(current) ||
    window.localStorage.getItem(key) !== raw
  )
    throw new Error(TENDER_STORAGE_MESSAGE);
  window.localStorage.removeItem(key);
  if (window.localStorage.getItem(key) !== null) throw new Error(TENDER_STORAGE_MESSAGE);
}
