import { postJournalEntry } from '@/lib/finance/journal';
import {
  recordTerminalRefundRoot,
  reversedTenderRefundIds,
} from './card-terminal/provider-refunds';
import { pricePrepaidSale } from './prepaid-discount';
import { assertPrepaidPin, movePrepaid, PREPAID_PROVIDER } from './prepaid-tiers';
import { requestCounterEvidence } from './counter-evidence';
import {
  isPharmacyCurrentBusinessDate,
  pharmacyBusinessDate,
  pharmacyBusinessDay,
} from './business-day';
import { readPharmacyDayClock } from './business-day-clock';
import 'server-only';

import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertPostingPeriodsOpen } from '@/lib/finance/journal';

import { reverseRefundedEarnedPoints } from './customer-loyalty-earned-reversal';
import { accrueSalePoints, restoreRefundedLoyaltyPoints } from './customer-loyalty';
import { PharmacySaleError, returnedLineValue } from './sales';
import { postDailyCloseEntry, postTenderEntry, postTenderRefundEntry } from './finance-postings';
import { firstCloseIsFinal } from './migration/first-close';
import { assertSaleBatchesSellable } from './sale-batch-safety';
import { completePaidPharmacySale, completionSaleInclude } from './sale-completion';
import { assertRxSaleAllowed } from './rx-sale-gate';
import { assertRxLinesPrescribed } from './rx-prescription-reference';
import { assertStoredPharmacyMayOperate } from './regulatory';
import type { LedgerScope } from './stock-ledger';
import { paymentSandboxAdmitted } from './payment-sandbox-admission';
import { authenticatePharmacyCommand, validateLeasedReceiptReplay } from './sales';
import type { PharmacyCommandAuthentication, PharmacyLeasedReceipt } from './sales';
import {
  isManualTender,
  validateManualTender,
  type ManualTenderType,
  aggregateTenderTotals,
  MANUAL_CARD_PROVIDER,
  legacyCardSlip,
  manualCardCaptureSchema,
  optionalCardCaptureSchema,
  optionalTransferCaptureSchema,
  bankTransferCaptureSchema,
} from './manual-payments';
import { readManualPaymentSettings } from './manual-payment-settings';
import { counterOperatorDenial } from './counter-capability';
import {
  anyCardTerminalTender,
  countOpenCardTerminalAttempts,
} from './card-terminal/open-attempts';
import { countOpenProviderRefundAttempts } from './provider-refund-open';

export type PharmacyTenderType =
  'CASH' | 'CARD' | 'BANK_TRANSFER' | 'WALLET' | 'CREDIT' | ManualTenderType;

export class PharmacySettlementError extends Error {
  constructor(
    readonly reason:
      | 'DAY_CLOSED'
      | 'BUSINESS_DATE_NOT_CURRENT'
      | 'BUSINESS_DAY_NOT_STARTED'
      | 'INVALID_BUSINESS_DATE'
      | 'INVALID_RECEIPT_LEASE'
      | 'LEASE_REQUIRES_SETTLEMENT'
      | 'SALE_NOT_OPEN'
      | 'INVALID_AMOUNT'
      | 'OVER_TENDER'
      | 'SHOP_CASH_REQUIRED'
      | 'DRAWER_NOT_OPEN'
      | 'DRAWER_FROM_EARLIER_DAY'
      | 'DRAWER_NOT_YOURS'
      | 'CASHIER_NOT_ASSIGNED'
      | 'REFUND_EXCEEDS_TENDER'
      | 'IDEMPOTENCY_CONFLICT'
      | 'UNCERTIFIED_PROVIDER'
      | 'MOCK_PROVIDER_IN_RELEASE'
      | 'OPEN_DRAWER'
      | 'REOPEN_REASON_REQUIRED'
      | 'INVALID_MANUAL_CAPTURE'
      | 'DAY_NOT_CLOSED'
      | 'REOPEN_NOT_TODAY'
      | 'PREPAID_REFUND_RESTORES_BALANCE'
      | 'TENDER_ATTEMPT_DISCARDED'
      | 'CARD_TERMINAL_PAYMENT_OPEN'
      | 'CARD_TERMINAL_REFUND_VIA_PROVIDER'
      // DEV-1073: a provider refund is sent only after its attempt is committed, never in here.
      | 'PROVIDER_REFUND_NEEDS_ATTEMPT'
      // DEV-1073: a refund to the payment company is not settled yet, so the shift, day or period
      // it belongs to cannot close.
      | 'PROVIDER_REFUND_OPEN'
      // DEV-958B: cash shifts (cash-shifts.ts and the database guards).
      | 'SHIFTS_NOT_ENABLED'
      | 'SHIFT_NOT_FOUND'
      | 'SHIFT_NOT_OPEN'
      | 'SHIFT_OTHER_DAY'
      | 'SHIFT_OPEN'
      | 'SHIFT_ALREADY_OPEN'
      | 'SHIFT_ALREADY_CLOSED'
      | 'SHIFT_NOTE_REQUIRED'
      | 'SHIFT_APPROVAL_REQUIRED'
      | 'SHIFT_COUNT_MISMATCH'
      | 'SHIFT_CHANGED'
      | 'SHIFT_HANDOVER_BY_CLOSE'
      | 'SHIFT_APPROVAL_REFUSED'
      | 'SHIFT_APPROVAL_LOCKED'
      | 'SHIFT_APPROVAL_NEEDS_ANOTHER'
      | 'SHIFT_APPROVAL_NOT_ELIGIBLE'
  ) {
    super(reason);
  }
}

/** Messages raised by the cash-shift database guards (migration 20261118126400_pharmacy_cash_shifts). */
const CASH_SHIFT_DATABASE_REFUSALS = [
  ['PHARMACY_SHIFT_NOT_OPEN', 'SHIFT_NOT_OPEN'],
  ['PHARMACY_SHIFT_OTHER_DAY', 'SHIFT_OTHER_DAY'],
  ['PHARMACY_SHIFT_OPEN', 'SHIFT_OPEN'],
  ['PHARMACY_SHIFT_COUNT_MISMATCH', 'SHIFT_COUNT_MISMATCH'],
  ['PHARMACY_SHIFT_EXPECTED_MISMATCH', 'SHIFT_CHANGED'],
  // DEV-1073: the database's own refusal to close over an unsettled provider refund.
  ['PHARMACY_PROVIDER_REFUND_OPEN', 'PROVIDER_REFUND_OPEN'],
] as const;

/**
 * DEV-958B: a cash-shift refusal the database raised, as the typed reason the counter words.
 * Adapters word a raised exception differently, so only the private sentinel is matched.
 */
export function cashShiftRefusal(error: unknown): PharmacySettlementError | null {
  if (!(error instanceof Error)) return null;
  const match = CASH_SHIFT_DATABASE_REFUSALS.find(([sentinel]) =>
    error.message.includes(`${sentinel}:`)
  );
  return match ? new PharmacySettlementError(match[1]) : null;
}

/**
 * DEV-958B: before a provider is asked to move money, the counter must be able to take it: on a
 * branch that runs cash shifts, its drawer's shift is open on this business day. The database
 * answers with the same rule the money insert applies, and keeps the shift row share-locked until
 * the transaction ends, so the shift cannot close between the charge and its tender.
 */
export async function requireCashShiftForProvider(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  input: { deviceId: string; businessDate: Date }
) {
  await withCashShiftRefusal(
    db.$queryRaw(
      Prisma.sql`SELECT pharmacy_require_cash_shift(${scope.organizationId}, ${scope.branchId}, ${input.deviceId}, ${input.businessDate}::date) AS "shiftId"`
    )
  );
}

/**
 * DEV-977B: a bill line is changed or removed only where money could be taken for the bill now.
 * On a branch that runs cash shifts the counter's drawer must have its shift open on this business
 * day (the payment rule, asked of the same database function, which share-locks the shift row
 * until the transaction ends so the shift cannot close in between), and the bill must not belong
 * to a shift that has closed: the shift its creator had open when the bill was started. Returns
 * the open shift the change happens in, or null where the counter runs no shifts.
 */
export async function requireCashShiftForLineChange(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  input: { deviceId: string | null; businessDate: Date },
  bill: { createdAt: Date; createdByUserId: string }
): Promise<string | null> {
  const [row] = await withCashShiftRefusal(
    db.$queryRaw<{ shiftId: string | null }[]>(
      Prisma.sql`SELECT pharmacy_require_cash_shift(${scope.organizationId}, ${scope.branchId}, ${input.deviceId}, ${input.businessDate}::date) AS "shiftId"`
    )
  );
  const billShift = await db.pharmacyCashShift.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      cashierId: bill.createdByUserId,
      openedAt: { lte: bill.createdAt },
      OR: [{ closedAt: null }, { closedAt: { gt: bill.createdAt } }],
    },
    orderBy: [{ openedAt: 'desc' }, { id: 'desc' }],
    select: { status: true },
  });
  if (billShift?.status === 'CLOSED') throw new PharmacySaleError('LINE_ON_CLOSED_SHIFT');
  return row?.shiftId ?? null;
}

/** Runs a money write; a cash-shift refusal from the database guard becomes its typed reason. */
export async function withCashShiftRefusal<T>(write: Promise<T>): Promise<T> {
  try {
    return await write;
  } catch (error) {
    throw cashShiftRefusal(error) ?? error;
  }
}

export interface PharmacyPaymentAdapter {
  readonly name: string;
  readonly certified: boolean;
  readonly localSandbox?: true;
  execute(input: {
    capability: 'SALE' | 'REFUND';
    amountMinor: number;
    operationRef: string;
    priorRef?: string;
  }): Promise<{ approved: boolean; providerRef: string }>;
  /**
   * DEV-1073: asks the provider what became of an earlier operation, by its operation reference.
   * Optional: an adapter that cannot answer leaves an interrupted refund for a person to review.
   */
  status?(input: {
    capability: 'REFUND';
    operationRef: string;
  }): Promise<
    { state: 'APPROVED'; providerRef: string } | { state: 'DECLINED' } | { state: 'UNKNOWN' }
  >;
}

export function requireReleaseSafeAdapter(
  adapter: PharmacyPaymentAdapter,
  environment = process.env.NODE_ENV
) {
  if (adapter.localSandbox) {
    if (adapter.name !== 'LOCAL_TOKEN_SANDBOX' || !paymentSandboxAdmitted())
      throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
    return adapter;
  }
  if (environment === 'production' && adapter.name.toUpperCase() === 'MOCK')
    throw new PharmacySettlementError('MOCK_PROVIDER_IN_RELEASE');
  if (!adapter.certified) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
  return adapter;
}

export function saleTotalMinor(
  lines: readonly {
    quantity: number;
    unitPriceMinor: number;
    grossMinor?: number;
    discountMinor: number;
  }[]
) {
  return lines.reduce(
    (total, line) =>
      total + (line.grossMinor ?? line.quantity * line.unitPriceMinor) - line.discountMinor,
    0
  );
}

export function assertPositiveMinor(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new PharmacySettlementError('INVALID_AMOUNT');
}

function hash(value: unknown) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

const tenderResultSchema = z
  .object({
    tenderId: z.string().min(1),
    settled: z.boolean(),
    receiptNumber: z.number().int().positive().nullable(),
    remainingMinor: z.number().int().nonnegative(),
  })
  .strict()
  .refine((result) =>
    result.settled
      ? result.receiptNumber !== null && result.remainingMinor === 0
      : result.receiptNumber === null && result.remainingMinor > 0
  );

export type PharmacyTenderOutcome =
  | { status: 'ACCEPTED'; replayUnsafe: true; result: z.infer<typeof tenderResultSchema> }
  | { status: 'NOT_FOUND' | 'UNKNOWN'; replayUnsafe: true };

/** Reads evidence of this exact attempt; absence never authorizes another tender. */
export async function readPharmacyTenderOutcome(
  db: ScopedDb,
  scope: LedgerScope,
  input: Omit<Parameters<typeof applyPharmacyTender>[2], 'adapter'>,
  legacy?: { legacyCardDigest: string; slipDigest?: string }
): Promise<PharmacyTenderOutcome> {
  const unknown = { status: 'UNKNOWN', replayUnsafe: true } as const;
  try {
    // Check sale access before even looking up a device/key, including completed sales.
    const sale = await db.pharmacySale.findFirst({
      where: { id: input.saleId, organizationId: scope.organizationId, branchId: scope.branchId },
      select: { id: true, organizationId: true, branchId: true },
    });
    if (
      !sale ||
      sale.id !== input.saleId ||
      sale.organizationId !== scope.organizationId ||
      sale.branchId !== scope.branchId
    )
      return unknown;

    const prior = await db.pharmacyMoneyIdempotencyKey.findUnique({
      where: {
        organizationId_deviceId_key: {
          organizationId: scope.organizationId,
          deviceId: input.deviceId,
          key: input.idempotencyKey,
        },
      },
      select: {
        organizationId: true,
        deviceId: true,
        key: true,
        commandType: true,
        payloadHash: true,
        resultPayload: true,
      },
    });
    // Rolled-back and in-flight attempts can both be invisible here.
    if (!prior) return { status: 'NOT_FOUND', replayUnsafe: true };
    if (
      prior.organizationId !== scope.organizationId ||
      prior.deviceId !== input.deviceId ||
      prior.key !== input.idempotencyKey ||
      prior.commandType !== 'tender' ||
      prior.payloadHash !== (legacy?.legacyCardDigest ?? hash(input))
    )
      return unknown;

    const parsed = tenderResultSchema.safeParse(prior.resultPayload);
    if (!parsed.success) return unknown;
    const result = parsed.data;
    const tender = await db.pharmacyTender.findFirst({
      where: {
        id: result.tenderId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId: input.saleId,
      },
      select: {
        id: true,
        organizationId: true,
        branchId: true,
        saleId: true,
        deviceId: true,
        type: true,
        amountMinor: true,
        businessDate: true,
        cashReceivedMinor: true,
        changeGivenMinor: true,
        provider: true,
        providerRef: true,
        payerName: true,
        referenceSkipped: true,
        approvalCode: true,
        confirmedById: true,
      },
    });
    const cashReceivedMinor =
      input.type === 'CASH' ? (input.cashReceivedMinor ?? input.amountMinor) : null;
    if (
      !tender ||
      tender.id !== result.tenderId ||
      tender.organizationId !== scope.organizationId ||
      tender.branchId !== scope.branchId ||
      tender.saleId !== input.saleId ||
      tender.deviceId !== input.deviceId ||
      tender.type !== input.type ||
      tender.amountMinor !== input.amountMinor ||
      // businessDate is @db.Date; the hash above still binds the original timestamp.
      tender.businessDate.toISOString().slice(0, 10) !==
        input.businessDate.toISOString().slice(0, 10) ||
      tender.cashReceivedMinor !== cashReceivedMinor ||
      tender.changeGivenMinor !==
        (cashReceivedMinor === null ? null : cashReceivedMinor - input.amountMinor)
    )
      return unknown;

    if (legacy) {
      // Match both the original command and the terminal evidence on its posted tender.
      // The latter digest excludes an optional buyer name, which is not stored on a tender.
      if (
        input.type !== 'CARD' ||
        tender.provider !== MANUAL_CARD_PROVIDER ||
        !tender.confirmedById ||
        tender.confirmedById !== scope.actorId ||
        !legacyCardSlip(tender.providerRef, tender.approvalCode) ||
        hash({ ...input, providerRef: tender.providerRef, approvalCode: tender.approvalCode }) !==
          (legacy.slipDigest ?? legacy.legacyCardDigest)
      )
        return unknown;
      return { status: 'ACCEPTED', replayUnsafe: true, result };
    }

    if (
      isManualTender(input.type) &&
      (tender.provider !== 'MANUAL_MERCHANT' ||
        tender.providerRef !== (input.providerRef ?? null) ||
        tender.payerName !== input.payerName?.trim() ||
        tender.referenceSkipped !== (input.referenceSkipped ?? false))
    )
      return unknown;
    if (
      input.type === 'CARD' &&
      (tender.provider === MANUAL_CARD_PROVIDER || input.approvalCode !== undefined) &&
      (tender.provider !== MANUAL_CARD_PROVIDER ||
        (tender.providerRef ?? null) !== (input.providerRef?.trim() ?? null) ||
        (tender.approvalCode ?? null) !== (input.approvalCode?.trim() ?? null))
    )
      return unknown;

    if (
      input.type === 'BANK_TRANSFER' &&
      (tender.providerRef ?? null) !== (input.providerRef?.trim() ?? null)
    )
      return unknown;

    return { status: 'ACCEPTED', replayUnsafe: true, result };
  } catch {
    // This path only reads. A failed read is uncertainty, never proof of rejection.
    return unknown;
  }
}

/** DEV-712: the idempotency record a supervisor's discard leaves on the attempt's key. */
export const DISCARDED_TENDER_COMMAND = 'tender-discard';

export type PharmacyTenderDiscardRecord = {
  reason: string;
  approvedByUserId: string;
  approvalPolicy: string;
  selfApproved: boolean;
};

export type PharmacyTenderDiscard =
  { status: 'DISCARDED' } | { status: 'ACCEPTED'; result: z.infer<typeof tenderResultSchema> };

/**
 * DEV-712: a supervisor discards a counter payment attempt whose outcome is unknown.
 *
 * The attempt's key is claimed with a `tender-discard` record (who approved it and why), in
 * the same `(organization, device, key)` slot the tender itself binds. An attempt still in
 * flight therefore either commits first, and is returned here as ACCEPTED so the counter
 * records it instead of forgetting it, or finds the discard record and is refused with
 * IDEMPOTENCY_CONFLICT. No money moves here, and a discarded attempt can never land later.
 */
export async function discardPharmacyTenderAttempt(
  db: ScopedDb,
  scope: LedgerScope,
  input: Omit<Parameters<typeof applyPharmacyTender>[2], 'adapter'>,
  record: PharmacyTenderDiscardRecord
): Promise<PharmacyTenderDiscard | null> {
  const sale = await db.pharmacySale.findFirst({
    where: { id: input.saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    select: { id: true },
  });
  if (!sale || sale.id !== input.saleId) return null;
  const payloadHash = hash(input);
  const evidence = {
    saleId: input.saleId,
    type: input.type,
    amountMinor: input.amountMinor,
    discardedByActorId: scope.actorId,
    approvedByUserId: record.approvedByUserId,
    approvalPolicy: record.approvalPolicy,
    selfApproved: record.selfApproved,
    reason: record.reason,
  };
  // Waits on the row lock of a tender holding this key, so its commit or rollback decides.
  await db.$executeRaw(Prisma.sql`
    INSERT INTO pharmacy_money_idempotency_keys
      (id, "organizationId", "deviceId", key, "commandType", "payloadHash", "resultPayload", "createdAt")
    VALUES (${randomUUID()}, ${scope.organizationId}, ${input.deviceId}, ${input.idempotencyKey}, ${DISCARDED_TENDER_COMMAND}, ${payloadHash}, ${JSON.stringify(evidence)}::jsonb, now())
    ON CONFLICT ("organizationId", "deviceId", key) DO NOTHING`);
  const prior = await db.pharmacyMoneyIdempotencyKey.findUnique({
    where: {
      organizationId_deviceId_key: {
        organizationId: scope.organizationId,
        deviceId: input.deviceId,
        key: input.idempotencyKey,
      },
    },
    select: { commandType: true, payloadHash: true },
  });
  if (!prior) throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  // A tender bound to this exact attempt committed: it is a payment, never discarded.
  if (prior.commandType === 'tender' && prior.payloadHash === payloadHash) {
    const outcome = await readPharmacyTenderOutcome(db, scope, input);
    if (outcome.status === 'ACCEPTED') return { status: 'ACCEPTED', result: outcome.result };
    throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  }
  // A discard record, or a key bound to another payload: this attempt can never be accepted.
  return { status: 'DISCARDED' };
}

async function bindIdempotency(
  db: ScopedDb,
  organizationId: string,
  deviceId: string,
  key: string,
  commandType: string,
  payloadHash: string
) {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO pharmacy_money_idempotency_keys
      (id, "organizationId", "deviceId", key, "commandType", "payloadHash", "createdAt")
    VALUES (${randomUUID()}, ${organizationId}, ${deviceId}, ${key}, ${commandType}, ${payloadHash}, now())
    ON CONFLICT ("organizationId", "deviceId", key) DO NOTHING`);
  const prior = await db.pharmacyMoneyIdempotencyKey.findUnique({
    where: { organizationId_deviceId_key: { organizationId, deviceId, key } },
  });
  // DEV-712: a supervisor discarded this attempt; it rolls back and is never recorded.
  if (prior?.commandType === DISCARDED_TENDER_COMMAND)
    throw new PharmacySettlementError('TENDER_ATTEMPT_DISCARDED');
  if (!prior || prior.commandType !== commandType || prior.payloadHash !== payloadHash)
    throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  return prior;
}

/** Shared transaction lock: closing cannot race a new tender or drawer write. */
export async function lockPharmacyDay(db: ScopedDb, scope: LedgerScope, date: Date) {
  await db.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`${scope.organizationId}:${scope.branchId}:${date.toISOString().slice(0, 10)}`}))`
  );
}

/**
 * DEV-631: a day is closed for trading while its latest close stands. An owner's
 * reopen of that close opens the day again until the next close supersedes it.
 * Reads without the day lock: callers that write take it first.
 */
export async function pharmacyDayClosedForTrading(db: ScopedDb, scope: LedgerScope, date: Date) {
  const close = await db.pharmacyDailyClose.findFirst({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, businessDate: date },
    orderBy: { sequence: 'desc' },
    select: { id: true, reopen: { select: { id: true } } },
  });
  return Boolean(close && !close.reopen);
}

export async function requirePharmacyDayOpen(db: ScopedDb, scope: LedgerScope, date: Date) {
  await lockPharmacyDay(db, scope, date);
  if (await pharmacyDayClosedForTrading(db, scope, date))
    throw new PharmacySettlementError('DAY_CLOSED');
}

/**
 * DEV-631: a counter bill is not opened, and no line reserves stock, while today's
 * business day (DEV-958A: on the branch clock) is closed for trading. Hold the same day
 * lock as close/reopen and money writes through the caller's transaction so a
 * close cannot race bill creation or stock reservation.
 */
export async function requirePharmacyTodayOpenForTrading(
  db: ScopedDb,
  scope: LedgerScope,
  now: Date = new Date()
) {
  const today = pharmacyBusinessDate(await readPharmacyDayClock(db, scope), now);
  await requirePharmacyDayOpen(db, scope, today);
}

/** Today's business day on the branch's clock: the day a refund booked now lands on. */
export async function currentPharmacyBusinessDate(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  now: Date = new Date()
) {
  return pharmacyBusinessDate(await readPharmacyDayClock(db, scope), now);
}

/**
 * DEV-630: an online money write (drawer open, tender, refund) books on the branch's
 * current business day (DEV-958A: on the branch clock, `business-day.ts`), the day the
 * counter stamps and the close opens on. A client-sent future or earlier date is refused, so cash cannot be
 * moved out of the day being counted. Offline replay keeps its audited original date
 * and does not call this.
 */
export async function requireCurrentPharmacyBusinessDate(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  date: Date,
  now: Date = new Date()
) {
  if (!isPharmacyCurrentBusinessDate(date, await readPharmacyDayClock(db, scope), now))
    throw new PharmacySettlementError('BUSINESS_DATE_NOT_CURRENT');
}

/**
 * A day close (preview, count, Z report) is for today or an earlier business day on the branch
 * clock. A later date is a day that has not started, so nothing is read or written for it.
 */
export async function requirePharmacyDayStarted(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  date: Date,
  now: Date = new Date()
) {
  // Close reports and day locks use YYYY-MM-DD. Signed extended ISO years break date ordering.
  const year = date.getUTCFullYear();
  if (!Number.isInteger(year) || year < 1 || year > 9999)
    throw new PharmacySettlementError('INVALID_BUSINESS_DATE');
  const today = pharmacyBusinessDay(await readPharmacyDayClock(db, scope), now);
  if (date.toISOString().slice(0, 10) > today)
    throw new PharmacySettlementError('BUSINESS_DAY_NOT_STARTED');
}

/**
 * DEV-769: a counter bill starts only on a drawer opened for today's business day. Cash
 * goes only into today's drawer ({@link resolveOperatingPharmacyDrawer}), so a bill started
 * on a drawer left open from an earlier day could never be paid in cash.
 */
export async function requireTodaysPharmacyDrawer(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  drawer: { businessDate: Date },
  now: Date = new Date()
) {
  const clock = await readPharmacyDayClock(db, scope);
  if (!isPharmacyCurrentBusinessDate(drawer.businessDate, clock, now))
    throw new PharmacySettlementError('DRAWER_FROM_EARLIER_DAY');
}

/**
 * DEV-821: who is putting cash into, or taking it out of, a drawer. A counter user
 * may use only a drawer they run; a manager or owner may use any open drawer of the
 * branch. An enrolled offline counter replays under its own authenticated device.
 */
export type PharmacyDrawerOperator =
  { kind: 'COUNTER'; actorIsManager: boolean } | { kind: 'REGISTERED_DEVICE_REPLAY' };

/** Options for an online counter call; replay and delivery paths omit them. */
export type PharmacySettlementOptions = {
  /** Internal settlement of money already counted in offline suspense. */
  fundedFromOfflineSuspense?: true;
  fundedFromClosedCount?: true;
  offlineSoldDay?: string;
  requireCurrentBusinessDate?: boolean;
  /** Authorized refund procedure can recognize the obligation without paying cash. */
  recordProviderRefundOwed?: boolean;
  /** Omitted: the caller is treated as a counter user who is not a manager. */
  drawerOperator?: PharmacyDrawerOperator;
  /**
   * DEV-863: the customer's own prepaid spend PIN. One-time evidence: never part of the
   * idempotent payload. A prepaid WALLET payment without the right PIN is refused.
   */
  prepaidPin?: string;
  /**
   * DEV-863: the bill's prepaid tier prices were frozen earlier (a COD rider's first
   * collection), so this payment must settle that same total and never reprice it.
   */
  prepaidPricingFrozen?: boolean;
  /** An independently received remittance validated by the rider cash ledger. */
  deliveryOrderId?: string;
};

/** The cashier who runs a drawer. Drawers opened before DEV-821 are run by their opener. */
export function drawerOperatingCashierId(drawer: {
  operatingCashierId?: string | null;
  openedByActorId: string;
}) {
  return drawer.operatingCashierId ?? drawer.openedByActorId;
}

/**
 * DEV-821: refuses cash into or out of a drawer the actor does not run. Fails closed:
 * without an operator, only the drawer's own cashier passes.
 */
export function assertDrawerOperator(
  drawer: { operatingCashierId?: string | null; openedByActorId: string },
  scope: { actorId: string },
  operator?: PharmacyDrawerOperator
) {
  if (operator?.kind === 'REGISTERED_DEVICE_REPLAY') return;
  if (operator?.kind === 'COUNTER' && operator.actorIsManager) return;
  if (drawerOperatingCashierId(drawer) !== scope.actorId)
    throw new PharmacySettlementError('DRAWER_NOT_YOURS');
}

/**
 * DEV-821: the one server-side drawer resolver for cash. The client-sent device id
 * reaches only that device's OPEN drawer for the business date on the caller's own
 * branch, and only when the caller runs it or is a manager/owner.
 */
export async function resolveOperatingPharmacyDrawer(
  db: ScopedDb,
  scope: LedgerScope,
  input: { deviceId: string; businessDate: Date },
  operator?: PharmacyDrawerOperator
) {
  const drawer = await db.pharmacyDrawerSession.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      deviceId: input.deviceId,
      businessDate: input.businessDate,
      status: 'OPEN',
    },
  });
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  assertDrawerOperator(drawer, scope, operator);
  return drawer;
}

async function lockDrawerDay(db: ScopedDb, scope: LedgerScope, drawerSessionId: string) {
  const drawer = await db.pharmacyDrawerSession.findFirst({
    where: { id: drawerSessionId, organizationId: scope.organizationId, branchId: scope.branchId },
    select: { businessDate: true },
  });
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  await requirePharmacyDayOpen(db, scope, drawer.businessDate);
}

/**
 * DEV-958B: records which leased receipt number this replay used, for which sale, in the same
 * transaction that moved the lease cursor. The database accepts the row only for the number that
 * transaction consumed, and lets a tender carry the signed sale time only when its sale has one; so
 * a sale time cannot be written by hand to move a payment out of the open cash shift.
 */
export async function recordLeasedReceiptConsumption(
  db: ScopedDb,
  scope: { organizationId: string; branchId: string },
  input: { leaseId: string; deviceId: string; receiptNumber: number; saleId: string; soldAt: Date }
) {
  await db.$executeRaw(Prisma.sql`
    INSERT INTO pharmacy_receipt_number_consumptions
      (id, "organizationId", "branchId", "deviceId", "leaseId", "receiptNumber", "saleId", "soldAt")
    VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.branchId}, ${input.deviceId},
      ${input.leaseId}, ${input.receiptNumber}, ${input.saleId}, ${input.soldAt})`);
}

export async function applyPharmacyTender(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    saleId: string;
    deviceId: string;
    businessDate: Date;
    type: PharmacyTenderType;
    amountMinor: number;
    cashReceivedMinor?: number;
    providerRef?: string;
    payerName?: string;
    referenceSkipped?: boolean;
    /** Manual card: the approval code on the standalone terminal slip. */
    approvalCode?: string;
    /** #708: the buyer the Sindh cash memo names, recorded only on the completing tender. */
    buyerName?: string;
    idempotencyKey: string;
    adapter?: PharmacyPaymentAdapter;
    leasedReceipt?: PharmacyLeasedReceipt;
  },
  authentication?: PharmacyCommandAuthentication,
  options: PharmacySettlementOptions = {}
) {
  assertPositiveMinor(input.amountMinor);
  if (input.leasedReceipt) {
    await authenticatePharmacyCommand(
      db,
      scope,
      input.deviceId,
      input.leasedReceipt,
      authentication
    );
    validateLeasedReceiptReplay(scope, input.deviceId, input.leasedReceipt);
  }
  const payloadHash = hash(input);
  const idem = await bindIdempotency(
    db,
    scope.organizationId,
    input.deviceId,
    input.idempotencyKey,
    'tender',
    payloadHash
  );
  if (idem.resultPayload) return { ...(idem.resultPayload as object), replayed: true };
  // Every settlement path (counter, Khata, offline replay, delivery, sandbox) shares this gate.
  await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
    name: 'pharmacy.sale.tender',
  });
  // After the replay above, so a recorded attempt retried past midnight still answers.
  if (options.requireCurrentBusinessDate)
    await requireCurrentPharmacyBusinessDate(db, scope, input.businessDate);
  await requirePharmacyDayOpen(db, scope, input.businessDate);

  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_sales WHERE id = ${input.saleId} AND "organizationId" = ${scope.organizationId} AND "branchId" = ${scope.branchId} FOR UPDATE`
  );
  let sale = await db.pharmacySale.findFirst({
    where: { id: input.saleId, organizationId: scope.organizationId, branchId: scope.branchId },
    include: {
      ...completionSaleInclude,
      customerOrder: {
        select: {
          id: true,
          customerId: true,
          fulfillment: true,
          shopOrder: { select: { totalMinor: true } },
        },
      },
    },
  });
  if (!sale || sale.status !== 'OPEN') throw new PharmacySettlementError('SALE_NOT_OPEN');
  // DEV-86: a regulated line added inside pharmacist-presence hours cannot be paid for,
  // and the sale completed, after those hours close.
  if (
    sale.lines.some(({ medicine }) => medicine?.rx || medicine?.restricted || medicine?.controlled)
  )
    await assertStoredPharmacyMayOperate(db, scope.organizationId, scope.branchId, {
      name: 'pharmacy.sale.tender_regulated',
      requiresQualifiedPerson: true,
      requiresPharmacistPresence: true,
    });
  // #518: a line added earlier cannot be paid for by someone who may not sell it.
  await assertRxSaleAllowed(
    db,
    scope,
    sale.lines.map((line) => line.medicine)
  );
  // DEV-629: an Rx/restricted line is never paid for without a pharmacist-attached prescription
  // and a pharmacist's signed review of that line.
  await assertRxLinesPrescribed(db, sale.lines, scope);
  // #659: before any lease, provider charge, tender or posting. A batch recalled,
  // quarantined or expired since add-to-cart refuses the payment.
  await assertSaleBatchesSellable(db, scope, sale.id);
  // The customer already agreed to this exact cash total. A delivery can be paid only
  // from the rider's independently verified remittance, never directly at Counter.
  const linked = sale.customerOrder;
  if (
    linked?.shopOrder &&
    (input.type !== 'CASH' ||
      linked.customerId !== sale.customerId ||
      linked.shopOrder.totalMinor !== saleTotalMinor(sale.lines) ||
      (linked.fulfillment === 'COLLECT' && input.amountMinor !== linked.shopOrder.totalMinor) ||
      (linked.fulfillment === 'DELIVER' && options.deliveryOrderId !== linked.id))
  )
    throw new PharmacySettlementError('SHOP_CASH_REQUIRED');
  if (!linked?.shopOrder && !options.prepaidPricingFrozen)
    sale = await pricePrepaidSale(db, sale, true);
  const totalMinor = saleTotalMinor(sale.lines);
  const tenderedMinor = sale.tenders.reduce((sum, tender) => sum + tender.amountMinor, 0);
  if (input.amountMinor > totalMinor - tenderedMinor)
    throw new PharmacySettlementError('OVER_TENDER');

  const settled = tenderedMinor + input.amountMinor === totalMinor;
  if (input.leasedReceipt && !settled)
    throw new PharmacySettlementError('LEASE_REQUIRES_SETTLEMENT');

  // Same owning transaction as the sale/tender/event. UPDATE locks and rechecks
  // the cursor, so a second command cannot consume the same number. Reserved
  // numbers never return to the online sequence, including on rejection.
  let receiptNumber: number | null = null;
  let printedReceiptNumber: number | null = null;
  if (input.leasedReceipt) {
    const { leaseId, receiptNumber: leasedNumber } = input.leasedReceipt;
    const consumed = await db.$queryRaw<Array<{ receipt_number: number }>>(Prisma.sql`
      UPDATE pharmacy_receipt_number_leases AS lease
      SET "nextNumber" = ${leasedNumber} + 1
      WHERE lease.id = ${leaseId}
        AND lease."organizationId" = ${scope.organizationId}
        AND lease."branchId" = ${scope.branchId}
        AND lease."deviceId" = ${input.deviceId}
        AND lease."nextNumber" = ${leasedNumber}
        AND ${leasedNumber} BETWEEN lease."blockStart" AND lease."blockEnd"
        AND lease."issuedAt" <= ${new Date(input.leasedReceipt.originalSaleAt)}
        AND EXISTS (
          SELECT 1 FROM pharmacy_registered_devices AS device
          WHERE device.id = lease."deviceId"
            AND device."organizationId" = lease."organizationId"
            AND device."branchId" = lease."branchId"
            AND device.status = 'ACTIVE' AND device."revokedAt" IS NULL
        )
      RETURNING lease."nextNumber" - 1 AS receipt_number`);
    if (!consumed[0]) throw new PharmacySettlementError('INVALID_RECEIPT_LEASE');
    receiptNumber = consumed[0].receipt_number;
    printedReceiptNumber = receiptNumber;
    await recordLeasedReceiptConsumption(db, scope, {
      leaseId,
      deviceId: input.deviceId,
      receiptNumber,
      saleId: sale.id,
      soldAt: new Date(input.leasedReceipt.originalSaleAt),
    });
  }

  let drawerSessionId: string | undefined;
  let cashReceivedMinor: number | undefined;
  let changeGivenMinor: number | undefined;
  let provider: string | undefined;
  let providerRef: string | undefined;
  let providerPostingAt: Date | undefined;
  let payerName: string | undefined;
  let referenceSkipped: boolean | undefined;
  let approvalCode: string | undefined;
  let confirmedById: string | undefined;
  // DEV-713: a card taken on a standalone terminal is the default card path.
  // The integrated provider path runs only when a provider adapter is supplied.
  const manualCard = input.type === 'CARD' && !input.adapter;
  const bankTransfer = input.type === 'BANK_TRANSFER';
  // Missing evidence is allowed only under the branch policy locked in this transaction.
  const needsPolicy =
    (manualCard && (input.providerRef === undefined || input.approvalCode === undefined)) ||
    (bankTransfer && input.providerRef === undefined);
  let requireDetails = true;
  if (needsPolicy) {
    const [branch] = await db.$queryRaw<
      { requirePaymentDetails: boolean }[]
    >(Prisma.sql`SELECT "requirePaymentDetails" FROM pharmacy_branches
      WHERE id=${scope.branchId} AND "organizationId"=${scope.organizationId} AND active FOR SHARE`);
    requireDetails = branch?.requirePaymentDetails !== false;
  }
  if (manualCard || bankTransfer) {
    if (
      input.payerName !== undefined ||
      input.referenceSkipped !== undefined ||
      input.cashReceivedMinor !== undefined
    )
      throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
  }
  if (!manualCard && input.approvalCode !== undefined) {
    throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
  }
  if (
    !isManualTender(input.type) &&
    !manualCard &&
    !bankTransfer &&
    (input.providerRef !== undefined ||
      input.payerName !== undefined ||
      input.referenceSkipped !== undefined)
  )
    throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
  if (input.type === 'CASH') {
    cashReceivedMinor = input.cashReceivedMinor ?? input.amountMinor;
    if (!Number.isSafeInteger(cashReceivedMinor) || cashReceivedMinor < input.amountMinor)
      throw new PharmacySettlementError('INVALID_AMOUNT');
    changeGivenMinor = cashReceivedMinor - input.amountMinor;
    const drawer = await resolveOperatingPharmacyDrawer(db, scope, input, options.drawerOperator);
    drawerSessionId = drawer.id;
  } else if (isManualTender(input.type)) {
    if (input.cashReceivedMinor !== undefined)
      throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
    // Policy and capture are checked in the money transaction. Saving policy
    // takes UPDATE on the same branch row, so a concurrent skip-policy change
    // cannot slip between this read and the committed tender.
    await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_branches
      WHERE id=${scope.branchId} AND "organizationId"=${scope.organizationId} FOR SHARE`);
    const branch = await readManualPaymentSettings(db, scope);
    try {
      const capture = validateManualTender(branch.settings, {
        type: input.type,
        providerRef: input.providerRef,
        payerName: input.payerName,
        referenceSkipped: input.referenceSkipped,
      });
      provider = 'MANUAL_MERCHANT';
      providerRef = capture.providerRef;
      payerName = capture.payerName;
      referenceSkipped = capture.referenceSkipped;
      // The signed-in cashier attests the money reached the merchant account.
      confirmedById = scope.actorId;
    } catch {
      throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
    }
  } else if (manualCard) {
    const capture = (
      requireDetails ? manualCardCaptureSchema : optionalCardCaptureSchema
    ).safeParse({
      providerRef: input.providerRef,
      approvalCode: input.approvalCode,
    });
    if (!capture.success) throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
    provider = MANUAL_CARD_PROVIDER;
    providerRef = capture.data.providerRef;
    approvalCode = capture.data.approvalCode;
    // The signed-in cashier attests the terminal slip shows an approval.
    confirmedById = scope.actorId;
  } else if (input.type === 'WALLET' && !input.adapter) {
    // DEV-863: an adapter-less wallet tender spends the linked customer's prepaid balance,
    // and only with that customer's own spend PIN.
    if (!sale.customerId) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
    await assertPrepaidPin(db, scope.organizationId, sale.customerId, options.prepaidPin);
    provider = PREPAID_PROVIDER;
  } else if (bankTransfer) {
    const capture = (
      requireDetails ? bankTransferCaptureSchema : optionalTransferCaptureSchema
    ).safeParse({ providerRef: input.providerRef });
    if (!capture.success) throw new PharmacySettlementError('INVALID_MANUAL_CAPTURE');
    providerRef = capture.data.providerRef;
    // The signed-in cashier confirms the transfer reached the bank account.
    confirmedById = scope.actorId;
  } else if (input.type === 'CARD' || input.type === 'WALLET') {
    if (!input.adapter) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
    const adapter = requireReleaseSafeAdapter(input.adapter);
    // Refuse before a provider can move money outside the database transaction.
    // Use the same instant for the persisted posting, including across midnight.
    providerPostingAt = new Date();
    await assertPostingPeriodsOpen(db, scope.organizationId, providerPostingAt, scope.branchId);
    // DEV-958B: never charge a customer for a payment no open shift can take.
    await requireCashShiftForProvider(db, scope, input);
    const result = await adapter.execute({
      capability: 'SALE',
      amountMinor: input.amountMinor,
      operationRef: input.idempotencyKey,
    });
    if (!result.approved) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
    provider = adapter.name;
    providerRef = result.providerRef;
  }

  // DEV-958B: the database puts the tender in the counter's open cash shift (none on a drawer
  // without shifts). An offline sale carries the time it was sold, so it stays in the shift it was
  // sold in while that shift is open, and is a late arrival on it once it has closed.
  const tender = await withCashShiftRefusal(
    db.pharmacyTender.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId: sale.id,
        type: input.type,
        amountMinor: input.amountMinor,
        cashReceivedMinor,
        changeGivenMinor,
        drawerSessionId,
        provider,
        providerRef,
        payerName,
        referenceSkipped,
        approvalCode,
        confirmedById,
        createdAt: providerPostingAt,
        businessDate: input.businessDate,
        actorId: scope.actorId,
        deviceId: input.deviceId,
        ...(input.leasedReceipt ? { soldAt: new Date(input.leasedReceipt.originalSaleAt) } : {}),
      },
    })
  );
  if (provider === PREPAID_PROVIDER)
    await movePrepaid(db, scope, {
      customerId: sale.customerId!,
      kind: 'SPEND',
      amountMinor: input.amountMinor,
      tenderId: tender.id,
      idempotencyKey: `prepaid:spend:${tender.id}`,
    });
  await postTenderEntry(db, scope, { tenderId: tender.id, at: tender.createdAt });
  if (drawerSessionId && !options.fundedFromOfflineSuspense && !options.fundedFromClosedCount)
    await withCashShiftRefusal(
      db.pharmacyDrawerMovement.create({
        data: {
          organizationId: scope.organizationId,
          drawerSessionId,
          kind: 'CASH_SALE',
          amountMinor: input.amountMinor,
          actorId: scope.actorId,
          // DEV-958B: the cash goes in the shift the database gave its tender.
          ...cashShiftOf(tender),
        },
      })
    );

  if (settled) {
    // F2: a leased offline receipt number was consumed above in this transaction; online
    // sales (receiptNumber still null) draw the next number from the device sequence.
    receiptNumber = await completePaidPharmacySale(
      db,
      scope,
      sale,
      { ...input, ...(options.offlineSoldDay ? { offlineSoldDay: options.offlineSoldDay } : {}) },
      receiptNumber,
      providerPostingAt
    );
    if (sale.customerId) await accrueSalePoints(db, scope, sale.id);
  }
  await requestCounterEvidence(db, scope, { kind: 'TENDER', subjectId: tender.id });
  const result = {
    tenderId: tender.id,
    settled,
    receiptNumber,
    // DEV-637: the number printed offline, when the sale had to take a fresh branch number.
    ...(printedReceiptNumber !== null && receiptNumber !== printedReceiptNumber
      ? { offlineReference: printedReceiptNumber }
      : {}),
    remainingMinor: totalMinor - tenderedMinor - input.amountMinor,
  };
  await db.pharmacyMoneyIdempotencyKey.update({
    where: { id: idem.id },
    data: { resultPayload: result },
  });
  return { ...result, replayed: false };
}

/**
 * The decision of a manager who settled a refund under review, recorded on the attempt in the same
 * statement that books it.
 */
export type ProviderRefundResolutionRecord = {
  decidedById: string;
  note: string;
  seenProviderRef: string;
};

type ProviderRefundBooking = {
  attemptId: string;
  providerRef: string;
  /**
   * Where the refund lands when the day it was reserved on cannot take it any more: today's open
   * business day and the counter the manager is at, at this instant. Without it the refund books
   * on the attempt's own day, counter and posting instant.
   */
  landing?: { businessDate: Date; deviceId: string; postingAt: Date };
  resolution?: ProviderRefundResolutionRecord;
};

/** The hash of a refund command, stored on its attempt so a retry with a changed command is refused. */
export function providerRefundPayloadHash(input: {
  originalTenderId: string;
  deviceId: string;
  businessDate: Date;
  amountMinor: number;
  reason: string;
  idempotencyKey: string;
}) {
  return hash({
    originalTenderId: input.originalTenderId,
    deviceId: input.deviceId,
    businessDate: input.businessDate,
    amountMinor: input.amountMinor,
    reason: input.reason,
    idempotencyKey: input.idempotencyKey,
  });
}

/** Provider refunds sent (or about to be) that no booked refund covers yet. */
async function unbookedProviderRefundMinor(
  db: ScopedDb,
  scope: LedgerScope,
  tenderId: string,
  saleId: string,
  excluding: ProviderRefundBooking | null
) {
  const open = await db.pharmacyProviderRefundAttempt.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      saleId,
      status: { in: ['PENDING', 'UNKNOWN', 'NEEDS_REVIEW'] },
      ...(excluding ? { id: { not: excluding.attemptId } } : {}),
    },
    select: { amountMinor: true, originalTenderId: true },
  });
  return {
    sale: open.reduce((sum, row) => sum + row.amountMinor, 0),
    tender: open
      .filter((row) => row.originalTenderId === tenderId)
      .reduce((sum, row) => sum + row.amountMinor, 0),
  };
}

async function lockOpenProviderRefundAttempt(db: ScopedDb, scope: LedgerScope, attemptId: string) {
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_provider_refund_attempts WHERE id=${attemptId}
      AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`
  );
  const attempt = await db.pharmacyProviderRefundAttempt.findFirst({
    where: { id: attemptId, organizationId: scope.organizationId, branchId: scope.branchId },
  });
  if (!attempt || attempt.status === 'APPROVED' || attempt.status === 'DECLINED')
    throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
  return attempt;
}

async function markProviderRefundBooked(
  db: ScopedDb,
  scope: LedgerScope,
  booking: ProviderRefundBooking,
  refundId: string
) {
  await db.pharmacyProviderRefundAttempt.updateMany({
    where: {
      id: booking.attemptId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    data: {
      status: 'APPROVED',
      providerRef: booking.providerRef,
      refundId,
      resolvedAt: new Date(),
      reviewReason: null,
      ...(booking.resolution
        ? {
            resolution: 'BOOKED',
            resolvedById: booking.resolution.decidedById,
            resolutionNote: booking.resolution.note,
            resolutionProviderRef: booking.resolution.seenProviderRef,
          }
        : {}),
    },
  });
}

export function assertRefundWithinTender(
  tenderedMinor: number,
  refundedMinor: number,
  requestedMinor: number
) {
  assertPositiveMinor(requestedMinor);
  if (refundedMinor + requestedMinor > tenderedMinor)
    throw new PharmacySettlementError('REFUND_EXCEEDS_TENDER');
}

export async function refundPharmacyTender(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    originalTenderId: string;
    deviceId: string;
    businessDate: Date;
    amountMinor: number;
    reason: string;
    idempotencyKey: string;
    adapter?: PharmacyPaymentAdapter;
    manualCashFallback?: boolean;
    /** Settled sales are always capped; true also caps refunds on a sale that is not settled. */
    requireReturnedValue?: boolean;
    /**
     * DEV-1073: a certified provider refund runs in two committed steps (provider-refund.ts):
     * RESERVE records the attempt before the provider is called, BOOK books the refund after the
     * provider approved. Never both in one transaction.
     */
    providerPhase?: { kind: 'RESERVE' } | ({ kind: 'BOOK' } & ProviderRefundBooking);
  },
  options: PharmacySettlementOptions = {}
) {
  if (!input.reason.trim()) throw new PharmacySettlementError('INVALID_AMOUNT');
  // The phase is not part of the command: reserve, book and a retry are one idempotent refund.
  // Without a phase the hash is unchanged. With one, the adapter and the cap flag are left out
  // too, because recovery books an approval with neither at hand and must match the reserve's hash.
  const { providerPhase, adapter: _adapter, requireReturnedValue: _cap, ...phased } = input;
  void _adapter;
  void _cap;
  const payloadHash = hash(providerPhase ? phased : input);
  const idem = await bindIdempotency(
    db,
    scope.organizationId,
    input.deviceId,
    input.idempotencyKey,
    'refund',
    payloadHash
  );
  if (idem.resultPayload) return { ...(idem.resultPayload as object), replayed: true };
  // DEV-1073: money has already left once the provider approved, so booking it is never refused
  // for a day that closed or a date that passed in between; the attempt checked both at reserve.
  const booking: ProviderRefundBooking | null =
    providerPhase?.kind === 'BOOK' ? providerPhase : null;
  // The day and counter the refund is booked on. Recovery books where the refund was reserved;
  // a manager's decision books on today's open day and the counter they are at.
  const landsOn = {
    businessDate: booking?.landing?.businessDate ?? input.businessDate,
    deviceId: booking?.landing?.deviceId ?? input.deviceId,
  };
  if (!booking) {
    if (options.requireCurrentBusinessDate)
      await requireCurrentPharmacyBusinessDate(db, scope, input.businessDate);
    await requirePharmacyDayOpen(db, scope, input.businessDate);
  } else {
    // The provider's money has left, but the books are not rewritten: the day must still be open
    // (the day lock is taken here), or the booking waits and then goes to a manager.
    if (booking.landing)
      await requireCurrentPharmacyBusinessDate(db, scope, booking.landing.businessDate);
    await requirePharmacyDayOpen(db, scope, landsOn.businessDate);
  }
  // Same sale-before-customer protocol as redemption; serialize refunds across tenders.
  await db.$queryRaw(Prisma.sql`SELECT s.id FROM pharmacy_sales s
    JOIN pharmacy_tenders t ON t."saleId"=s.id AND t."organizationId"=s."organizationId"
    WHERE t.id=${input.originalTenderId} AND s."organizationId"=${scope.organizationId}
      AND s."branchId"=${scope.branchId} FOR UPDATE OF s`);
  await db.$queryRaw(
    Prisma.sql`SELECT id FROM pharmacy_tenders WHERE id=${input.originalTenderId} AND "organizationId"=${scope.organizationId} FOR UPDATE`
  );
  const tender = await db.pharmacyTender.findFirst({
    where: {
      id: input.originalTenderId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
    },
    include: {
      refunds: true,
      sale: {
        select: {
          customerId: true,
          status: true,
          customerOrder: { select: { id: true, shopOrder: { select: { id: true } } } },
        },
      },
    },
  });
  if (!tender) throw new PharmacySettlementError('REFUND_EXCEEDS_TENDER');
  // Only a failed delivery return reconciles a partial remittance on a still-open shop bill.
  if (
    tender.sale?.status === 'OPEN' &&
    tender.sale.customerOrder?.shopOrder &&
    tender.sale.customerOrder.id !== options.deliveryOrderId
  )
    throw new PharmacySettlementError('SHOP_CASH_REQUIRED');
  // DEV-764: voiding a sale releases its points tenders in full (points back, settlement
  // reversed). Nothing is left on a released tender to refund.
  if (tender.type === 'LOYALTY' && tender.sale.status === 'VOID')
    throw new PharmacySettlementError('REFUND_EXCEEDS_TENDER');
  // DEV-743: an integrated card-terminal charge is refunded through the provider's own process.
  // Only the PIN-authorized refund route records the obligation. It never pays out cash.
  const terminalRefund = !input.adapter && (await anyCardTerminalTender(db, scope, [tender]));
  if (terminalRefund && (!options.recordProviderRefundOwed || input.manualCashFallback))
    throw new PharmacySettlementError('CARD_TERMINAL_REFUND_VIA_PROVIDER');
  const reversed = terminalRefund
    ? await reversedTenderRefundIds(db, scope, tender.refunds)
    : new Set<string>();
  // DEV-1073: a provider refund sent but not yet booked has already used its part of the tender
  // and of the sale's returned value.
  const providerBacked =
    !terminalRefund &&
    tender.provider !== PREPAID_PROVIDER &&
    (tender.type === 'CARD' || tender.type === 'WALLET');
  // A double submit of the same operation reference finds the attempt the first one recorded. That
  // attempt's own amount is not "another refund" to count against the tender, so it answers here,
  // before any cap is checked.
  if (providerBacked && providerPhase?.kind === 'RESERVE') {
    const prior = await db.pharmacyProviderRefundAttempt.findFirst({
      where: { organizationId: scope.organizationId, operationRef: input.idempotencyKey },
      select: { id: true },
    });
    if (prior)
      return {
        providerRefundReserved: true as const,
        attemptId: prior.id,
        operationRef: input.idempotencyKey,
        replayed: true as const,
      };
  }
  const unbooked = providerBacked
    ? await unbookedProviderRefundMinor(db, scope, tender.id, tender.saleId, booking)
    : { sale: 0, tender: 0 };
  assertRefundWithinTender(
    tender.amountMinor,
    tender.refunds
      .filter((row) => !reversed.has(row.id))
      .reduce((sum, row) => sum + row.amountMinor, 0) + unbooked.tender,
    input.amountMinor
  );
  // Returned-value cap (F13 c62a34f3 + bbb71a5d, reconciled with the tip's failed-delivery flow):
  // serialize refunds across all tenders of this sale, then cap every refund on a settled
  // (COMPLETED) sale at the value of goods actually returned, including unidentified return holds,
  // whatever the caller sends. A refund on a sale that is not settled (the tip cancels an OPEN
  // failed-delivery sale and returns its cash) has no returned goods to value; it stays limited by
  // the tender alone unless the caller explicitly asks for the cap with requireReturnedValue.
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_sales WHERE id=${tender.saleId}
    AND "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} FOR UPDATE`);
  const sale = await db.pharmacySale.findFirst({
    where: {
      id: tender.saleId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'COMPLETED',
    },
    include: {
      lines: { include: { returnLines: true, unidentifiedReturnHolds: true } },
      refunds: { include: { originalTender: { select: { type: true } } } },
    },
  });
  const unsettledExempt =
    !sale &&
    !input.requireReturnedValue &&
    (await db.pharmacySale.count({
      where: {
        id: tender.saleId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: { not: 'COMPLETED' },
      },
    })) > 0;
  if (!unsettledExempt) {
    const returnValue =
      sale?.lines.reduce(
        (sum, line) =>
          sum +
          returnedLineValue(
            line,
            line.returnLines.reduce((n, row) => n + row.canonicalUnits, 0) +
              line.unidentifiedReturnHolds.reduce((n, row) => n + row.canonicalUnits, 0)
          ),
        0
      ) ?? 0;
    const cancelled = await reversedTenderRefundIds(
      db,
      scope,
      sale?.refunds.filter((row) => row.originalTender?.type === 'CARD') ?? []
    );
    if (
      !sale ||
      sale.refunds
        .filter((row) => !cancelled.has(row.id))
        .reduce((sum, row) => sum + row.amountMinor, 0) +
        unbooked.sale +
        input.amountMinor >
        returnValue
    )
      throw new PharmacySettlementError('REFUND_EXCEEDS_TENDER');
  }
  // DEV-863: a prepaid tender is always restored to the customer's prepaid balance. Cash is
  // never paid out for it, so a manual cash fallback is refused rather than ignored.
  if (tender.provider === PREPAID_PROVIDER && input.manualCashFallback === true)
    throw new PharmacySettlementError('PREPAID_REFUND_RESTORES_BALANCE');
  const manualReversalRequired =
    !terminalRefund &&
    tender.provider !== PREPAID_PROVIDER &&
    (tender.type === 'CARD' || tender.type === 'WALLET') &&
    !input.adapter &&
    input.manualCashFallback === true;
  const refundReason = manualReversalRequired
    ? `[CASH; MANUAL REVERSAL REQUIRED] ${input.reason.trim()}`
    : input.reason.trim();
  let providerRef: string | undefined;
  let providerPostingAt: Date | undefined;
  let drawerSessionId: string | undefined;
  let reserved: { attemptId: string; operationRef: string } | undefined;
  if (tender.provider === PREPAID_PROVIDER) {
    if (!tender.sale.customerId) throw new PharmacySettlementError('INVALID_AMOUNT');
  } else if (
    !terminalRefund &&
    (tender.type === 'CARD' || tender.type === 'WALLET') &&
    !manualReversalRequired
  ) {
    // Booking an approval the provider already gave needs no adapter: the money has moved.
    if (!tender.providerRef || (!input.adapter && !booking))
      throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
    const adapter = input.adapter ? requireReleaseSafeAdapter(input.adapter) : null;
    if (booking) {
      // The provider approved after the reserve committed; book that approval, nothing else.
      const attempt = await lockOpenProviderRefundAttempt(db, scope, booking.attemptId);
      if (attempt.amountMinor !== input.amountMinor || attempt.originalTenderId !== tender.id)
        throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
      providerPostingAt = booking.landing?.postingAt ?? attempt.postingAt;
      await assertPostingPeriodsOpen(db, scope.organizationId, providerPostingAt, scope.branchId);
      // DEV-958B: the refund lands in an open shift of the counter, or it waits.
      await requireCashShiftForProvider(db, scope, landsOn);
      providerRef = booking.providerRef;
    } else if (adapter?.localSandbox) {
      // The local simulator moves no money and runs in this transaction by design (DEV-980).
      providerPostingAt = new Date();
      await assertPostingPeriodsOpen(db, scope.organizationId, providerPostingAt, scope.branchId);
      await requireCashShiftForProvider(db, scope, input);
      const result = await adapter.execute({
        capability: 'REFUND',
        amountMinor: input.amountMinor,
        operationRef: input.idempotencyKey,
        priorRef: tender.providerRef,
      });
      if (!result.approved) throw new PharmacySettlementError('UNCERTIFIED_PROVIDER');
      providerRef = result.providerRef;
    } else if (adapter && providerPhase?.kind === 'RESERVE') {
      // Refuse before a provider can move money. The instant checked here is the one the booked
      // refund keeps, including across midnight.
      providerPostingAt = new Date();
      await assertPostingPeriodsOpen(db, scope.organizationId, providerPostingAt, scope.branchId);
      // DEV-958B: never pay a provider refund out that no open shift can record.
      await requireCashShiftForProvider(db, scope, input);
      const attempt = await db.pharmacyProviderRefundAttempt.create({
        data: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          saleId: tender.saleId,
          originalTenderId: tender.id,
          operationRef: input.idempotencyKey,
          deviceId: input.deviceId,
          businessDate: input.businessDate,
          amountMinor: input.amountMinor,
          reason: input.reason.trim(),
          provider: adapter.name,
          priorProviderRef: tender.providerRef,
          actorId: scope.actorId,
          postingAt: providerPostingAt,
          payloadHash: providerRefundPayloadHash(input),
        },
      });
      reserved = { attemptId: attempt.id, operationRef: attempt.operationRef };
    } else {
      // A provider is never called from inside this transaction: if the transaction rolled back
      // after the provider approved, money would have left with nothing booked.
      throw new PharmacySettlementError('PROVIDER_REFUND_NEEDS_ATTEMPT');
    }
  } else if (tender.type === 'CASH' || manualReversalRequired) {
    const drawer = await resolveOperatingPharmacyDrawer(db, scope, input, options.drawerOperator);
    drawerSessionId = drawer.id;
  }
  if (reserved) return { providerRefundReserved: true as const, ...reserved, replayed: false };
  // DEV-958B: the database puts the refund in the counter's open cash shift.
  const refund = await withCashShiftRefusal(
    db.pharmacyRefund.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        saleId: tender.saleId,
        originalTenderId: tender.id,
        createdAt: providerPostingAt,
        amountMinor: input.amountMinor,
        providerRef,
        drawerSessionId,
        deviceId: landsOn.deviceId,
        businessDate: landsOn.businessDate,
        reason: refundReason,
        actorId: scope.actorId,
      },
    })
  );
  if (booking) await markProviderRefundBooked(db, scope, booking, refund.id);
  if (tender.provider === PREPAID_PROVIDER)
    await movePrepaid(db, scope, {
      customerId: tender.sale.customerId!,
      kind: 'RESTORE',
      amountMinor: input.amountMinor,
      tenderId: tender.id,
      refundId: refund.id,
      idempotencyKey: `prepaid:restore:${refund.id}`,
    });
  if (terminalRefund) {
    const attempt = await db.pharmacyCardTerminalAttempt.findFirstOrThrow({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        tenderId: tender.id,
        status: 'SETTLED',
      },
    });
    await recordTerminalRefundRoot(db, scope, attempt, { terminalConfirmed: true, refund });
  } else {
    await postTenderRefundEntry(db, scope, { refundId: refund.id, at: refund.createdAt });
  }
  if (tender.type === 'LOYALTY' && tender.sale.customerId) {
    await restoreRefundedLoyaltyPoints(db, scope, {
      refundId: refund.id,
      tenderId: tender.id,
      saleId: tender.saleId,
      customerId: tender.sale.customerId,
    });
  }
  if (tender.type !== 'LOYALTY' && tender.sale.customerId)
    await reverseRefundedEarnedPoints(db, scope, refund.id);
  if (drawerSessionId)
    await withCashShiftRefusal(
      db.pharmacyDrawerMovement.create({
        data: {
          organizationId: scope.organizationId,
          drawerSessionId,
          kind: 'CASH_REFUND',
          amountMinor: input.amountMinor,
          reason: refundReason,
          actorId: scope.actorId,
          ...cashShiftOf(refund),
        },
      })
    );
  await requestCounterEvidence(db, scope, { kind: 'REFUND', subjectId: refund.id });
  const result = {
    refundId: refund.id,
    ...(terminalRefund ? { providerRefundOwed: true } : {}),
    manualReversalRequired,
    originalTenderId: tender.id,
    amountMinor: refund.amountMinor,
  };
  await db.pharmacyMoneyIdempotencyKey.update({
    where: { id: idem.id },
    data: { resultPayload: result },
  });
  return { ...result, replayed: false };
}

export type CloseSource = {
  sales: readonly { id: string; totalMinor: number }[];
  refunds: readonly { id: string; amountMinor: number }[];
  drawers: readonly { id: string; expectedMinor: number; countedMinor: number }[];
  tenders?: readonly { id: string; type: string; amountMinor: number }[];
};

export function computePharmacyClose(source: CloseSource) {
  const ordered = {
    sales: [...source.sales].sort((a, b) => a.id.localeCompare(b.id)),
    refunds: [...source.refunds].sort((a, b) => a.id.localeCompare(b.id)),
    drawers: [...source.drawers].sort((a, b) => a.id.localeCompare(b.id)),
    ...(source.tenders
      ? { tenders: [...source.tenders].sort((a, b) => a.id.localeCompare(b.id)) }
      : {}),
  };
  const grossSalesMinor = ordered.sales.reduce((sum, row) => sum + row.totalMinor, 0);
  const refundTotalMinor = ordered.refunds.reduce((sum, row) => sum + row.amountMinor, 0);
  const cashExpectedMinor = ordered.drawers.reduce((sum, row) => sum + row.expectedMinor, 0);
  const cashCountedMinor = ordered.drawers.reduce((sum, row) => sum + row.countedMinor, 0);
  return {
    grossSalesMinor,
    refundTotalMinor,
    netSalesMinor: grossSalesMinor - refundTotalMinor,
    cashExpectedMinor,
    cashCountedMinor,
    cashVarianceMinor: cashCountedMinor - cashExpectedMinor,
    sourceHash: hash(ordered),
  };
}

export type DrawerMovement = {
  kind:
    | 'REJECTED_OFFLINE_CASH'
    | 'OPENING_FLOAT'
    | 'CASH_SALE'
    | 'CASH_REFUND'
    | 'PAID_IN'
    | 'PAID_OUT';
  amountMinor: number;
};

export function foldExpectedCash(movements: readonly DrawerMovement[]) {
  return movements.reduce((total, movement) => {
    assertPositiveMinor(movement.amountMinor);
    return movement.kind === 'CASH_REFUND' || movement.kind === 'PAID_OUT'
      ? total - movement.amountMinor
      : total + movement.amountMinor;
  }, 0);
}

/**
 * DEV-821: a drawer's operating cashier must pass the counter's own operator gate:
 * the `pharmacy:counter` grant, an active membership of this organization with a
 * deny-wins counter ALLOW, and an active assignment to the drawer's branch. The
 * caller decides who may name someone other than themselves (a manager or owner).
 */
export async function assertBranchCashier(db: ScopedDb, scope: LedgerScope, cashierId: string) {
  const cashier = await db.user.findFirst({
    where: { id: cashierId, organizationId: scope.organizationId },
    select: { id: true, role: true, department: true, status: true },
  });
  if (
    !cashier ||
    (await counterOperatorDenial(db, cashier, scope.organizationId, scope.branchId, {
      source: 'TRPC',
    }))
  )
    throw new PharmacySettlementError('CASHIER_NOT_ASSIGNED');
}

/** Hold the current branch mode until a new drawer or terminal attempt has committed. */
export async function lockPharmacyCashMode(
  db: ScopedDb,
  scope: Pick<LedgerScope, 'organizationId' | 'branchId'>
) {
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_branches
    WHERE id = ${scope.branchId} AND "organizationId" = ${scope.organizationId} FOR SHARE`);
}

export async function openPharmacyDrawer(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    deviceId: string;
    businessDate: Date;
    openingFloatMinor: number;
    /** DEV-821: who runs the till; defaults to the opener. Naming another is a manager's. */
    operatingCashierId?: string;
  },
  options: PharmacySettlementOptions = {}
) {
  if (!Number.isSafeInteger(input.openingFloatMinor) || input.openingFloatMinor < 0)
    throw new PharmacySettlementError('INVALID_AMOUNT');
  if (options.requireCurrentBusinessDate)
    await requireCurrentPharmacyBusinessDate(db, scope, input.businessDate);
  await lockPharmacyCashMode(db, scope);
  await requirePharmacyDayOpen(db, scope, input.businessDate);
  const operatingCashierId = input.operatingCashierId ?? scope.actorId;
  if (operatingCashierId !== scope.actorId)
    await assertBranchCashier(db, scope, operatingCashierId);
  // One OPEN drawer per counter device (the partial unique index
  // `pharmacy_one_open_drawer_per_device`). The pre-check answers the ordinary
  // second click with the typed reason; the P2002 translation below is the
  // backstop for two opens racing past it, so neither surfaces as a 500.
  const alreadyOpen = await db.pharmacyDrawerSession.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      deviceId: input.deviceId,
      status: 'OPEN',
    },
    select: { id: true },
  });
  if (alreadyOpen) throw new PharmacySettlementError('OPEN_DRAWER');
  let drawer;
  try {
    drawer = await db.pharmacyDrawerSession.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        deviceId: input.deviceId,
        businessDate: input.businessDate,
        openingFloatMinor: input.openingFloatMinor,
        openedByActorId: scope.actorId,
        operatingCashierId,
      },
    });
  } catch (error) {
    if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002')
      throw new PharmacySettlementError('OPEN_DRAWER');
    throw error;
  }
  // DEV-958B: on a branch that runs cash shifts the database marks the drawer, and its first
  // shift opens with it, on the drawer's float and cashier; the float movement lands in it.
  if (drawer.cashShifts) await openFirstPharmacyCashShift(db, scope, drawer);
  if (input.openingFloatMinor > 0)
    await db.pharmacyDrawerMovement.create({
      data: {
        organizationId: scope.organizationId,
        drawerSessionId: drawer.id,
        kind: 'OPENING_FLOAT',
        amountMinor: input.openingFloatMinor,
        actorId: scope.actorId,
      },
    });
  return drawer;
}

/** DEV-958B: the shift attribution a tender or refund carries to its own cash movement. */
function cashShiftOf(row: { shiftId?: string | null; lateArrivalShiftId?: string | null }) {
  return {
    ...(row.shiftId ? { shiftId: row.shiftId } : {}),
    ...(row.lateArrivalShiftId ? { lateArrivalShiftId: row.lateArrivalShiftId } : {}),
  };
}

/**
 * DEV-958B: the first cash shift of a drawer that runs shifts, opened in the drawer's own
 * transaction on its float and cashier, and audited there. Later shifts open through
 * `openPharmacyCashShift` (cash-shifts.ts).
 */
async function openFirstPharmacyCashShift(
  db: ScopedDb,
  scope: LedgerScope,
  drawer: {
    id: string;
    deviceId: string;
    businessDate: Date;
    openingFloatMinor: number;
    operatingCashierId: string | null;
    openedByActorId: string;
  }
) {
  const shift = await db.pharmacyCashShift.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      drawerSessionId: drawer.id,
      deviceId: drawer.deviceId,
      businessDate: drawer.businessDate,
      sequence: 1,
      cashierId: drawerOperatingCashierId(drawer),
      openedByActorId: scope.actorId,
      openingFloatMinor: drawer.openingFloatMinor,
    },
  });
  await db.auditLog.create({
    data: {
      organizationId: scope.organizationId,
      actorId: scope.actorId,
      actorType: 'USER',
      source: 'TRPC',
      category: 'PHARMACY',
      operation: 'EXECUTE',
      action: 'pharmacy.cashShift.open',
      targetType: 'PharmacyCashShift',
      targetId: shift.id,
      outcome: 'SUCCESS',
      metadata: {
        branchId: scope.branchId,
        drawerSessionId: drawer.id,
        sequence: 1,
        cashierId: shift.cashierId,
        openingFloatMinor: shift.openingFloatMinor,
        openingDifferenceMinor: 0,
      },
    },
  });
  return shift;
}

/** The OPEN drawer for a counter device, if any: what the counter offers instead of "Open drawer". */
export async function readOpenPharmacyDrawer(db: ScopedDb, scope: LedgerScope, deviceId: string) {
  return db.pharmacyDrawerSession.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      deviceId,
      status: 'OPEN',
    },
    select: {
      id: true,
      businessDate: true,
      openedAt: true,
      openingFloatMinor: true,
      openedByActorId: true,
      operatingCashierId: true,
      cashShifts: true,
    },
    orderBy: { openedAt: 'desc' },
  });
}

/**
 * DEV-725: this device's OPEN drawer, re-checked under its business-day lock (the
 * lock drawer and day close take), so a close cannot commit between this check and
 * the caller's write in the same transaction.
 */
export async function lockOpenPharmacyDrawer(db: ScopedDb, scope: LedgerScope, deviceId: string) {
  const drawer = await readOpenPharmacyDrawer(db, scope, deviceId);
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  await lockPharmacyDay(db, scope, drawer.businessDate);
  const stillOpen = await db.pharmacyDrawerSession.findFirst({
    where: {
      id: drawer.id,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
    select: { id: true },
  });
  if (!stillOpen) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  return drawer;
}

type OfflineCashReceipt = {
  deviceId: string;
  commandId: string;
  receiptNumber: number;
  amountMinor: number;
  soldAt: Date;
};
/** Locate the original till under the same day lock as shift and day close. */
async function originalOfflineTill(db: ScopedDb, scope: LedgerScope, input: OfflineCashReceipt) {
  const clock = await readPharmacyDayClock(db, scope);
  const soldDay = pharmacyBusinessDate(clock, input.soldAt);
  await lockPharmacyDay(db, scope, soldDay);
  const [drawer] = await db.$queryRaw<
    { id: string; cashShifts: boolean; status: string; businessDate: Date }[]
  >`SELECT id,"cashShifts",status,"businessDate" FROM pharmacy_drawer_sessions
    WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND "deviceId"=${input.deviceId}
    AND "openedAt"<=${input.soldAt} AND ("closedAt" IS NULL OR "closedAt">=${input.soldAt}) ORDER BY "openedAt" DESC,id LIMIT 1 FOR UPDATE`;
  const [shift] = drawer?.cashShifts
    ? await db.$queryRaw<
        { id: string; status: string }[]
      >`SELECT id,status FROM pharmacy_cash_shifts
    WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND "drawerSessionId"=${drawer.id}
    AND "openedAt"<=${input.soldAt} AND ("closedAt" IS NULL OR "closedAt">=${input.soldAt}) ORDER BY sequence DESC LIMIT 1 FOR UPDATE`
    : [];
  return { drawer, shift, clock };
}
async function appendLateCash(
  db: ScopedDb,
  scope: LedgerScope,
  input: OfflineCashReceipt,
  shiftId: string | null,
  recordedAt: Date,
  recordedDay: Date
) {
  await db.$queryRaw`SELECT set_config('app.current_branch_id',${scope.branchId},true)`;
  await db.$executeRaw`INSERT INTO pharmacy_late_offline_cash ("commandId","organizationId","branchId","deviceId","shiftId","receiptNumber","amountMinor","soldAt","recordedAt","recordedDay")
      VALUES (${input.commandId},${scope.organizationId},${scope.branchId},${input.deviceId},${shiftId},${input.receiptNumber},${input.amountMinor},${input.soldAt},${recordedAt},${recordedDay})`;
}

/** A reviewed cash sale booked today was already counted and posted as an over at close. */
export async function applyClosedCountToOfflineTender(
  db: ScopedDb,
  scope: LedgerScope,
  input: OfflineCashReceipt,
  tenderId: string
) {
  const { shift, clock } = await originalOfflineTill(db, scope, input);
  const at = new Date();
  await appendLateCash(db, scope, input, shift?.id ?? null, at, pharmacyBusinessDate(clock, at));
  const leg = { branchId: scope.branchId, amountMinor: input.amountMinor, sourceLineId: tenderId };
  await postJournalEntry(db, scope, {
    sourceKind: 'PHARMACY_OFFLINE_CASH_RESOLUTION',
    sourceId: input.commandId,
    branchId: scope.branchId,
    occurredAt: at,
    idempotencyKey: 'closed-day-offline-cash:' + input.commandId,
    description: 'Apply cash counted at close to offline receipt ' + input.receiptNumber,
    lines: [
      { ...leg, accountCode: 'CASH_OVER_SHORT', side: 'DEBIT' },
      { ...leg, accountCode: 'CASH', side: 'CREDIT' },
    ],
  });
}

export async function recordRejectedOfflineCash(
  db: ScopedDb,
  scope: LedgerScope,
  input: OfflineCashReceipt
) {
  assertPositiveMinor(input.amountMinor);
  const { drawer, shift, clock } = await originalOfflineTill(db, scope, input);
  const recordedAt = new Date();
  let sourceLineId = input.commandId;
  let debitAccount: 'CASH' | 'CASH_OVER_SHORT' = 'CASH';
  if (
    drawer?.status === 'OPEN' &&
    (!drawer.cashShifts || shift?.status === 'OPEN') &&
    !(await pharmacyDayClosedForTrading(db, scope, drawer.businessDate))
  ) {
    const movement = await withCashShiftRefusal(
      db.pharmacyDrawerMovement.create({
        data: {
          organizationId: scope.organizationId,
          drawerSessionId: drawer.id,
          kind: 'REJECTED_OFFLINE_CASH',
          amountMinor: input.amountMinor,
          actorId: scope.actorId,
          reason: `Offline receipt ${input.receiptNumber}`,
        },
      })
    );
    sourceLineId = movement.id;
  } else {
    // The physical close already debited cash for the over. Reclassify that variance.
    debitAccount = 'CASH_OVER_SHORT';
    await appendLateCash(
      db,
      scope,
      input,
      shift?.id ?? null,
      recordedAt,
      pharmacyBusinessDate(clock, recordedAt)
    );
  }
  const leg = {
    amountMinor: input.amountMinor,
    branchId: scope.branchId,
    sourceLineId,
  };
  await postJournalEntry(db, scope, {
    sourceKind: 'PHARMACY_REJECTED_OFFLINE_CASH',
    sourceId: input.commandId,
    branchId: scope.branchId,
    occurredAt: recordedAt,
    description: 'Cash from a rejected offline sale',
    idempotencyKey: `rejected-offline-cash:${input.commandId}`,
    lines: [
      { ...leg, accountCode: debitAccount, side: 'DEBIT' },
      { ...leg, accountCode: 'OFFLINE_CASH_SUSPENSE', side: 'CREDIT' },
    ],
  });
}

export async function recordPharmacyCashMovement(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    drawerSessionId: string;
    kind: 'PAID_IN' | 'PAID_OUT';
    amountMinor: number;
    reason: string;
    /** DEV-958B: an online paid-in or paid-out goes only into today's drawer. */
    requireCurrentBusinessDate?: boolean;
    /**
     * X1: the client's key for this movement, unique within the drawer (so the organisation,
     * branch and shift). The same key and payload returns the first movement; the same key with
     * another payload is IDEMPOTENCY_CONFLICT. Omitted only by system callers.
     */
    idempotencyKey?: string;
  },
  /** DEV-821: omitted, only the drawer's own cashier may move its cash. */
  operator?: PharmacyDrawerOperator
) {
  assertPositiveMinor(input.amountMinor);
  if (!input.reason.trim()) throw new PharmacySettlementError('INVALID_AMOUNT');
  await lockDrawerDay(db, scope, input.drawerSessionId);
  // X1: under the day lock a retry sees the first attempt's row; nothing is recorded twice.
  const reason = input.reason.trim();
  if (input.idempotencyKey) {
    const first = await db.pharmacyDrawerMovement.findFirst({
      where: {
        organizationId: scope.organizationId,
        drawerSessionId: input.drawerSessionId,
        idempotencyKey: input.idempotencyKey,
        drawerSession: { branchId: scope.branchId },
      },
    });
    if (first) {
      if (
        first.kind !== input.kind ||
        first.amountMinor !== input.amountMinor ||
        first.reason !== reason
      )
        throw new PharmacySettlementError('IDEMPOTENCY_CONFLICT');
      return first;
    }
  }
  const drawer = await db.pharmacyDrawerSession.findFirst({
    where: {
      id: input.drawerSessionId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
  });
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  assertDrawerOperator(drawer, scope, operator);
  // DEV-958B (from the DEV-958A review): an online paid-in or paid-out goes only into today's
  // drawer. A drawer left open from an earlier business day is closed with that day, so cash is
  // never booked onto a day that has already ended.
  if (input.requireCurrentBusinessDate) await requireTodaysPharmacyDrawer(db, scope, drawer);
  return withCashShiftRefusal(
    db.pharmacyDrawerMovement.create({
      data: {
        organizationId: scope.organizationId,
        drawerSessionId: drawer.id,
        kind: input.kind,
        amountMinor: input.amountMinor,
        reason,
        actorId: scope.actorId,
        idempotencyKey: input.idempotencyKey,
      },
    })
  );
}

/**
 * DEV-821: a manager or owner hands an open till to another cashier of the branch.
 * The handover is recorded append-only, with who did it and why, under the same
 * day lock a close takes.
 */
export async function handoverPharmacyDrawer(
  db: ScopedDb,
  scope: LedgerScope,
  input: { drawerSessionId: string; toCashierId: string; reason: string }
) {
  const reason = input.reason.trim();
  if (!reason) throw new PharmacySettlementError('INVALID_AMOUNT');
  await lockDrawerDay(db, scope, input.drawerSessionId);
  const drawer = await db.pharmacyDrawerSession.findFirst({
    where: {
      id: input.drawerSessionId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
  });
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  // DEV-958B: on a drawer that runs shifts, the till changes hands by closing one cashier's
  // shift with a count and opening the next, so each shift report is one cashier's.
  if (drawer.cashShifts) throw new PharmacySettlementError('SHIFT_HANDOVER_BY_CLOSE');
  const fromCashierId = drawerOperatingCashierId(drawer);
  if (fromCashierId === input.toCashierId) return { drawer, handover: null };
  await assertBranchCashier(db, scope, input.toCashierId);
  const handover = await db.pharmacyDrawerHandover.create({
    data: {
      organizationId: scope.organizationId,
      drawerSessionId: drawer.id,
      fromCashierId,
      toCashierId: input.toCashierId,
      actorId: scope.actorId,
      reason,
    },
  });
  const updated = await db.pharmacyDrawerSession.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: drawer.id } },
    data: { operatingCashierId: input.toCashierId },
  });
  return { drawer: updated, handover };
}

export type DrawerOperatorMovement = {
  id: string;
  kind: string;
  amountMinor: number;
  actorId: string;
  createdAt: Date;
};

/**
 * DEV-821: cash movements made by someone other than the cashier running the till
 * at that moment, for the drawer-close and day-close reports. The handovers give
 * the run of cashiers: before the first handover the till was its first cashier's.
 * The opening float and the closing count are the open and the close themselves,
 * made by whoever opened or closed the till, so they are left out.
 */
export function movementsByOtherThanOperator(
  drawer: { operatingCashierId?: string | null; openedByActorId: string },
  movements: readonly DrawerOperatorMovement[],
  handovers: readonly { fromCashierId: string; toCashierId: string; createdAt: Date }[]
): DrawerOperatorMovement[] {
  const shifts = [...handovers].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
  const firstCashier = shifts[0]?.fromCashierId ?? drawerOperatingCashierId(drawer);
  const cashierAt = (at: Date) =>
    shifts.reduce(
      (cashier, handover) =>
        handover.createdAt.getTime() <= at.getTime() ? handover.toCashierId : cashier,
      firstCashier
    );
  return movements
    .filter((movement) => movement.kind !== 'OPENING_FLOAT' && movement.kind !== 'CLOSING_COUNT')
    .filter((movement) => movement.actorId !== cashierAt(movement.createdAt))
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
}

export async function closePharmacyDrawer(
  db: ScopedDb,
  scope: LedgerScope,
  input: { drawerSessionId: string; countedCashMinor: number; controlledCountHook?: unknown }
) {
  if (!Number.isSafeInteger(input.countedCashMinor) || input.countedCashMinor < 0)
    throw new PharmacySettlementError('INVALID_AMOUNT');
  await lockDrawerDay(db, scope, input.drawerSessionId);
  const drawer = await db.pharmacyDrawerSession.findFirst({
    where: {
      id: input.drawerSessionId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'OPEN',
    },
    include: { movements: true, handovers: true },
  });
  if (!drawer) throw new PharmacySettlementError('DRAWER_NOT_OPEN');
  const expectedCashMinor = foldExpectedCash(drawer.movements as DrawerMovement[]);
  // DEV-821: the drawer-close report names cash moved by anyone but the till's cashier.
  const otherOperatorMovements = movementsByOtherThanOperator(
    drawer,
    drawer.movements,
    drawer.handovers ?? []
  );
  // DEV-958B: a drawer that runs shifts closes only after its last shift, on that shift's count
  // (the database refuses otherwise).
  await withCashShiftRefusal(
    db.pharmacyDrawerMovement.create({
      data: {
        organizationId: scope.organizationId,
        drawerSessionId: drawer.id,
        kind: 'CLOSING_COUNT',
        amountMinor: input.countedCashMinor,
        actorId: scope.actorId,
      },
    })
  );
  const closed = await db.pharmacyDrawerSession.update({
    where: { organizationId_id: { organizationId: scope.organizationId, id: drawer.id } },
    data: {
      status: 'CLOSED',
      countedCashMinor: input.countedCashMinor,
      controlledCountHook: input.controlledCountHook as Prisma.InputJsonValue | undefined,
      closedByActorId: scope.actorId,
      closedAt: new Date(),
    },
  });
  return {
    drawer: closed,
    expectedCashMinor,
    varianceMinor: input.countedCashMinor - expectedCashMinor,
    otherOperatorMovements,
  };
}

export async function cutPharmacyDailyClose(
  db: ScopedDb,
  scope: LedgerScope,
  input: {
    businessDate: Date;
    reopenReason?: string;
    /** The operator's explanation of a counted variance; never stands in for a reopen reason. */
    varianceNote?: string;
    controlledCountHook?: unknown;
  }
) {
  await requirePharmacyDayStarted(db, scope, input.businessDate);
  await db.$queryRaw(
    Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${`${scope.organizationId}:${scope.branchId}:${input.businessDate.toISOString().slice(0, 10)}`}))`
  );
  const openDrawers = await db.pharmacyDrawerSession.count({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      businessDate: input.businessDate,
      status: 'OPEN',
    },
  });
  if (openDrawers > 0) throw new PharmacySettlementError('OPEN_DRAWER');
  // DEV-743: a terminal payment still open on this day may already have charged the customer, so
  // the Z report would miss it. Attempts are committed under this same day lock.
  if ((await countOpenCardTerminalAttempts(db, scope, input.businessDate)) > 0)
    throw new PharmacySettlementError('CARD_TERMINAL_PAYMENT_OPEN');
  // DEV-1073: a refund to the payment company that is not settled may already have left, so the
  // Z report would miss it. Reserved under this same day lock.
  if ((await countOpenProviderRefundAttempts(db, scope, { businessDate: input.businessDate })) > 0)
    throw new PharmacySettlementError('PROVIDER_REFUND_OPEN');
  const prior = await db.pharmacyDailyClose.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      businessDate: input.businessDate,
    },
    orderBy: { sequence: 'desc' },
    include: { reopen: { select: { id: true } } },
  });
  // DEV-631: closing a day the owner reopened for trading is a normal close; the
  // reopen already carries its reason. Re-cutting a standing close still needs one.
  if (prior && !prior.reopen && !input.reopenReason?.trim())
    throw new PharmacySettlementError('REOPEN_REASON_REQUIRED');
  const [sales, refunds, drawers, tenders] = await Promise.all([
    db.pharmacySale.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        businessDate: input.businessDate,
        status: 'COMPLETED',
      },
      include: { lines: true },
    }),
    db.pharmacyRefund.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        businessDate: input.businessDate,
      },
      include: { originalTender: { select: { type: true } } },
    }),
    db.pharmacyDrawerSession.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        businessDate: input.businessDate,
      },
      include: { movements: true },
    }),
    db.pharmacyTender.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        businessDate: input.businessDate,
      },
      select: {
        id: true,
        type: true,
        amountMinor: true,
        confirmedById: true,
        provider: true,
        providerRef: true,
        paymentPhoto: { select: { id: true } },
        approvalCode: true,
      },
    }),
  ]);
  const reversedRefunds = await reversedTenderRefundIds(
    db,
    scope,
    refunds.filter((row) => row.originalTender?.type === 'CARD')
  );
  const effectiveRefunds = refunds.filter((row) => !reversedRefunds.has(row.id));
  const aggregate = computePharmacyClose({
    tenders,
    sales: sales.map((sale) => ({ id: sale.id, totalMinor: saleTotalMinor(sale.lines) })),
    refunds: effectiveRefunds.map((refund) => ({ id: refund.id, amountMinor: refund.amountMinor })),
    drawers: drawers.map((drawer) => ({
      id: drawer.id,
      expectedMinor: foldExpectedCash(
        drawer.movements.filter((row) => row.kind !== 'CLOSING_COUNT') as DrawerMovement[]
      ),
      countedMinor: drawer.countedCashMinor ?? 0,
    })),
  });
  // MIG-05: a switching branch's first close is not final until the parallel run
  // reconciles. One helper, consulted here and nowhere else in the close.
  const isFinal = await firstCloseIsFinal(db, scope.organizationId, scope.branchId);

  // DEV-958B: the database refuses a day close while a shift of the day is open.
  const close = await withCashShiftRefusal(
    db.pharmacyDailyClose.create({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        businessDate: input.businessDate,
        sequence: (prior?.sequence ?? 0) + 1,
        supersedesCloseId: prior?.id,
        // The row is append-only, so its one reason is written here: the reopen reason when given,
        // as before, otherwise the variance note.
        reason: input.reopenReason?.trim() ?? (input.varianceNote?.trim() || undefined),
        ...aggregate,
        tenderTotals: aggregateTenderTotals(
          tenders,
          effectiveRefunds,
          await manualConfirmerNames(db, scope.organizationId, tenders)
        ),
        isFinal,
        controlledCountHook: input.controlledCountHook as Prisma.InputJsonValue | undefined,
        actorId: scope.actorId,
      },
    })
  );
  // The counted cash variance reaches the journal in the close's own transaction (CASH / CASH_OVER_SHORT).
  await postDailyCloseEntry(db, scope, { closeId: close.id, at: close.createdAt });
  await requestCounterEvidence(db, scope, { kind: 'DAILY_CLOSE', subjectId: close.id });
  return close;
}

/** Display names of the people who confirmed manual tenders, for reconciliation. */
export async function manualConfirmerNames(
  db: ScopedDb,
  organizationId: string,
  tenders: readonly { confirmedById?: string | null }[]
) {
  const ids = [...new Set(tenders.flatMap((t) => (t.confirmedById ? [t.confirmedById] : [])))];
  if (!ids.length) return new Map<string, string>();
  const users = await db.user.findMany({
    where: { organizationId, id: { in: ids } },
    select: { id: true, name: true },
  });
  return new Map(users.flatMap((user) => (user.name ? [[user.id, user.name] as const] : [])));
}
