import 'server-only';
import { hotelEventSummary } from './hotel-events';
import { TRPCError } from '@trpc/server';
import type { HotelProperty, Prisma } from '@/generated/prisma/client';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import { initialHotelBusinessDate } from '@/lib/hotel/property';
import {
  businessDate,
  followingDay,
  iso,
  postDueCharges,
  type AccountingScope,
} from './hotel-accounting';
import { expireHolds } from './hotel-stay-units';

type Db = Prisma.TransactionClient;
type Scope = Omit<AccountingScope, 'actorId'>;
function totals(values: bigint[]) {
  return values.reduce((a, b) => a + b, BigInt(0)).toString();
}
export async function hotelSummary(db: Db, where: Scope, day: string) {
  const date = new Date(day);
  const entries = await db.hotelFolioEntry.findMany({
    where: { ...where, businessDate: date },
    select: {
      id: true,
      netMinor: true,
      taxMinor: true,
      grossMinor: true,
      reversesEntryId: true,
      kind: true,
      catalogItem: { select: { department: true } },
      folio: { select: { reservation: { select: { slotStart: true } } } },
    },
  });
  const payments = await db.hotelFolioPayment.findMany({
    where: { ...where, businessDate: date },
    select: { amountMinor: true, direction: true, tender: true },
  });
  const open = await db.hotelFolio.findMany({
    where: { ...where, status: 'OPEN' },
    select: {
      currency: true,
      entries: { where, select: { grossMinor: true, currency: true, reversesEntryId: true } },
      payments: { where, select: { amountMinor: true, direction: true, currency: true } },
    },
  });
  const balances = open.map((f) => calculateFolioBalance(f.currency, f.entries, f.payments));
  const rooms = await db.hotelRoom.findMany({
    where: {
      ...where,
      active: true,
      status: { notIn: ['OUT_OF_ORDER', 'OUT_OF_SERVICE'] },
      blocks: {
        none: { ...where, releasedAt: null, startDate: { lte: date }, endDate: { gt: date } },
      },
    },
    select: {
      inventoryKind: true,
      beds: {
        where: { ...where, active: true, status: { notIn: ['OUT_OF_ORDER', 'OUT_OF_SERVICE'] } },
        select: { id: true },
      },
    },
  });
  const capacity = rooms.reduce(
    (sum, r) => sum + (r.inventoryKind === 'BED' ? r.beds.length : 1),
    0
  );
  const stays = await db.hotelReservation.findMany({
    where: { ...where, arrivalDate: { lte: date }, departureDate: { gt: date } },
    select: { status: true, slotStart: true, source: true, checkedOutAt: true, arrivalDate: true },
  });
  const occupied = stays.filter((r) => !r.slotStart && r.status === 'CHECKED_IN').length;
  // A paid arrival-day departure sold a night even though the room is vacant
  // at close. Match the ADR numerator and denominator to the same billed nights.
  const reversed = new Set(entries.map((e) => e.reversesEntryId));
  const sold = entries.filter(
    (e) =>
      e.kind === 'ROOM_NIGHT' &&
      !e.folio.reservation.slotStart &&
      !e.reversesEntryId &&
      !reversed.has(e.id)
  );
  const soldRevenue = sold.reduce((sum, e) => sum + e.netMinor, BigInt(0));
  const departments: Record<string, bigint> = {};
  for (const e of entries) {
    const key =
      e.catalogItem?.department ??
      (e.kind === 'ROOM_NIGHT'
        ? e.folio.reservation.slotStart
          ? 'DAY_USE'
          : 'ROOMS'
        : 'MISCELLANEOUS');
    departments[key] =
      (departments[key] ?? BigInt(0)) + (e.reversesEntryId ? -e.netMinor : e.netMinor);
  }
  const events = await hotelEventSummary(db, where, day);
  if (events.eventCount)
    departments.EVENTS = (departments.EVENTS ?? BigInt(0)) + BigInt(events.netMinor);
  const arrivals = await db.hotelReservation.groupBy({
    by: ['source'],
    where: { ...where, arrivalDate: date },
    _count: true,
  });
  const roomRevenue = departments.ROOMS ?? BigInt(0);
  return {
    events,
    day,
    capacity,
    occupied,
    occupancyPct: capacity ? Math.round((occupied * 1000) / capacity) / 10 : null,
    adrMinor: sold.length ? (soldRevenue / BigInt(sold.length)).toString() : null,
    revParMinor: capacity ? (roomRevenue / BigInt(capacity)).toString() : null,
    departments: Object.fromEntries(Object.entries(departments).map(([k, v]) => [k, v.toString()])),
    arrivalsBySource: arrivals.map((r) => ({ source: r.source, count: r._count })),
    noShows: stays.filter((r) => r.status === 'NO_SHOW' && iso(r.arrivalDate) === day).length,
    cancellations: stays.filter((r) => r.status === 'CANCELLED' && iso(r.arrivalDate) === day)
      .length,
    netMinor: totals([
      BigInt(events.netMinor),
      ...entries.map((e) => (e.reversesEntryId ? -e.netMinor : e.netMinor)),
    ]),
    taxMinor: totals([
      BigInt(events.taxMinor),
      ...entries.map((e) => (e.reversesEntryId ? -e.taxMinor : e.taxMinor)),
    ]),
    collectionsMinor: totals([
      BigInt(events.collectionsMinor),
      ...payments.filter((r) => r.direction === 'COLLECTION').map((r) => r.amountMinor),
    ]),
    refundsMinor: totals([
      BigInt(events.refundsMinor),
      ...payments.filter((r) => r.direction === 'REFUND').map((r) => r.amountMinor),
    ]),
    cashMinor: totals([
      BigInt(events.cashMinor),
      ...payments
        .filter((r) => r.tender === 'CASH')
        .map((r) => (r.direction === 'REFUND' ? -r.amountMinor : r.amountMinor)),
    ]),
    receivablesMinor: totals(balances.filter((v) => v > BigInt(0))),
    guestCreditMinor: totals([
      BigInt(events.guestCreditMinor),
      ...balances.filter((v) => v < BigInt(0)).map((v) => -v),
    ]),
  };
}

export async function closePreview(db: Db, where: Scope, day: string) {
  const date = new Date(day);
  const stays = await db.hotelReservation.findMany({
    where: { ...where, status: 'CHECKED_IN' },
    select: {
      id: true,
      roomId: true,
      bedId: true,
      slotStart: true,
      arrivalDate: true,
      departureDate: true,
      confirmationNumber: true,
      currency: true,
      room: { select: { status: true } },
      bed: { select: { status: true } },
      folio: { select: { currency: true, status: true } },
    },
  });
  const blockers = stays
    .filter(
      (r) =>
        r.departureDate <= date ||
        r.slotStart ||
        !r.roomId ||
        (r.bedId ? r.bed?.status : r.room?.status) !== 'OCCUPIED' ||
        r.folio?.status !== 'OPEN' ||
        r.folio.currency !== r.currency
    )
    .map((r) => r.confirmationNumber);
  const noShows = await db.hotelReservation.findMany({
    where: { ...where, status: 'CONFIRMED', arrivalDate: { lte: date } },
    select: {
      id: true,
      confirmationNumber: true,
      folio: {
        select: {
          status: true,
          currency: true,
          entries: { where, select: { grossMinor: true, currency: true, reversesEntryId: true } },
          payments: { where, select: { amountMinor: true, currency: true, direction: true } },
        },
      },
    },
  });
  for (const { confirmationNumber, folio } of noShows) {
    if (
      !folio ||
      folio.status !== 'OPEN' ||
      calculateFolioBalance(folio.currency, folio.entries, folio.payments) !== BigInt(0)
    )
      blockers.push(confirmationNumber);
  }
  return { day, stays, blockers, noShows };
}

// The property lock serializes manual postings, checkout and close. A failure
// rolls back every step together. A lost response replays the committed close.
export async function closeHotelDay(db: Db, p: HotelProperty, scope: AccountingScope, day: string) {
  const { organizationId, branchId, actorId } = scope;
  const where = { organizationId, branchId };
  const date = new Date(day);
  const previous = await db.hotelAuditClose.findFirst({ where: { ...where, businessDate: date } });
  if (previous) return previous;
  if (
    businessDate(p) !== day ||
    day > iso(initialHotelBusinessDate(new Date(), p.timezone, p.auditTime))
  )
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Review the current business date before closing.',
    });
  await expireHolds(db, where);
  const plan = await closePreview(db, where, day);
  if (plan.blockers.length)
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message: 'Resolve all in-house exceptions before closing.',
    });
  const ids = plan.noShows.map((n) => n.id);
  await db.hotelReservation.updateMany({
    where: { ...where, status: 'CONFIRMED', id: { in: ids } },
    data: { status: 'NO_SHOW', version: { increment: 1 } },
  });
  await db.hotelFolio.updateMany({
    where: { ...where, reservationId: { in: ids }, status: 'OPEN' },
    data: { status: 'CLOSED', version: { increment: 1 } },
  });
  const next = followingDay(day);
  for (const stay of plan.stays)
    await postDueCharges(db, scope, stay.id, { day, nightEndExclusive: next });
  const snapshot = await hotelSummary(db, where, day);
  const closed = await db.hotelAuditClose.create({
    data: { ...where, businessDate: date, createdById: actorId, snapshot },
  });
  await db.hotelProperty.update({
    where: { branchId, organizationId },
    data: { businessDate: new Date(next) },
  });
  return closed;
}
