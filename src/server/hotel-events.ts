import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import {
  Prisma,
  type HotelProperty,
  type HotelEvent,
  type HotelEventPayment,
} from '@/generated/prisma/client';
import { postJournalEntry, type JournalLineInput } from '@/lib/finance/journal';
import { calculateTaxAmount } from '@/lib/tax/calculator';
import { publishedHotelTaxProfileSchema } from '@/lib/hotel/tax-profile';
import {
  getFunctionSpace,
  spaceAvailability,
  type HotelFunctionSpaceView,
} from '@/lib/hotel/function-spaces';
import { reservationRequestHash } from '@/lib/hotel/reservations';
import { zonedInputToDate } from '@/lib/hotel/property-time';
import { businessDate, type AccountingScope } from './hotel-accounting';
import { hotelPropertySelectionInput } from './hotel-property-scope';

type Db = Prisma.TransactionClient;
type Scope = Omit<AccountingScope, 'actorId'>;
export const eventQuoteInput = hotelPropertySelectionInput
  .extend({
    spaceId: z.string().trim().min(1).max(191),
    layout: z.string().trim().min(1).max(60),
    attendance: z.number().int().min(1).max(100000),
    date: z.iso.date(),
    start: z.iso.time({ precision: -1 }),
    end: z.iso.time({ precision: -1 }),
    tariff: z.enum(['perFunctionMinor', 'hourlyMinor', 'dailyMinor']),
    extras: z
      .array(
        z.strictObject({
          id: z.string().trim().min(1).max(191),
          quantity: z.number().int().min(1).max(100000),
        })
      )
      .max(30),
  })
  .strict();
export type EventRequest = z.infer<typeof eventQuoteInput>;
export function eventError(
  message: string,
  code: 'CONFLICT' | 'PRECONDITION_FAILED' | 'BAD_REQUEST' = 'BAD_REQUEST'
): never {
  throw new TRPCError({ code, message });
}

export function eventWindow(
  input: EventRequest,
  p: Pick<HotelProperty, 'timezone' | 'auditTime' | 'businessDate'>
) {
  if (input.date < businessDate(p)) eventError('Choose the business date or a later date.');
  const instant = (time: string) => {
    const date = zonedInputToDate(input.date + 'T' + time, p.timezone);
    if (
      !date ||
      new Intl.DateTimeFormat('en-GB', {
        timeZone: p.timezone,
        hour: '2-digit',
        minute: '2-digit',
        hourCycle: 'h23',
      }).format(date) !== time
    )
      eventError('Choose a valid local time for the property.');
    return date;
  };
  const startsAt = instant(input.start);
  const endsAt = instant(input.end);
  if (endsAt <= startsAt) eventError('End time must follow start time on the same date.');
  return { spaceId: input.spaceId, startsAt, endsAt };
}

export function priceEvent(
  input: EventRequest,
  space: Pick<HotelFunctionSpaceView, 'pricing' | 'name' | 'layouts'>,
  duration: number,
  extras: { id: string; name: string; priceMinor: number }[],
  taxConfiguration: unknown
) {
  const arrangement = space.layouts.find((l) => l.layout === input.layout);
  if (!arrangement || arrangement.capacity < input.attendance)
    eventError('Check the layout and its maximum capacity.');
  const rate = space.pricing[input.tariff];
  if (rate === undefined) eventError('Choose a published tariff for this space.');
  const quantity = input.tariff === 'hourlyMinor' ? Math.ceil(duration / 3600000) : 1;
  const services = input.extras.map((row) => {
    const extra = extras.find((e) => e.id === row.id);
    if (!extra)
      eventError('A selected extra is no longer available. Refresh the catalog.', 'CONFLICT');
    return { id: row.id, name: extra.name, quantity: row.quantity, unitMinor: extra.priceMinor };
  });
  if (new Set(services.map((s) => s.id)).size !== services.length)
    eventError('Enter each service once.');
  const baseMinor = rate * quantity;
  const extrasMinor = services.reduce((total, s) => total + s.unitMinor * s.quantity, 0);
  const minimumMinor = space.pricing.minimumSpendMinor ?? 0;
  const amount = Math.max(minimumMinor, baseMinor + extrasMinor);
  if (!Number.isSafeInteger(amount) || amount <= 0 || amount > 2147483647)
    eventError('Select a positive package amount within the journal limit.');
  const profile = publishedHotelTaxProfileSchema.safeParse(taxConfiguration);
  if (!profile.success || profile.data.eventServicesTaxBps == null)
    eventError(
      'Set the property event services tax rate and publish its tax profile before booking.',
      'PRECONDITION_FAILED'
    );
  const { eventServicesTaxBps, priceMode } = profile.data;
  // Catering and extras are part of this contracted event package. Room-night
  // levies and the accommodation tax rate never apply to the package.
  const tax = calculateTaxAmount({
    consideration: new Prisma.Decimal(amount).div(100),
    rate: new Prisma.Decimal(eventServicesTaxBps).div(10000),
    priceMode,
  });
  const netMinor = tax.net.times(100).toNumber(),
    taxMinor = tax.tax.times(100).toNumber(),
    totalMinor = tax.gross.times(100).toNumber();
  if (totalMinor > 2147483647 || totalMinor !== netMinor + taxMinor)
    eventError('This package exceeds the journal limit.');
  return {
    space: space.name,
    tariff: input.tariff,
    unitMinor: rate,
    quantity,
    baseMinor,
    extrasMinor,
    services,
    minimumAdjustmentMinor: amount - baseMinor - extrasMinor,
    priceMode,
    eventServicesTaxBps,
    netMinor,
    taxMinor,
    totalMinor,
  };
}

export async function quoteEvent(db: Db, p: HotelProperty, input: EventRequest) {
  const { organizationId, branchId } = p;
  if (p.currency !== 'PKR')
    eventError('Function space prices require a PKR property.', 'PRECONDITION_FAILED');
  const space = await getFunctionSpace(db, organizationId, branchId, input.spaceId);
  if (!space?.active) eventError('Choose an active function space.');
  const window = eventWindow(input, p);
  const availability = await spaceAvailability(db, organizationId, branchId, space, window);
  if (!availability.available)
    eventError(
      'That window overlaps a booking or its setup and teardown. Choose another time.',
      'CONFLICT'
    );
  const extras = await db.hotelExtra.findMany({
    where: { organizationId, branchId, active: true, id: { in: input.extras.map((e) => e.id) } },
    select: { id: true, name: true, priceMinor: true },
  });
  const item = priceEvent(
    input,
    space,
    window.endsAt.getTime() - window.startsAt.getTime(),
    extras,
    p.taxConfiguration
  );
  const snapshot = {
    ...item,
    date: input.date,
    start: input.start,
    end: input.end,
    timezone: p.timezone,
    currency: p.currency,
    layout: input.layout,
    attendance: input.attendance,
    spaceId: input.spaceId,
  };
  return { window, snapshot, quoteKey: reservationRequestHash(snapshot) };
}

type Payment = Pick<HotelEventPayment, 'amountMinor' | 'refundsPaymentId'>;
export function eventPaid(payments: Payment[]) {
  return payments.reduce(
    (sum, r) => sum + (r.refundsPaymentId ? -r.amountMinor : r.amountMinor),
    0
  );
}
export function refundable(payments: HotelEventPayment[], id: string) {
  const original = payments.find((p) => p.id === id && !p.refundsPaymentId);
  return original
    ? original.amountMinor + eventPaid(payments.filter((p) => p.refundsPaymentId === id))
    : 0;
}

export async function journalEvent(
  db: Db,
  scope: AccountingScope,
  event: HotelEvent,
  payment?: HotelEventPayment
) {
  const { branchId } = scope;
  const sourceId = payment?.id ?? event.id;
  const refund = Boolean(payment?.refundsPaymentId);
  if (event.currency !== 'PKR')
    eventError('Event currency has changed. Review the contract.', 'CONFLICT');
  const lines: JournalLineInput[] = payment
    ? [
        {
          branchId,
          accountCode: payment.tender === 'CASH' ? 'CASH' : 'BANK',
          amountMinor: payment.amountMinor,
          side: refund ? 'CREDIT' : 'DEBIT',
        },
        {
          branchId,
          accountCode: 'CUSTOMER_PREPAID',
          amountMinor: payment.amountMinor,
          side: refund ? 'DEBIT' : 'CREDIT',
        },
      ]
    : [
        { branchId, accountCode: 'CUSTOMER_PREPAID', amountMinor: event.totalMinor, side: 'DEBIT' },
        { branchId, accountCode: 'SALES_REVENUE', amountMinor: event.netMinor, side: 'CREDIT' },
      ];
  if (!payment && event.taxMinor)
    lines.push({
      branchId,
      accountCode: 'HOTEL_TAX_PAYABLE',
      amountMinor: event.taxMinor,
      side: 'CREDIT',
    });
  await postJournalEntry(db, scope, {
    sourceKind: 'HOTEL_EVENT',
    sourceId,
    currency: 'PKR',
    branchId,
    lines,
    description: payment ? (refund ? 'Event refund' : 'Event advance') : 'Completed event',
    occurredAt: payment?.createdAt ?? event.updatedAt,
    idempotencyKey: 'hotel:event:' + sourceId,
  });
}

export async function hotelEventSummary(db: Db, where: Scope, day: string) {
  const date = new Date(day);
  const events = await db.hotelEvent.aggregate({
    where: { ...where, completedOn: date },
    _count: true,
    _sum: { attendance: true, netMinor: true, taxMinor: true },
  });
  const payments = await db.hotelEventPayment.findMany({
    where: { ...where, businessDate: date },
    select: { amountMinor: true, tender: true, refundsPaymentId: true },
  });
  const advances = await db.hotelEventPayment.findMany({
    where: {
      ...where,
      businessDate: { lte: date },
      event: { OR: [{ completedOn: null }, { completedOn: { gt: date } }] },
    },
    select: { amountMinor: true, refundsPaymentId: true },
  });
  return {
    eventCount: events._count,
    attendance: events._sum.attendance ?? 0,
    netMinor: String(events._sum.netMinor ?? 0),
    taxMinor: String(events._sum.taxMinor ?? 0),
    collectionsMinor: String(eventPaid(payments.filter((p) => !p.refundsPaymentId))),
    refundsMinor: String(-eventPaid(payments.filter((p) => p.refundsPaymentId))),
    cashMinor: String(eventPaid(payments.filter((p) => p.tender === 'CASH'))),
    guestCreditMinor: String(eventPaid(advances)),
  };
}
