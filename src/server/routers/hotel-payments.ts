import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import { reservationRequestHash } from '@/lib/hotel/reservations';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { hasModule } from '@/lib/entitlements';
import { businessDate, journalPayment } from '../hotel-accounting';
import { currentProperty, withLockedProperty } from '../hotel-property-context';
import { hotelPropertySelectionInput } from '../hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

const payment = capabilityProcedure('hotel:payments');
const refund = capabilityProcedure('hotel:refunds');
const scopeInput = hotelPropertySelectionInput
  .extend({
    folioId: z.string().min(1).max(191),
    amountMinor: z.number().int().min(1).max(2147483647),
    idempotencyKey: z.string().uuid(),
  })
  .strict();
export const collectInput = scopeInput
  .extend({
    tender: z.enum(['CASH', 'BANK', 'EXTERNAL_CARD']),
    reference: z
      .string()
      .trim()
      .max(80)
      .regex(/^[A-Za-z0-9._-]+$/)
      .refine(
        (v) => !/(?:\d[.\-_]?){12,}/.test(v),
        'Use a receipt reference. Never enter a card number.'
      )
      .optional(),
    deposit: z.boolean().default(false),
  })
  .refine(
    (v) => v.tender === 'CASH' || Boolean(v.reference),
    'An external settlement reference is required.'
  );
export const refundInput = scopeInput.extend({
  refundsPaymentId: z.string().min(1).max(191),
  reason: z.string().trim().min(3).max(300),
});
type Settlement = z.infer<typeof collectInput> | z.infer<typeof refundInput>;

import type { TRPCContext } from '../trpc';
export function settle(ctx: TRPCContext, input: Settlement) {
  const isRefund = 'refundsPaymentId' in input;
  if (!hasModule(ctx.entitlements, 'hotel-folio') || !hasModule(ctx.entitlements, 'hotel-payments'))
    throw new TRPCError({ code: 'FORBIDDEN' });
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      await currentProperty(tx, p.branchId, 'hotel:folio');
      const { db } = tx;
      const actorId = ctx.session!.user.id;
      const where = { organizationId: ctx.entitlements.organizationId, branchId: p.branchId };
      const replay = { ...where, scope: 'folio.settlement', key: input.idempotencyKey };
      const requestHash = reservationRequestHash({ actorId, ...input });
      const previous = await db.hotelOperationIdempotencyKey.findFirst({ where: replay });
      if (previous) {
        if (previous.requestHash !== requestHash || !previous.resultId)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This payment request has already been used.',
          });
        return { id: previous.resultId };
      }
      const folio = await db.hotelFolio.findFirst({
        where: { ...where, id: input.folioId, status: 'OPEN' },
        include: {
          entries: { where },
          payments: { where },
          reservation: {
            select: { status: true, stayUnits: { where, select: { totalMinor: true } } },
          },
        },
      });
      if (!folio) throw new TRPCError({ code: 'NOT_FOUND', message: 'Select an open folio.' });
      const amountMinor = BigInt(input.amountMinor);
      const balance = calculateFolioBalance(folio.currency, folio.entries, folio.payments);
      let tender: string;
      if (isRefund) {
        const original = folio.payments.find(
          (r) => r.id === input.refundsPaymentId && r.direction === 'COLLECTION'
        );
        const refunded = folio.payments
          .filter((r) => r.refundsPaymentId === input.refundsPaymentId)
          .reduce((a, r) => a + r.amountMinor, BigInt(0));
        if (!original || amountMinor > original.amountMinor - refunded)
          throw new TRPCError({
            code: 'BAD_REQUEST',
            message: 'The refund exceeds the remaining payment.',
          });
        tender = original.tender;
      } else {
        tender = input.tender;
        const depositAllowed = input.deposit && folio.reservation.status === 'CONFIRMED';
        const limit = depositAllowed
          ? balance + folio.reservation.stayUnits.reduce((a, r) => a + r.totalMinor, BigInt(0))
          : balance;
        if ((input.deposit && !depositAllowed) || amountMinor > limit)
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Check the amount due. Advance deposits require a confirmed booking.',
          });
        if (
          input.reference &&
          ((await db.hotelFolioPayment.findFirst({
            where: { ...where, tender, reference: input.reference, direction: 'COLLECTION' },
          })) ||
            (await db.hotelEventPayment.findFirst({
              where: { ...where, tender, reference: input.reference },
            })))
        )
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'This settlement reference has already been recorded.',
          });
      }
      const row = await db.hotelFolioPayment.create({
        data: {
          ...where,
          folioId: folio.id,
          currency: folio.currency,
          tender,
          amountMinor,
          createdById: actorId,
          direction: isRefund ? 'REFUND' : 'COLLECTION',
          refundsPaymentId: isRefund ? input.refundsPaymentId : null,
          reference: isRefund ? null : input.reference,
          reason: isRefund ? input.reason : input.deposit ? 'Advance deposit' : null,
        },
      });
      await journalPayment(db, { ...where, actorId }, row);
      await db.hotelOperationIdempotencyKey.create({
        data: { ...replay, requestHash, resultId: row.id, resultType: 'HotelFolioPayment' },
      });
      recordHotelAudit(ctx, {
        entity: { type: 'HotelFolioPayment', id: row.id },
        action: isRefund ? 'hotel.payment.refund' : 'hotel.payment.collect',
        operation: 'CREATE',
        metadata: {
          branchId: p.branchId,
          folioId: folio.id,
          tender,
          amountMinor: String(row.amountMinor),
        },
      });
      return { id: row.id };
    },
    isRefund ? 'hotel:refunds' : 'hotel:payments'
  );
}

export const hotelPaymentsRouter = router({
  collect: payment
    .meta(refuseSupportSession)
    .input(collectInput)
    .mutation(({ ctx, input }) => settle(ctx, input)),
  refund: refund
    .meta(refuseSupportSession)
    .input(refundInput)
    .mutation(({ ctx, input }) => settle(ctx, input)),
  register: payment
    .input(
      hotelPropertySelectionInput.extend({
        date: z.iso.date().optional(),
        cursor: z.string().optional(),
      })
    )
    .query(async ({ ctx, input }) => {
      const p = await currentProperty(ctx, input.branchId, 'hotel:payments');
      const date = input.date ?? businessDate(p);
      const where = {
        organizationId: ctx.entitlements.organizationId,
        branchId: p.branchId,
        businessDate: new Date(date),
      };
      const totals = await ctx.db.hotelFolioPayment.groupBy({
        where,
        by: ['tender', 'direction', 'currency'],
        _sum: { amountMinor: true },
      });
      const rows = await ctx.db.hotelFolioPayment.findMany({
        where: { ...where, ...(input.cursor ? { id: { lt: input.cursor } } : {}) },
        orderBy: { id: 'desc' },
        take: 101,
        select: {
          id: true,
          amountMinor: true,
          direction: true,
          tender: true,
          reference: true,
          currency: true,
          createdAt: true,
          folio: { select: { folioNumber: true, reservationId: true } },
        },
      });
      return {
        date,
        totals,
        rows: rows.slice(0, 100),
        next: rows.length > 100 ? rows[99].id : null,
      };
    }),
});
