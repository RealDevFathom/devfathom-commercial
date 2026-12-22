import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { HotelProperty, HotelFolioPayment, Prisma } from '@/generated/prisma/client';
import {
  postJournalEntry,
  reverseJournalEntry,
  type JournalLineInput,
} from '@/lib/finance/journal';
import { scheduledChargeDates } from '@/lib/hotel/scheduled-charges';
import { derivePostingMoney } from '@/lib/hotel/folio-ledger';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import { initialHotelBusinessDate } from '@/lib/hotel/property';

type Db = Prisma.TransactionClient;
export type AccountingScope = { organizationId: string; branchId: string; actorId: string };
export const iso = (d: Date) => d.toISOString().slice(0, 10);
export const followingDay = (date: string) => iso(new Date(Date.parse(date) + 86400000));
export function businessDate(p: Pick<HotelProperty, 'businessDate' | 'timezone' | 'auditTime'>) {
  return iso(p.businessDate ?? initialHotelBusinessDate(new Date(), p.timezone, p.auditTime));
}
function journalCurrency(currency: string) {
  if (currency !== 'PKR' && currency !== 'USD')
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'This currency is not supported by the journal.',
    });
  return currency;
}
function journalMinor(amount: bigint) {
  if (amount < BigInt(0) || amount > BigInt(2147483647))
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The amount is outside the journal range.',
    });
  return Number(amount);
}

// Collections and charges first clear receivables. Reclassify only the
// change in an overpaid folio's credit. A later reversal can create a new
// credit even when no deposit existed at the time of the original sale.
async function reconcileGuestCredit(
  db: Db,
  scope: AccountingScope,
  sourceKind: 'HOTEL_PAYMENT' | 'HOTEL_FOLIO',
  source: { id: string; folioId: string; createdAt: Date; currency: string },
  change: bigint
) {
  const { organizationId, branchId } = scope;
  const where = { organizationId, branchId };
  const f = await db.hotelFolio.findFirstOrThrow({
    where: { ...where, id: source.folioId },
    select: {
      entries: { where, select: { grossMinor: true, reversesEntryId: true, currency: true } },
      payments: { where, select: { amountMinor: true, direction: true, currency: true } },
    },
  });
  const after = calculateFolioBalance(source.currency, f.entries, f.payments);
  const credit = (value: bigint) => (value < BigInt(0) ? -value : BigInt(0));
  const delta = credit(after) - credit(after - change);
  if (!delta) return;
  const received = delta > BigInt(0);
  const amountMinor = journalMinor(received ? delta : -delta);
  await postJournalEntry(db, scope, {
    sourceKind,
    sourceId: 'credit:' + source.id,
    idempotencyKey: 'hotel:credit:' + sourceKind + ':' + source.id,
    description: received ? 'Unapplied guest funds' : 'Guest credit applied or refunded',
    currency: journalCurrency(source.currency),
    occurredAt: source.createdAt,
    branchId,
    lines: [
      {
        accountCode: 'ACCOUNTS_RECEIVABLE',
        side: received ? 'DEBIT' : 'CREDIT',
        amountMinor,
        branchId,
      },
      {
        accountCode: 'CUSTOMER_PREPAID',
        side: received ? 'CREDIT' : 'DEBIT',
        amountMinor,
        branchId,
      },
    ],
  });
}

// Called inside the same property lock and transaction as the source posting.
export async function journalCharge(db: Db, scope: AccountingScope, id: string) {
  const { organizationId, branchId } = scope;
  const row = await db.hotelFolioEntry.findFirstOrThrow({
    where: { organizationId, branchId, id },
  });
  if (!row.grossMinor) return;
  const idempotencyKey = 'hotel:entry:' + id;
  if (row.reversesEntryId) {
    const original = await db.financeJournalEntry.findFirstOrThrow({
      where: {
        organizationId,
        branchId,
        sourceKind: 'HOTEL_FOLIO',
        sourceId: row.reversesEntryId,
        reversesEntryId: null,
      },
    });
    await reverseJournalEntry(db, scope, {
      entryId: original.id,
      reason: row.reason!,
      at: row.createdAt,
      idempotencyKey,
    });
    await reconcileGuestCredit(db, scope, 'HOTEL_FOLIO', row, -row.grossMinor);
    return;
  }
  const lines: JournalLineInput[] = [
    {
      accountCode: 'ACCOUNTS_RECEIVABLE',
      side: 'DEBIT',
      amountMinor: journalMinor(row.grossMinor),
      branchId,
    },
  ];
  if (row.netMinor)
    lines.push({
      accountCode: 'SALES_REVENUE',
      side: 'CREDIT',
      amountMinor: journalMinor(row.netMinor),
      branchId,
    });
  if (row.taxMinor)
    lines.push({
      accountCode: 'HOTEL_TAX_PAYABLE',
      side: 'CREDIT',
      amountMinor: journalMinor(row.taxMinor),
      branchId,
    });
  await postJournalEntry(db, scope, {
    sourceKind: 'HOTEL_FOLIO',
    sourceId: id,
    description: 'Hotel charge',
    currency: journalCurrency(row.currency),
    occurredAt: row.createdAt,
    idempotencyKey,
    branchId,
    lines,
  });
  await reconcileGuestCredit(db, scope, 'HOTEL_FOLIO', row, row.grossMinor);
}
export async function journalPayment(db: Db, scope: AccountingScope, row: HotelFolioPayment) {
  const collected = row.direction === 'COLLECTION';
  const amountMinor = journalMinor(row.amountMinor);
  const { branchId } = scope;
  await postJournalEntry(db, scope, {
    sourceKind: 'HOTEL_PAYMENT',
    sourceId: row.id,
    description: collected ? 'Hotel collection' : 'Hotel refund',
    currency: journalCurrency(row.currency),
    occurredAt: row.createdAt,
    idempotencyKey: 'hotel:payment:' + row.id,
    branchId,
    lines: [
      {
        accountCode: row.tender === 'CASH' ? 'CASH' : 'BANK',
        side: collected ? 'DEBIT' : 'CREDIT',
        amountMinor,
        branchId,
      },
      {
        accountCode: 'ACCOUNTS_RECEIVABLE',
        side: collected ? 'CREDIT' : 'DEBIT',
        amountMinor,
        branchId,
      },
    ],
  });
  await reconcileGuestCredit(
    db,
    scope,
    'HOTEL_PAYMENT',
    row,
    collected ? -row.amountMinor : row.amountMinor
  );
}

const minor = z
  .string()
  .regex(/^\d+$/)
  .transform((v) => BigInt(v));
const nights = z.array(
  z.object({ date: z.iso.date(), netMinor: minor, taxMinor: minor, totalMinor: minor })
);
export function dueNights(
  units: { id: string; nightlyRates: unknown }[],
  throughDateExclusive: string
) {
  return units.flatMap((unit) =>
    nights
      .parse(unit.nightlyRates)
      .filter((n) => n.date < throughDateExclusive)
      .map((n) => {
        if (n.netMinor + n.taxMinor !== n.totalMinor)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Invalid booked amounts. Review the rate snapshot.',
          });
        return { ...n, sourceKey: 'night:' + unit.id + ':' + n.date };
      })
  );
}
export async function postDueCharges(
  db: Db,
  scope: AccountingScope,
  reservationId: string,
  throughDateExclusive: string
) {
  const { organizationId, branchId } = scope;
  const reservation = await db.hotelReservation.findFirstOrThrow({
    where: { organizationId, branchId, id: reservationId, status: 'CHECKED_IN' },
    select: {
      adults: true,
      children: true,
      stayUnits: {
        where: { organizationId, branchId },
        select: { id: true, nightlyRates: true, ratePlan: { select: { billingCycle: true } } },
      },
      slotStart: true,
      folio: {
        select: {
          id: true,
          status: true,
          currency: true,
          entries: { where: { organizationId, branchId }, select: { sourceKey: true } },
        },
      },
    },
  });
  const f = reservation.folio;
  if (!f || f.status !== 'OPEN')
    throw new TRPCError({ code: 'CONFLICT', message: 'Reconcile the open folio before posting.' });
  const posted = new Set(f.entries.map((e) => e.sourceKey));
  const due = dueNights(reservation.stayUnits, throughDateExclusive);
  for (const night of due) {
    if (posted.has(night.sourceKey)) continue;
    const entry = await db.hotelFolioEntry.create({
      data: {
        organizationId,
        branchId,
        folioId: f.id,
        kind: 'ROOM_NIGHT',
        serviceDate: new Date(night.date),
        description: (reservation.slotStart ? 'Day use · ' : 'Accommodation · ') + night.date,
        quantity: 1,
        unitMinor: night.netMinor,
        netMinor: night.netMinor,
        taxMinor: night.taxMinor,
        grossMinor: night.totalMinor,
        currency: f.currency,
        createdById: scope.actorId,
        sourceKey: night.sourceKey,
      },
    });
    await journalCharge(db, scope, entry.id);
  }
  const services = await db.hotelStayExtra.findMany({
    where: { organizationId, branchId, folioId: f.id },
  });
  for (const item of services) {
    const dates = scheduledChargeDates(
      item,
      due.map((n) => n.date),
      reservation.stayUnits[0].ratePlan.billingCycle
    );
    const quantity =
      item.recurrence === 'PER_PERSON' ? reservation.adults + reservation.children : 1;
    const amounts = derivePostingMoney(item, quantity);
    for (const date of dates) {
      const sourceKey = 'service:' + item.id + ':' + date;
      if (posted.has(sourceKey)) continue;
      const entry = await db.hotelFolioEntry.create({
        data: {
          organizationId,
          branchId,
          folioId: f.id,
          kind: 'EXTRA',
          catalogItemId: item.catalogItemId,
          serviceDate: new Date(date),
          description: item.description,
          quantity,
          unitMinor: item.unitMinor,
          netMinor: amounts.netMinor,
          taxMinor: amounts.taxMinor,
          grossMinor: amounts.grossMinor,
          currency: f.currency,
          createdById: scope.actorId,
          sourceKey,
        },
      });
      await journalCharge(db, scope, entry.id);
    }
  }
}

export async function assertSettled(db: Db, scope: AccountingScope, reservationId: string) {
  const { organizationId, branchId } = scope;
  const where = { organizationId, branchId };
  const f = await db.hotelFolio.findFirstOrThrow({
    where: { ...where, reservationId },
    include: { entries: { where }, payments: { where } },
  });
  if (calculateFolioBalance(f.currency, f.entries, f.payments) !== BigInt(0))
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Settle all charges and return any remaining guest credit before closing.',
    });
}
