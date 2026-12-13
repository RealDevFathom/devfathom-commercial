import {
  outflowPolicy,
  type OutflowPosting,
  identifyOutflowSupplier,
  isPaymentOutflow,
  outflowKinds,
} from './accounts/outflow-policy';
import { authorizeSupplierPayment } from './accounts/supplier-payment-approval';
import { pharmacyCalendarDayRange } from './business-day';
import type {
  Currency,
  PharmacyAllocationSourceKind,
  PharmacyBookkeepingKind,
  PharmacyChequeStatus,
  PharmacyTenderType,
} from '@/generated/prisma/client';
import {
  postJournalEntry,
  reverseJournalEntry,
  type JournalLineInput,
} from '@/lib/finance/journal';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { Prisma } from '@/generated/prisma/client';
import { lockPharmacyLedgerScope } from './ledger-lock';
import { countOpenProviderRefundAttemptsInPeriod } from './provider-refund-open';
export { lockPharmacyLedgerScope, pharmacyLedgerLockKey } from './ledger-lock';

export type BookkeepingScope = { organizationId: string; branchId: string; actorId: string };

export type BookkeepingAllocationInput = {
  sourceKind: PharmacyAllocationSourceKind;
  sourceId: string;
  sourceReference: string;
  amountMinor: number;
};

export type PostBookkeepingInput = {
  reference: string;
  kind: PharmacyBookkeepingKind;
  amountMinor: number;
  occurredAt: Date;
  idempotencyKey: string;
  currency?: Currency;
  counterpartyName?: string | null;
  memo?: string | null;
  bankReference?: string | null;
  chequeNumber?: string | null;
  chequeDueAt?: Date | null;
  chequeStatus?: PharmacyChequeStatus;
  fundingAccount?: 'CASH' | 'BANK';
  allocations?: BookkeepingAllocationInput[];
};

export class PharmacyBookkeepingError extends Error {
  constructor(
    readonly reason:
      | 'INVALID_AMOUNT'
      | 'INVALID_ALLOCATION'
      | 'PERIOD_CLOSED'
      | 'NOT_FOUND'
      | 'INVALID_STATE'
      | 'MISSING_REASON'
      | 'RECONCILIATION_MISMATCH'
      | 'INVALID_CHEQUE'
      | 'COUNTER_KHATA_RECEIPT'
      | 'NATIVE_AP_SETTLEMENT'
      | 'IDEMPOTENCY_CONFLICT'
      // DEV-1073: a refund to the payment company is not settled inside the period.
      | 'PROVIDER_REFUND_OPEN'
  ) {
    super(reason);
    this.name = 'PharmacyBookkeepingError';
  }
}

function positiveMinor(value: number) {
  if (!Number.isSafeInteger(value) || value <= 0)
    throw new PharmacyBookkeepingError('INVALID_AMOUNT');
}

export async function assertPeriodOpen(db: ScopedDb, scope: BookkeepingScope, at: Date) {
  const closed = await db.pharmacyAccountingPeriod.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'CLOSED',
      startsAt: { lte: at },
      endsAt: { gt: at },
    },
    select: { id: true },
  });
  if (closed) throw new PharmacyBookkeepingError('PERIOD_CLOSED');
}

export function bookkeepingJournalLines(input: PostBookkeepingInput): JournalLineInput[] {
  const funding = input.fundingAccount ?? (input.kind === 'PETTY_CASH' ? 'CASH' : 'BANK');
  const amountMinor = input.amountMinor;
  switch (input.kind) {
    case 'SUPPLIER_PAYMENT':
    case 'VOUCHER':
    case 'CHEQUE':
      return [
        { accountCode: 'ACCOUNTS_PAYABLE', side: 'DEBIT', amountMinor },
        { accountCode: input.kind === 'CHEQUE' ? 'BANK' : funding, side: 'CREDIT', amountMinor },
      ];
    case 'CUSTOMER_RECEIPT':
      return [
        { accountCode: funding, side: 'DEBIT', amountMinor },
        { accountCode: 'ACCOUNTS_RECEIVABLE', side: 'CREDIT', amountMinor },
      ];
    case 'EXPENSE':
    case 'PETTY_CASH':
      return [
        { accountCode: 'OPERATING_EXPENSE', side: 'DEBIT', amountMinor },
        { accountCode: funding, side: 'CREDIT', amountMinor },
      ];
    case 'BANK_DEPOSIT':
      return [
        { accountCode: 'BANK', side: 'DEBIT', amountMinor },
        { accountCode: 'CASH', side: 'CREDIT', amountMinor },
      ];
    case 'SETTLEMENT':
      return [
        { accountCode: 'BANK', side: 'DEBIT', amountMinor },
        { accountCode: 'SALES_CLEARING', side: 'CREDIT', amountMinor },
      ];
  }
}

/**
 * DEV-103: a supplier payment made against a native AP invoice is a canonical
 * SUPPLIER_PAYMENT transaction whose idempotency key carries this prefix. Only
 * the AP settlement commands may create or reverse it, so its native link and
 * the ledger can never disagree.
 */
export const NATIVE_AP_PAYMENT_KEY_PREFIX = 'ap-invoice-payment:';

export function isNativeApSettlementTransaction(transaction: { idempotencyKey: string }) {
  return transaction.idempotencyKey.startsWith(NATIVE_AP_PAYMENT_KEY_PREFIX);
}

/** Internal capability passed only by the native AP settlement commands. */
export type NativeApSettlementCapability = {
  nativeApSettlement?: true;
  approvedPosting?: OutflowPosting;
};

/**
 * DEV-877: an operational caller that already serializes on its own row lock
 * (khata repayment, under the family account) posts with the SHARED ledger lock
 * like every other operational posting. It reaches this call holding drawer and
 * customer locks, so an exclusive wait here could deadlock with a counter tender.
 */
export type OperationalPostingOption = { sharedLedgerLock?: true };

type StoredPosting = {
  reference: string;
  kind: string;
  amountMinor: number;
  currency: string;
  occurredAt: Date;
  counterpartyName: string | null;
  memo: string | null;
  bankReference: string | null;
  chequeNumber: string | null;
  chequeDueAt: Date | null;
  chequeStatus: string;
  allocations: {
    sourceKind: string;
    sourceId: string;
    sourceReference: string;
    amountMinor: number;
  }[];
};

function samePostingPayload(stored: StoredPosting, input: PostBookkeepingInput) {
  const allocationKey = (a: {
    sourceKind: string;
    sourceId: string;
    sourceReference: string;
    amountMinor: number;
  }) => `${a.sourceKind}\u0000${a.sourceId}\u0000${a.sourceReference}\u0000${a.amountMinor}`;
  const left = stored.allocations.map(allocationKey).sort();
  const right = (input.allocations ?? []).map(allocationKey).sort();
  return (
    stored.reference === input.reference &&
    stored.kind === input.kind &&
    stored.amountMinor === input.amountMinor &&
    stored.currency === (input.currency ?? 'PKR') &&
    stored.occurredAt.getTime() === input.occurredAt.getTime() &&
    stored.counterpartyName === (input.counterpartyName ?? null) &&
    stored.memo === (input.memo ?? null) &&
    stored.bankReference === (input.bankReference ?? null) &&
    stored.chequeNumber === (input.chequeNumber ?? null) &&
    (stored.chequeDueAt?.getTime() ?? null) === (input.chequeDueAt?.getTime() ?? null) &&
    stored.chequeStatus === (input.kind === 'CHEQUE' ? (input.chequeStatus ?? 'PDC') : 'NONE') &&
    left.length === right.length &&
    left.every((value, index) => value === right[index])
  );
}

export async function postBookkeepingTransaction(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: PostBookkeepingInput,
  options: NativeApSettlementCapability &
    OperationalPostingOption & { saveOutflowDraft?: true } = {}
) {
  if (isNativeApSettlementTransaction(input) && !options.nativeApSettlement)
    throw new PharmacyBookkeepingError('NATIVE_AP_SETTLEMENT');
  positiveMinor(input.amountMinor);
  await lockPharmacyLedgerScope(db, scope, options.sharedLedgerLock ? 'shared' : 'exclusive');
  await assertPeriodOpen(db, scope, input.occurredAt);
  if (input.kind === 'CHEQUE' && !input.chequeNumber?.trim())
    throw new PharmacyBookkeepingError('INVALID_CHEQUE');
  const allocations = input.allocations ?? [];
  let allocated = 0;
  for (const allocation of allocations) {
    positiveMinor(allocation.amountMinor);
    if (!allocation.sourceId.trim() || !allocation.sourceReference.trim())
      throw new PharmacyBookkeepingError('INVALID_ALLOCATION');
    allocated += allocation.amountMinor;
  }
  if (allocated > input.amountMinor) throw new PharmacyBookkeepingError('INVALID_ALLOCATION');

  const funding = input.fundingAccount ?? (input.kind === 'PETTY_CASH' ? 'CASH' : 'BANK');
  // The key is unique per organisation. Return only a same-branch replay
  // for an identical posting, without exposing a record from another branch.
  const replay = await db.pharmacyBookkeepingTransaction.findFirst({
    where: { organizationId: scope.organizationId, idempotencyKey: input.idempotencyKey },
    include: { allocations: true },
  });
  if (replay) {
    if (
      replay.branchId !== scope.branchId ||
      !samePostingPayload(replay, input) ||
      (options.saveOutflowDraft &&
        (replay.createdByUserId !== scope.actorId || replay.supplierDraftFunding !== funding))
    )
      throw new PharmacyBookkeepingError('IDEMPOTENCY_CONFLICT');

    // A draft stores its funding explicitly. For direct postings, compare the
    // journal legs since their funding account is not stored on the transaction.
    if (replay.journalEntryId && !options.saveOutflowDraft) {
      const storedLines = await db.financeJournalLine.findMany({
        where: { organizationId: scope.organizationId, entryId: replay.journalEntryId },
        select: { accountCode: true, side: true, amountMinor: true },
      });
      const legKey = (l: { accountCode: string; side: string; amountMinor: number }) =>
        `${l.accountCode}\u0000${l.side}\u0000${l.amountMinor}`;
      const stored = storedLines.map(legKey).sort();
      const requested = bookkeepingJournalLines(input).map(legKey).sort();
      if (stored.length !== requested.length || stored.some((v, i) => v !== requested[i]))
        throw new PharmacyBookkeepingError('IDEMPOTENCY_CONFLICT');
    }
    return replay;
  }

  const transaction = await db.pharmacyBookkeepingTransaction.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      reference: input.reference,
      kind: input.kind,
      amountMinor: input.amountMinor,
      currency: input.currency ?? 'PKR',
      occurredAt: input.occurredAt,
      idempotencyKey: input.idempotencyKey,
      counterpartyName: input.counterpartyName,
      outflowSupplierId: options.approvedPosting
        ? options.approvedPosting.supplierId
        : isPaymentOutflow(input.kind)
          ? await identifyOutflowSupplier(db, scope.organizationId, input.counterpartyName)
          : null,
      memo: input.memo,
      bankReference: input.bankReference,
      chequeNumber: input.chequeNumber,
      chequeDueAt: input.chequeDueAt,
      chequeStatus: input.kind === 'CHEQUE' ? (input.chequeStatus ?? 'PDC') : 'NONE',
      ...(options.saveOutflowDraft ? { supplierDraftFunding: funding } : {}),
      createdByUserId: scope.actorId,
      allocations: {
        create: allocations,
      },
    },
    include: { allocations: true },
  });
  if (options.saveOutflowDraft) {
    if (input.kind !== 'EXPENSE' && input.kind !== 'PETTY_CASH') return transaction;
    const policy = await outflowPolicy(db, scope, {
      ...transaction,
      recordedBy: transaction.createdByUserId,
    });
    if (
      !policy.withinAllowance ||
      policy.aboveLimit ||
      transaction.currency !== policy.currency.trim().toUpperCase()
    )
      return transaction;
    return postRecordedTransaction(db, scope, input, transaction.id, policy.postedAt);
  }
  return postRecordedTransaction(
    db,
    scope,
    input,
    transaction.id,
    options.approvedPosting?.postedAt
  );
}

async function postRecordedTransaction(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: PostBookkeepingInput,
  transactionId: string,
  postedAt = new Date()
) {
  const entry = await postJournalEntry(db, scope, {
    sourceKind: 'PHARMACY_BOOKKEEPING_TRANSACTION',
    sourceId: transactionId,
    description: `${input.kind.replaceAll('_', ' ').toLowerCase()} ${input.reference}`,
    occurredAt: input.occurredAt,
    idempotencyKey: `bookkeeping:${input.idempotencyKey}`,
    branchId: scope.branchId,
    currency: input.currency ?? 'PKR',
    lines: bookkeepingJournalLines(input).map((line) => ({ ...line, branchId: scope.branchId })),
  });
  return db.pharmacyBookkeepingTransaction.update({
    where: { id: transactionId },
    data: { status: 'POSTED', postedAt, journalEntryId: entry.id },
    include: { allocations: true },
  });
}

export async function postSupplierPaymentDraft(
  db: ScopedDb,
  scope: BookkeepingScope,
  draftId: string,
  approval: { pin?: string; approverEmail?: string }
) {
  await lockPharmacyLedgerScope(db, scope);
  const draft = await db.pharmacyBookkeepingTransaction.findFirst({
    where: {
      id: draftId,
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      kind: { in: [...outflowKinds] },
    },
    include: { allocations: true },
  });
  if (
    !draft ||
    (draft.supplierDraftFunding !== 'BANK' && draft.supplierDraftFunding !== 'CASH') ||
    isNativeApSettlementTransaction(draft)
  )
    throw new PharmacyBookkeepingError('NOT_FOUND');
  if (draft.status === 'POSTED' && draft.journalEntryId) {
    const posted = await db.financeJournalEntry.findFirst({
      where: {
        id: draft.journalEntryId,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        actorId: scope.actorId,
      },
      select: { id: true },
    });
    if (!posted) throw new PharmacyBookkeepingError('INVALID_STATE');
    return draft;
  }
  if (draft.status !== 'PENDING' || draft.journalEntryId)
    throw new PharmacyBookkeepingError('INVALID_STATE');
  await assertPeriodOpen(db, scope, draft.occurredAt);
  const posting = await authorizeSupplierPayment(
    db,
    scope,
    {
      currency: draft.currency,
      counterpartyName: draft.counterpartyName,
      outflowSupplierId: draft.outflowSupplierId,
      kind: draft.kind,
      recordedBy: draft.createdByUserId,
      amountMinor: draft.amountMinor,
      reference: draft.reference,
      action: 'pharmacyFinance.postSupplierPaymentDraft',
    },
    approval
  );
  return postRecordedTransaction(
    db,
    scope,
    { ...draft, fundingAccount: draft.supplierDraftFunding },
    draft.id,
    posting.postedAt
  );
}

/**
 * DEV-731: a counter khata repayment also settled the khata ledger and (for cash) paid
 * into a drawer. A journal-only reversal would leave both claiming the money arrived,
 * so these receipts are refused here and the finance workspace does not offer it.
 */
export const KHATA_REPAYMENT_KEY_PREFIX = 'khata-repayment:';

export function isCounterKhataRepayment(transaction: { idempotencyKey: string }) {
  return transaction.idempotencyKey.startsWith(KHATA_REPAYMENT_KEY_PREFIX);
}

export async function reverseBookkeepingTransaction(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: { transactionId: string; at: Date; reason: string; idempotencyKey: string },
  options: NativeApSettlementCapability = {}
) {
  if (!input.reason.trim()) throw new PharmacyBookkeepingError('MISSING_REASON');
  await lockPharmacyLedgerScope(db, scope);
  await assertPeriodOpen(db, scope, input.at);
  const transaction = await db.pharmacyBookkeepingTransaction.findFirst({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      id: input.transactionId,
    },
    include: { bankMatches: { where: { reversedAt: null } } },
  });
  if (!transaction?.journalEntryId) throw new PharmacyBookkeepingError('NOT_FOUND');
  // DEV-103: the native AP interlock runs before the status/replay shortcut, so
  // a generic reverse can neither reverse nor appear to replay an AP payment.
  if (isNativeApSettlementTransaction(transaction) && !options.nativeApSettlement)
    throw new PharmacyBookkeepingError('NATIVE_AP_SETTLEMENT');
  if (transaction.status === 'REVERSED') return transaction;
  if (transaction.status !== 'POSTED') throw new PharmacyBookkeepingError('INVALID_STATE');
  if (isCounterKhataRepayment(transaction))
    throw new PharmacyBookkeepingError('COUNTER_KHATA_RECEIPT');
  const reversal = await reverseJournalEntry(db, scope, {
    entryId: transaction.journalEntryId,
    reason: input.reason,
    at: input.at,
    idempotencyKey: `bookkeeping-reversal:${input.idempotencyKey}`,
  });
  if (transaction.bankMatches.length) {
    await db.pharmacyBankReconciliation.updateMany({
      where: {
        organizationId: scope.organizationId,
        transactionId: transaction.id,
        reversedAt: null,
      },
      data: { reversedAt: input.at, reversalReason: input.reason },
    });
    await db.pharmacyBankStatementLine.updateMany({
      where: {
        organizationId: scope.organizationId,
        id: { in: transaction.bankMatches.map((match) => match.statementLineId) },
      },
      data: { status: 'REVERSED' },
    });
  }
  return db.pharmacyBookkeepingTransaction.update({
    where: { id: transaction.id },
    data: {
      status: 'REVERSED',
      reversedAt: input.at,
      reversalReason: input.reason,
      reversalEntryId: reversal.id,
    },
    include: { allocations: true },
  });
}

export async function closeAccountingPeriod(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: { startsAt: Date | string; endsAt: Date | string },
  timeZone?: string | null
) {
  const start = (value: string | Date) =>
    typeof value === 'string' ? pharmacyCalendarDayRange(value, value, timeZone).from : value;
  let startsAt = start(input.startsAt);
  let endsAt = start(input.endsAt);
  await lockPharmacyLedgerScope(db, scope);
  if (typeof input.startsAt === 'string') {
    const previous = await db.pharmacyAccountingPeriod.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'CLOSED',
        endsAt: new Date(input.startsAt),
      },
      select: { endsAt: true },
    });
    if (previous) startsAt = previous.endsAt;
  }
  if (typeof input.endsAt === 'string') {
    const following = await db.pharmacyAccountingPeriod.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'CLOSED',
        startsAt: new Date(input.endsAt),
      },
      select: { startsAt: true },
    });
    if (following) endsAt = following.startsAt;
  }
  if (startsAt >= endsAt) throw new PharmacyBookkeepingError('INVALID_STATE');
  // DEV-1073: a refund to the payment company that is not settled would book into a closed period.
  if ((await countOpenProviderRefundAttemptsInPeriod(db, scope, { startsAt, endsAt })) > 0)
    throw new PharmacyBookkeepingError('PROVIDER_REFUND_OPEN');
  return db.pharmacyAccountingPeriod.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      startsAt,
      endsAt,
      status: 'CLOSED',
      closedAt: new Date(),
      closedByUserId: scope.actorId,
    },
  });
}

export async function reopenAccountingPeriod(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: { periodId: string; reason: string }
) {
  if (!input.reason.trim()) throw new PharmacyBookkeepingError('MISSING_REASON');
  await lockPharmacyLedgerScope(db, scope);
  const period = await db.pharmacyAccountingPeriod.findFirst({
    where: { organizationId: scope.organizationId, branchId: scope.branchId, id: input.periodId },
  });
  if (!period) throw new PharmacyBookkeepingError('NOT_FOUND');
  if (period.status !== 'CLOSED') throw new PharmacyBookkeepingError('INVALID_STATE');
  return db.pharmacyAccountingPeriod.update({
    where: { id: period.id },
    data: {
      status: 'REOPENED',
      reopenedAt: new Date(),
      reopenedByUserId: scope.actorId,
      reopenReason: input.reason,
    },
  });
}

export async function reconcileBankLine(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: { statementLineId: string; transactionId: string; amountMinor: number }
) {
  positiveMinor(input.amountMinor);
  // Share the statement-line lock with POS settlement matching so neither
  // target can consume the same remaining statement amount concurrently.
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_bank_statement_lines
    WHERE id=${input.statementLineId} AND "organizationId"=${scope.organizationId}
      AND "branchId"=${scope.branchId} FOR UPDATE`);
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_bookkeeping_transactions
    WHERE id=${input.transactionId} AND "organizationId"=${scope.organizationId}
      AND "branchId"=${scope.branchId} FOR UPDATE`);
  const [line, transaction] = await Promise.all([
    db.pharmacyBankStatementLine.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: input.statementLineId,
      },
      include: { matches: { where: { reversedAt: null } } },
    }),
    db.pharmacyBookkeepingTransaction.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: input.transactionId,
        status: 'POSTED',
      },
      include: { bankMatches: { where: { reversedAt: null } } },
    }),
  ]);
  if (!line || !transaction) throw new PharmacyBookkeepingError('NOT_FOUND');
  const lineMatched = line.matches.reduce((sum, match) => sum + match.amountMinor, 0);
  const transactionMatched = transaction.bankMatches.reduce(
    (sum, match) => sum + match.amountMinor,
    0
  );
  if (
    lineMatched + input.amountMinor > Math.abs(line.amountMinor) ||
    transactionMatched + input.amountMinor > transaction.amountMinor
  )
    throw new PharmacyBookkeepingError('RECONCILIATION_MISMATCH');
  const match = await db.pharmacyBankReconciliation.create({
    data: {
      organizationId: scope.organizationId,
      statementLineId: line.id,
      transactionId: transaction.id,
      amountMinor: input.amountMinor,
      matchedByUserId: scope.actorId,
    },
  });
  if (lineMatched + input.amountMinor === Math.abs(line.amountMinor)) {
    await db.pharmacyBankStatementLine.update({
      where: { id: line.id },
      data: { status: 'MATCHED' },
    });
  }
  return match;
}

/** Match already-posted POS receipts; matching creates no new journal entry. */
export async function reconcileSettlementBankLine(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: { statementLineId: string; settlementBatchId: string; amountMinor: number }
) {
  positiveMinor(input.amountMinor);
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_bank_statement_lines
    WHERE id=${input.statementLineId} AND "organizationId"=${scope.organizationId}
      AND "branchId"=${scope.branchId} FOR UPDATE`);
  await db.$queryRaw(Prisma.sql`SELECT id FROM pharmacy_settlement_batches
    WHERE id=${input.settlementBatchId} AND "organizationId"=${scope.organizationId}
      AND "branchId"=${scope.branchId} FOR UPDATE`);
  const [line, batch] = await Promise.all([
    db.pharmacyBankStatementLine.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: input.statementLineId,
      },
      include: { matches: { where: { reversedAt: null } } },
    }),
    db.pharmacySettlementBatch.findFirst({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        id: input.settlementBatchId,
      },
      include: { bankMatches: { where: { reversedAt: null } } },
    }),
  ]);
  if (!line || !batch) throw new PharmacyBookkeepingError('NOT_FOUND');
  const lineMatched = line.matches.reduce((sum, match) => sum + match.amountMinor, 0);
  const batchMatched = batch.bankMatches.reduce((sum, match) => sum + match.amountMinor, 0);
  if (
    line.amountMinor <= 0 ||
    lineMatched + input.amountMinor > line.amountMinor ||
    batchMatched + input.amountMinor > batch.expectedMinor
  )
    throw new PharmacyBookkeepingError('RECONCILIATION_MISMATCH');
  const match = await db.pharmacyBankReconciliation.create({
    data: {
      organizationId: scope.organizationId,
      statementLineId: line.id,
      settlementBatchId: batch.id,
      amountMinor: input.amountMinor,
      matchedByUserId: scope.actorId,
    },
  });
  if (lineMatched + input.amountMinor === line.amountMinor)
    await db.pharmacyBankStatementLine.update({
      where: { id: line.id },
      data: { status: 'MATCHED' },
    });
  const settledMinor = batchMatched + input.amountMinor;
  await db.pharmacySettlementBatch.update({
    where: { id: batch.id },
    data: {
      settledMinor,
      settledAt: settledMinor === batch.expectedMinor ? new Date() : null,
      bankReference: line.statementRef,
    },
  });
  return match;
}

export async function createSettlementBatch(
  db: ScopedDb,
  scope: BookkeepingScope,
  input: {
    reference: string;
    provider: string;
    tenderType: PharmacyTenderType;
    businessDate: Date;
    tenderIds: string[];
  }
) {
  const tenders = await db.pharmacyTender.findMany({
    where: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      id: { in: input.tenderIds },
      type: input.tenderType,
    },
  });
  if (tenders.length !== new Set(input.tenderIds).size)
    throw new PharmacyBookkeepingError('NOT_FOUND');
  const expectedMinor = tenders.reduce((sum, tender) => sum + tender.amountMinor, 0);
  return db.pharmacySettlementBatch.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      reference: input.reference,
      provider: input.provider,
      tenderType: input.tenderType,
      businessDate: input.businessDate,
      expectedMinor,
      createdByUserId: scope.actorId,
      // Each member row inherits organizationId from this batch: it is part of the
      // composite (organizationId, settlementBatchId) relation, so Prisma rejects it
      // here. The (organizationId, tenderId) foreign key still pins each tender to
      // the batch's tenant.
      tenders: {
        create: tenders.map((tender) => ({
          tenderId: tender.id,
          amountMinor: tender.amountMinor,
        })),
      },
    },
    include: { tenders: true },
  });
}
