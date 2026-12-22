import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import type { HotelProperty } from '@/generated/prisma/client';
import { hasModule } from '@/lib/entitlements';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { insertSpaceBooking, listFunctionSpaces } from '@/lib/hotel/function-spaces';
import { reservationRequestHash } from '@/lib/hotel/reservations';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { businessDate, iso } from '../hotel-accounting';
import {
  eventError,
  eventPaid,
  eventQuoteInput,
  journalEvent,
  quoteEvent,
  refundable,
} from '../hotel-events';
import {
  currentProperty,
  hasSqlState,
  withLockedProperty,
  type PropertyContext,
} from '../hotel-property-context';
import { hotelPropertySelectionInput } from '../hotel-property-scope';
import { capabilityProcedure, router, type TRPCContext } from '../trpc';
import { functionSpacesEnabled } from './hotel-function-spaces';

const banquet = capabilityProcedure('hotel:banquets');
const eventId = z.string().trim().min(1).max(191);
const select = hotelPropertySelectionInput
  .extend({ id: eventId, version: z.number().int().positive() })
  .strict();
const reserveInput = z.strictObject({
  request: eventQuoteInput,
  title: z.string().trim().min(2).max(160),
  organizer: z.string().trim().min(2).max(120),
  quoteKey: z.string().length(64),
});
const reason = z.string().trim().min(3).max(300);
const money = select.extend({
  amountMinor: z.number().int().min(1).max(2147483647),
  idempotencyKey: z.uuid(),
});
const collectInput = money
  .extend({
    tender: z.enum(['CASH', 'BANK', 'EXTERNAL_CARD']),
    reference: z
      .string()
      .trim()
      .max(80)
      .regex(/^[A-Za-z0-9._-]+$/)
      .refine((v) => !/(?:\d[.\-_]?){12,}/.test(v), 'Never enter card numbers.')
      .optional(),
  })
  .refine((v) => v.tender === 'CASH' || !!v.reference, 'Enter the external receipt reference.');
const refundInput = money.extend({ refundsPaymentId: eventId, reason });

async function eventProperty(ctx: PropertyContext, branchId: string) {
  const p = await currentProperty(ctx, branchId, 'hotel:banquets');
  if (!functionSpacesEnabled(p, ctx.entitlements))
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'Enable function spaces for this property.',
    });
  return p;
}
const scope = (p: HotelProperty) => ({ organizationId: p.organizationId, branchId: p.branchId });

async function currentEvent(ctx: PropertyContext, input: z.infer<typeof select>, p: HotelProperty) {
  const where = scope(p);
  const event = await ctx.db.hotelEvent.findFirst({
    where: { ...where, id: input.id },
    include: { payments: { where } },
  });
  if (!event)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Select an event for this property.' });
  if (
    event.version !== input.version ||
    event.status !== 'CONFIRMED' ||
    event.currency !== p.currency
  )
    eventError('The contract changed. Refresh the diary and review it again.', 'CONFLICT');
  return event;
}

function closeEvent(ctx: TRPCContext, input: z.infer<typeof select> & { reason?: string }) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      const { db } = tx;
      const where = scope(p);
      const event = await currentEvent(tx, input, p);
      const paid = eventPaid(event.payments);
      const day = businessDate(p);
      const cancelling = input.reason !== undefined;
      if (cancelling && paid !== 0)
        eventError('Refund all advances before cancelling the event.', 'PRECONDITION_FAILED');
      if (
        !cancelling &&
        (paid !== event.totalMinor || iso(event.eventDate) > day || event.endsAt > new Date())
      )
        eventError(
          'Complete the event after it ends and the full balance is settled.',
          'PRECONDITION_FAILED'
        );
      const updated = await db.hotelEvent.update({
        where: { ...where, id: event.id, version: event.version },
        data: {
          version: { increment: 1 },
          ...(cancelling
            ? { status: 'CANCELLED', bookingId: null, cancellationReason: input.reason }
            : { status: 'COMPLETED', completedOn: new Date(day) }),
        },
      });
      if (cancelling) {
        const result = await db.hotelSpaceBooking.deleteMany({
          where: { ...where, id: event.bookingId!, spaceId: event.spaceId, kind: 'FUNCTION' },
        });
        if (result.count !== 1)
          eventError('Could not release the space. Refresh the diary.', 'CONFLICT');
      } else await journalEvent(db, { ...where, actorId: ctx.session!.user.id }, updated);
      recordHotelAudit(ctx, {
        entity: { type: 'HotelEvent', id: event.id },
        action: cancelling ? 'hotel.event.cancel' : 'hotel.event.complete',
        before: { status: event.status },
        after: { status: updated.status },
        metadata: { branchId: p.branchId },
      });
      return { id: event.id };
    },
    (tx) => eventProperty(tx, input.branchId)
  );
}

type Settlement = z.infer<typeof collectInput> | z.infer<typeof refundInput>;
function settleEvent(ctx: TRPCContext, input: Settlement) {
  const refund = 'refundsPaymentId' in input;
  if (!hasModule(ctx.entitlements, 'hotel-payments')) throw new TRPCError({ code: 'FORBIDDEN' });
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      await currentProperty(tx, p.branchId, refund ? 'hotel:refunds' : 'hotel:payments');
      const { db } = tx;
      const actorId = ctx.session!.user.id;
      const where = scope(p);
      const replay = { ...where, scope: 'event.payment', key: input.idempotencyKey };
      const requestHash = reservationRequestHash({ actorId, ...input });
      const prior = await db.hotelOperationIdempotencyKey.findFirst({ where: replay });
      if (prior) {
        if (prior.requestHash !== requestHash || !prior.resultId)
          eventError('This receipt key was used by a different payment.', 'CONFLICT');
        return { id: prior.resultId };
      }
      const event = await currentEvent(tx, input, p);
      let tender: string;
      if (refund) {
        const original = event.payments.find(
          (row) => row.id === input.refundsPaymentId && !row.refundsPaymentId
        );
        if (!original || input.amountMinor > refundable(event.payments, input.refundsPaymentId))
          eventError('The amount exceeds the remaining payment.');
        tender = original.tender;
      } else {
        if (input.amountMinor > event.totalMinor - eventPaid(event.payments))
          eventError('The amount exceeds the remaining balance.');
        tender = input.tender;
        if (input.reference) {
          const duplicate =
            (await db.hotelEventPayment.findFirst({
              where: { ...where, tender, reference: input.reference },
            })) ??
            (await db.hotelFolioPayment.findFirst({
              where: { ...where, tender, reference: input.reference },
            }));
          if (duplicate) eventError('This receipt reference was already recorded.', 'CONFLICT');
        }
      }
      const row = await db.hotelEventPayment.create({
        data: {
          ...where,
          eventId: event.id,
          createdById: actorId,
          amountMinor: input.amountMinor,
          tender,
          businessDate: new Date(businessDate(p)),
          ...(refund
            ? { refundsPaymentId: input.refundsPaymentId, reason: input.reason }
            : { reference: input.reference }),
        },
      });
      await journalEvent(db, { ...where, actorId }, event, row);
      await db.hotelEvent.update({
        where: { ...where, id: event.id, version: event.version },
        data: { version: { increment: 1 } },
      });
      await db.hotelOperationIdempotencyKey.create({
        data: { ...replay, requestHash, resultId: row.id, resultType: 'HotelEventPayment' },
      });
      recordHotelAudit(ctx, {
        entity: { type: 'HotelEventPayment', id: row.id },
        action: refund ? 'hotel.event.refund' : 'hotel.event.collect',
        operation: 'CREATE',
        metadata: { branchId: p.branchId, eventId: event.id, amountMinor: row.amountMinor, tender },
      });
      return { id: row.id };
    },
    (tx) => eventProperty(tx, input.branchId)
  );
}

export const hotelEventsRouter = router({
  diary: banquet
    .input(
      hotelPropertySelectionInput.extend({
        date: z.iso.date().optional(),
        cursor: eventId.optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const p = await eventProperty(ctx, input.branchId);
      const where = scope(p);
      const [spaces, extras, rows] = await Promise.all([
        listFunctionSpaces(ctx.db, p.organizationId, p.branchId),
        ctx.db.hotelExtra.findMany({
          where: { ...where, active: true },
          orderBy: { name: 'asc' },
          select: { id: true, name: true, priceMinor: true },
        }),
        ctx.db.hotelEvent.findMany({
          where: {
            ...where,
            ...(input.date ? { eventDate: new Date(input.date) } : {}),
            ...(input.cursor ? { id: { lt: input.cursor } } : {}),
          },
          orderBy: { id: 'desc' },
          take: 51,
          include: {
            space: { select: { name: true } },
            payments: { where, orderBy: { createdAt: 'asc' } },
          },
        }),
      ]);
      return {
        businessDate: businessDate(p),
        timezone: p.timezone,
        currency: p.currency,
        spaces: spaces.filter((s) => s.active),
        extras,
        next: rows.length > 50 ? rows[49].id : null,
        events: rows.slice(0, 50).map((r) => ({
          id: r.id,
          title: r.title,
          organizer: r.organizer,
          space: r.space.name,
          layout: r.layout,
          attendance: r.attendance,
          startsAt: r.startsAt,
          endsAt: r.endsAt,
          status: r.status,
          version: r.version,
          totalMinor: r.totalMinor,
          netMinor: r.netMinor,
          taxMinor: r.taxMinor,
          currency: r.currency,
          paidMinor: eventPaid(r.payments),
          cancellationReason: r.cancellationReason,
          payments: r.payments.map((row) => ({
            id: row.id,
            amountMinor: row.amountMinor,
            tender: row.tender,
            date: iso(row.businessDate),
            refund: !!row.refundsPaymentId,
            refundableMinor: refundable(r.payments, row.id),
          })),
          services: z
            .object({
              services: z.array(z.object({ name: z.string(), quantity: z.number().int() })),
            })
            .parse(r.quote).services,
        })),
      };
    }),
  quote: banquet.input(eventQuoteInput).query(async ({ ctx, input }) => {
    const p = await eventProperty(ctx, input.branchId);
    return quoteEvent(ctx.db, p, input);
  }),
  book: banquet
    .meta(refuseSupportSession)
    .input(reserveInput)
    .mutation(({ ctx, input }) => {
      const { request, title, organizer } = input;
      return withLockedProperty(
        ctx,
        request.branchId,
        async (tx, p) => {
          const actorId = ctx.session!.user.id;
          const { window, quoteKey, snapshot } = await quoteEvent(tx.db, p, request);
          if (quoteKey !== input.quoteKey)
            eventError('The package changed. Refresh the quote before booking.', 'CONFLICT');
          const booking = await insertSpaceBooking(tx.db, p.organizationId, p.branchId, actorId, {
            ...window,
            kind: 'FUNCTION',
            label: title,
          });
          const row = await tx.db.hotelEvent.create({
            data: {
              ...scope(p),
              spaceId: snapshot.spaceId,
              bookingId: booking.id,
              title,
              organizer,
              eventDate: new Date(snapshot.date),
              startsAt: window.startsAt,
              endsAt: window.endsAt,
              layout: snapshot.layout,
              attendance: snapshot.attendance,
              quote: snapshot,
              netMinor: snapshot.netMinor,
              taxMinor: snapshot.taxMinor,
              totalMinor: snapshot.totalMinor,
              currency: snapshot.currency,
              createdById: actorId,
            },
          });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelEvent', id: row.id },
            action: 'hotel.event.book',
            operation: 'CREATE',
            metadata: {
              branchId: p.branchId,
              spaceId: row.spaceId,
              bookingId: booking.id,
              amountMinor: row.totalMinor,
            },
          });
          return { id: row.id };
        },
        (tx) => eventProperty(tx, request.branchId)
      ).catch((error: unknown) => {
        if (hasSqlState(error, '23P01'))
          eventError('The function space has just been booked. Choose another time.', 'CONFLICT');
        throw error;
      });
    }),
  collect: banquet
    .meta(refuseSupportSession)
    .input(collectInput)
    .mutation(({ ctx, input }) => settleEvent(ctx, input)),
  refund: banquet
    .meta(refuseSupportSession)
    .input(refundInput)
    .mutation(({ ctx, input }) => settleEvent(ctx, input)),
  complete: banquet
    .meta(refuseSupportSession)
    .input(select)
    .mutation(({ ctx, input }) => closeEvent(ctx, input)),
  cancel: banquet
    .meta(refuseSupportSession)
    .input(select.extend({ reason }))
    .mutation(({ ctx, input }) => closeEvent(ctx, input)),
});
