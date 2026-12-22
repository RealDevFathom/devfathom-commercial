import { z } from 'zod';
import { TRPCError } from '@trpc/server';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { hasModule } from '@/lib/entitlements';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { closeHotelDay, closePreview, hotelSummary } from '../hotel-close';
import { businessDate, iso } from '../hotel-accounting';
import { currentProperty, withLockedProperty } from '../hotel-property-context';
import { hotelPropertySelectionInput } from '../hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

const audit = capabilityProcedure('hotel:night-audit');
export const hotelNightAuditRouter = router({
  preview: audit.input(hotelPropertySelectionInput).query(async ({ ctx, input }) => {
    const p = await currentProperty(ctx, input.branchId, 'hotel:night-audit');
    const where = { organizationId: ctx.entitlements.organizationId, branchId: p.branchId };
    const { day, stays, blockers, noShows } = await closePreview(ctx.db, where, businessDate(p));
    const recent = await ctx.db.hotelAuditClose.findMany({
      where,
      orderBy: { businessDate: 'desc' },
      take: 14,
      select: { businessDate: true, createdAt: true, id: true },
    });
    return {
      day,
      stays: stays.length,
      blockers,
      noShows: noShows.map((n) => n.confirmationNumber),
      recent,
    };
  }),
  close: audit
    .meta(refuseSupportSession)
    .input(hotelPropertySelectionInput.extend({ day: z.iso.date() }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          if (!hasModule(tx.entitlements, 'hotel-folio'))
            throw new TRPCError({ code: 'FORBIDDEN' });
          await currentProperty(tx, p.branchId, 'hotel:folio');
          const closed = await closeHotelDay(
            tx.db,
            p,
            {
              organizationId: tx.entitlements.organizationId,
              branchId: p.branchId,
              actorId: ctx.session!.user.id,
            },
            input.day
          );
          recordHotelAudit(ctx, {
            entity: { type: 'HotelAuditClose', id: closed.id },
            action: 'hotel.audit.close',
            operation: 'CREATE',
            metadata: { branchId: p.branchId, day: input.day },
          });
          return { id: closed.id, day: iso(closed.businessDate) };
        },
        'hotel:night-audit'
      )
    ),
});

export const hotelReportsRouter = router({
  daily: capabilityProcedure('hotel:reports-financial')
    .input(hotelPropertySelectionInput.extend({ day: z.iso.date().optional() }))
    .query(async ({ ctx, input }) => {
      const p = await currentProperty(ctx, input.branchId, 'hotel:reports-financial');
      const where = { organizationId: ctx.entitlements.organizationId, branchId: p.branchId };
      const current = businessDate(p);
      const day = input.day ?? current;
      const date = new Date(day);
      const snapshot = await ctx.db.hotelAuditClose.findFirst({
        where: { ...where, businessDate: date },
      });
      if (!snapshot && day !== current)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'There is no close for that date.' });
      const forecast = await ctx.db.hotelReservation.groupBy({
        by: ['arrivalDate'],
        where: { ...where, status: 'CONFIRMED', arrivalDate: { gte: new Date(current) } },
        orderBy: { arrivalDate: 'asc' },
        take: 14,
        _count: true,
      });
      return {
        currency: p.currency,
        day,
        closed: Boolean(snapshot),
        forecast,
        summary: snapshot
          ? (snapshot.snapshot as unknown as Awaited<ReturnType<typeof hotelSummary>>)
          : await hotelSummary(ctx.db, where, day),
      };
    }),
});
