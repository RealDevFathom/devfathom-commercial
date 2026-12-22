import { randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { hasModule } from '@/lib/entitlements';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { stayNightCount } from '@/lib/hotel/reservations';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { businessDate, followingDay } from '../hotel-accounting';
import { commissionMinor, partnerDigest, sellableInventory } from '../hotel-distribution';
import { currentProperty, withLockedProperty } from '../hotel-property-context';
import { hotelPropertySelectionInput as selection } from '../hotel-property-scope';
import { capabilityProcedure, router } from '../trpc';

const label = z.string().trim().min(1).max(100);
const conflict = () =>
  new TRPCError({ code: 'CONFLICT', message: 'That reference or booking is already assigned.' });
const display = {
  id: true,
  name: true,
  commissionBps: true,
  active: true,
  expiresAt: true,
  createdAt: true,
} as const;
function partnerRouter(kind: 'CHANNEL' | 'AGENT') {
  const capability = kind === 'CHANNEL' ? 'hotel:channels' : 'hotel:agents';
  const access = capabilityProcedure(capability);
  return router({
    list: access.input(selection).query(async ({ ctx, input }) => {
      const p = await currentProperty(ctx, input.branchId, capability);
      const where = { organizationId: p.organizationId, branchId: p.branchId };
      const partners = await ctx.db.hotelPartner.findMany({
        where: { ...where, kind },
        select: display,
        orderBy: { name: 'asc' },
      });
      const rows = await ctx.db.hotelReferral.findMany({
        where: { ...where, partner: { kind } },
        orderBy: { createdAt: 'desc' },
        take: 200,
        select: {
          id: true,
          partnerId: true,
          reference: true,
          commissionBps: true,
          reservation: {
            select: {
              status: true,
              confirmationNumber: true,
              currency: true,
              folio: {
                select: {
                  entries: { where, select: { kind: true, netMinor: true, reversesEntryId: true } },
                },
              },
            },
          },
        },
      });
      const day = businessDate(p);
      const stock =
        kind === 'CHANNEL' && hasModule(ctx.entitlements, 'hotel-reservations')
          ? await sellableInventory(ctx.db, where, day, followingDay(day))
          : [];
      return {
        partners,
        stock,
        day,
        referrals: rows.map(({ reservation: r, ...ref }) => ({
          ...ref,
          status: r.status,
          confirmation: r.confirmationNumber,
          currency: r.currency,
          earned:
            r.status === 'CHECKED_OUT'
              ? commissionMinor(r.folio?.entries ?? [], ref.commissionBps)
              : BigInt(0),
        })),
      };
    }),
    register: access
      .meta(refuseSupportSession)
      .input(selection.extend({ name: label, commissionBps: z.number().int().min(0).max(10000) }))
      .mutation(({ ctx, input }) =>
        withLockedProperty(
          ctx,
          input.branchId,
          async (tx, p) => {
            const { branchId, organizationId } = p;
            const where = { organizationId, branchId, kind, name: input.name };
            if (await tx.db.hotelPartner.findFirst({ where }))
              throw new TRPCError({ code: 'CONFLICT', message: 'Use a unique account name.' });
            const { id } = await tx.db.hotelPartner.create({
              data: {
                ...where,
                commissionBps: input.commissionBps,
                createdById: ctx.session!.user.id,
              },
            });
            recordHotelAudit(ctx, {
              entity: { type: 'HotelPartner', id },
              operation: 'CREATE',
              action: 'hotel.partner.register',
              metadata: { branchId, kind },
            });
            return { id };
          },
          capability
        )
      ),
    deactivate: access
      .meta(refuseSupportSession)
      .input(selection.extend({ id: label }))
      .mutation(({ ctx, input }) =>
        withLockedProperty(
          ctx,
          input.branchId,
          async (tx, p) => {
            const { branchId, organizationId } = p;
            const row = await tx.db.hotelPartner.updateMany({
              where: { organizationId, branchId, kind, id: input.id, active: true },
              data: { active: false },
            });
            if (!row.count) throw new TRPCError({ code: 'NOT_FOUND' });
            recordHotelAudit(ctx, {
              entity: { type: 'HotelPartner', id: input.id },
              action: 'hotel.partner.deactivate',
              metadata: { branchId, kind },
            });
          },
          capability
        )
      ),
    refer: access
      .input(selection.extend({ partnerId: label, confirmation: label, reference: label }))
      .mutation(({ ctx, input }) =>
        withLockedProperty(
          ctx,
          input.branchId,
          async (tx, p) => {
            if (!hasModule(tx.entitlements, 'hotel-reservations'))
              throw new TRPCError({ code: 'FORBIDDEN' });
            const { branchId, organizationId } = p;
            const scope = { branchId, organizationId };
            const partner = await tx.db.hotelPartner.findFirst({
              where: { ...scope, id: input.partnerId, kind, active: true },
            });
            const booking = await tx.db.hotelReservation.findFirst({
              where: {
                ...scope,
                confirmationNumber: input.confirmation,
                status: { in: ['HOLD', 'CONFIRMED', 'CHECKED_IN'] },
              },
            });
            if (!partner || !booking)
              throw new TRPCError({
                code: 'NOT_FOUND',
                message: 'Choose an active account and a current booking.',
              });
            const where = {
              ...scope,
              reservationId: booking.id,
              partnerId: partner.id,
              reference: input.reference,
            };
            const existing = await tx.db.hotelReferral.findFirst({
              where: {
                ...scope,
                OR: [
                  { reservationId: booking.id },
                  { partnerId: partner.id, reference: input.reference },
                ],
              },
            });
            if (existing) {
              if (
                existing.partnerId === partner.id &&
                existing.reference === input.reference &&
                existing.reservationId === booking.id
              )
                return { id: existing.id };
              throw conflict();
            }
            const { id } = await tx.db.hotelReferral.create({
              data: {
                ...where,
                commissionBps: partner.commissionBps,
                createdById: ctx.session!.user.id,
              },
            });
            recordHotelAudit(ctx, {
              entity: { type: 'HotelReferral', id },
              operation: 'CREATE',
              action: 'hotel.partner.refer',
              metadata: { branchId, kind },
            });
            return { id };
          },
          capability
        )
      ),
  });
}
export const hotelChannelsRouter = partnerRouter('CHANNEL');
export const hotelAgentsRouter = partnerRouter('AGENT');
const api = capabilityProcedure('hotel:api-admin');
export const hotelApiRouter = router({
  list: api.input(selection).query(async ({ ctx, input }) => {
    const p = await currentProperty(ctx, input.branchId, 'hotel:api-admin');
    const where = { organizationId: p.organizationId, branchId: p.branchId };
    const keys = await ctx.db.hotelPartner.findMany({
      where: { ...where, kind: 'API' },
      select: display,
      orderBy: { createdAt: 'desc' },
    });
    return { keys, day: businessDate(p) };
  }),
  issue: api
    .meta(refuseSupportSession)
    .input(selection.extend({ name: label }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { organizationId, branchId } = p;
          const scope = { organizationId, branchId, kind: 'API', name: input.name };
          if (await tx.db.hotelPartner.findFirst({ where: scope }))
            throw new TRPCError({ code: 'CONFLICT', message: 'Choose a unique key name.' });
          const token = 'hotel_' + randomBytes(32).toString('base64url');
          const { id } = await tx.db.hotelPartner.create({
            data: {
              ...scope,
              keyHash: partnerDigest(token),
              expiresAt: new Date(Date.now() + 90 * 86400000),
              createdById: ctx.session!.user.id,
            },
          });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelPartner', id },
            operation: 'CREATE',
            action: 'hotel.api.issue',
            metadata: { branchId },
          });
          return { token };
        },
        'hotel:api-admin'
      )
    ),
  revoke: api
    .meta(refuseSupportSession)
    .input(selection.extend({ id: label }))
    .mutation(({ ctx, input }) =>
      withLockedProperty(
        ctx,
        input.branchId,
        async (tx, p) => {
          const { organizationId, branchId } = p;
          const row = await tx.db.hotelPartner.updateMany({
            where: { organizationId, branchId, kind: 'API', id: input.id, active: true },
            data: { active: false, keyHash: null },
          });
          if (!row.count) throw new TRPCError({ code: 'NOT_FOUND' });
          recordHotelAudit(ctx, {
            entity: { type: 'HotelPartner', id: input.id },
            action: 'hotel.api.revoke',
            metadata: { branchId },
          });
        },
        'hotel:api-admin'
      )
    ),
  journal: api.input(selection.extend({ day: z.iso.date() })).query(async ({ ctx, input }) => {
    const p = await currentProperty(ctx, input.branchId, 'hotel:api-admin');
    if (!hasModule(ctx.entitlements, 'hotel-reports')) throw new TRPCError({ code: 'FORBIDDEN' });
    await currentProperty(ctx, input.branchId, 'hotel:reports-financial');
    const where = { organizationId: p.organizationId, branchId: p.branchId };
    const rows = await ctx.db.financeJournalEntry.findMany({
      where: {
        ...where,
        sourceKind: { in: ['HOTEL_FOLIO', 'HOTEL_PAYMENT', 'HOTEL_EVENT'] },
        occurredAt: { gte: new Date(input.day), lt: new Date(followingDay(input.day)) },
      },
      orderBy: [{ occurredAt: 'asc' }, { id: 'asc' }],
      select: {
        id: true,
        occurredAt: true,
        sourceKind: true,
        currency: true,
        lines: { where, select: { accountCode: true, side: true, amountMinor: true } },
      },
    });
    return rows.flatMap(({ lines, ...entry }) => lines.map((line) => ({ ...entry, ...line })));
  }),
});
export const hotelCentralRouter = router({
  search: capabilityProcedure('hotel:reservations')
    .input(
      z.object({ branchIds: z.array(label).min(1).max(25), from: z.iso.date(), to: z.iso.date() })
    )
    .query(async ({ ctx, input }) => {
      if (!hasModule(ctx.entitlements, 'hotel-reservations'))
        throw new TRPCError({ code: 'FORBIDDEN' });
      const span = stayNightCount(input.from, input.to);
      if (span < 1 || span > 31)
        throw new TRPCError({ code: 'BAD_REQUEST', message: 'Search between one and 31 nights.' });
      const result = [];
      for (const branchId of new Set(input.branchIds)) {
        const p = await currentProperty(ctx, branchId, 'hotel:reservations');
        const where = { organizationId: p.organizationId, branchId };
        const stock = await sellableInventory(ctx.db, where, input.from, input.to);
        const pickup = await ctx.db.hotelReservation.count({
          where: {
            ...where,
            arrivalDate: { gte: new Date(input.from), lt: new Date(input.to) },
            status: { in: ['CONFIRMED', 'CHECKED_IN'] },
            createdAt: { gte: new Date(Date.now() - 86400000) },
          },
        });
        result.push({ name: p.name, branchId, stock, pickup });
      }
      return result;
    }),
});
