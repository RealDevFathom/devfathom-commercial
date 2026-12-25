import 'server-only';
import { createHash, randomBytes } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { HotelProperty, Prisma } from '@/generated/prisma/client';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { isSharedHost } from '@/lib/tenancy/host-routing';
import { tenantInviteOrigin } from '@/lib/tenancy/invite-url';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import { currentProperty, withLockedProperty } from './hotel-property-context';
import { hotelPropertySelectionInput } from './hotel-property-scope';
import { bookingPolicy, stayConfiguration, stayId, stayScope } from './hotel-stays';
import { capabilityProcedure } from './trpc';

const channels = capabilityProcedure('hotel:channels');
const reservations = capabilityProcedure('hotel:reservations');

// Prefer the verified tenant domain, including when staff use the shared app.
// A shared sign-in host cannot resolve an anonymous property.
async function bookingOrigin(db: ScopedDb, organizationId: string) {
  const origin = await tenantInviteOrigin(db, organizationId);
  if (!origin) return null;
  const { hostname, port } = new URL(origin);
  // A local reverse proxy may serve the application on a nonstandard port.
  if (isSharedHost(hostname) || (hostname.endsWith('.localhost') && !port)) return null;
  return origin;
}

export function privateDigest(value: string) {
  return createHash('sha256').update(value).digest('hex');
}

export function linkExpiry(departureDate: Date) {
  // Cover checkout in any time zone but rotate long-lived links after 90 days.
  return new Date(Math.min(Date.now() + 90 * 86400000, departureDate.getTime() + 2 * 86400000));
}

function requireChannels(enabled: boolean) {
  if (!enabled)
    throw new TRPCError({ code: 'FORBIDDEN', message: 'Direct booking is unavailable.' });
}

async function activeRates(db: Prisma.TransactionClient, property: HotelProperty) {
  const rates = await db.hotelRatePlan.findMany({
    where: { ...stayScope(property), active: true, roomType: { active: true } },
    select: { id: true, name: true, roomType: { select: { name: true } } },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
  });
  return rates.map((rate) => ({ id: rate.id, name: rate.name, roomTypeName: rate.roomType.name }));
}

export const directBooking = channels
  .input(hotelPropertySelectionInput.strict())
  .query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, 'hotel:channels');
    requireChannels(stayConfiguration(ctx, property, 'hotel:reservations').features.channels);
    const rates = await activeRates(ctx.db, property);
    return {
      enabled: Boolean(property.bookingPublishedById),
      origin: await bookingOrigin(ctx.db, property.organizationId),
      slug: property.bookingEngineSlug,
      rates,
      ratePlanIds: rates
        .filter((rate) => property.bookingRatePlanIds.includes(rate.id))
        .map((rate) => rate.id),
    };
  });

export const setDirectBooking = channels
  .meta(refuseSupportSession)
  .input(
    hotelPropertySelectionInput
      .extend({
        enabled: z.boolean(),
        ratePlanIds: z.array(z.string().min(1).max(191)).max(50).optional(),
      })
      .strict()
  )
  .mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        requireChannels(stayConfiguration(tx, property, 'hotel:reservations').features.channels);
        const ids = input.enabled ? [...new Set(input.ratePlanIds)] : [];
        if (input.enabled) {
          bookingPolicy(tx, property);
          const rates = await activeRates(tx.db, property);
          if (!ids.length || ids.some((id) => !rates.some((rate) => rate.id === id))) {
            throw new TRPCError({
              code: 'BAD_REQUEST',
              message: 'Select at least one active rate to publish.',
            });
          }
        }
        await tx.db.hotelProperty.update({
          where: stayScope(property),
          data: {
            bookingPublishedById: input.enabled ? ctx.session!.user.id : null,
            bookingRatePlanIds: ids,
          },
        });
        recordHotelAudit(ctx, {
          entity: { type: 'HotelProperty', id: property.branchId },
          action: 'hotel.property.directBooking',
          operation: 'UPDATE',
          before: {
            published: Boolean(property.bookingPublishedById),
            rates: property.bookingRatePlanIds,
          },
          after: { published: input.enabled, rates: ids },
        });
        return { enabled: input.enabled, slug: property.bookingEngineSlug };
      },
      'hotel:channels'
    )
  );

export const guestLink = reservations
  .meta(refuseSupportSession)
  .input(stayId)
  .mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        requireChannels(bookingPolicy(tx, property).features.channels);
        if (!property.bookingPublishedById)
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Publish direct booking in Channels before creating guest links.',
          });
        const where = { ...stayScope(property), id: input.id };
        const stay = await tx.db.hotelReservation.findFirst({
          where,
          select: { status: true, holdExpiresAt: true, departureDate: true },
        });
        if (
          !stay ||
          !['HOLD', 'CONFIRMED', 'CHECKED_IN'].includes(stay.status) ||
          (stay.status === 'HOLD' && (!stay.holdExpiresAt || stay.holdExpiresAt <= new Date())) ||
          linkExpiry(stay.departureDate) <= new Date()
        )
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Only active reservations can have a guest link.',
          });
        const token = randomBytes(32).toString('hex');
        const expiresAt = linkExpiry(stay.departureDate);
        await tx.db.hotelReservation.update({
          where,
          data: {
            version: { increment: 1 },
            guestTokenHash: privateDigest(token),
            guestTokenExpiresAt: expiresAt,
          },
        });
        recordHotelAudit(ctx, {
          entity: { type: 'HotelReservation', id: input.id },
          action: 'hotel.reservation.issueGuestLink',
          operation: 'UPDATE',
          metadata: { branchId: property.branchId },
        });
        return {
          origin: await bookingOrigin(ctx.db, property.organizationId),
          path: '/book/' + property.bookingEngineSlug + '/stay#token=' + token,
          expiresAt,
        };
      },
      'hotel:reservations'
    )
  );

export const revokeGuestLink = reservations
  .meta(refuseSupportSession)
  .input(stayId)
  .mutation(({ ctx, input }) =>
    withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        // Permit revocation even if publishing was disabled or the package changed.
        stayConfiguration(tx, property, 'hotel:reservations');
        const where = { ...stayScope(property), id: input.id };
        const result = await tx.db.hotelReservation.updateMany({
          where: { ...where, guestTokenHash: { not: null } },
          data: { version: { increment: 1 }, guestTokenHash: null, guestTokenExpiresAt: null },
        });
        if (!result.count) {
          // A retry must not write to a terminal reservation or audit a second revocation.
          const cleared = await tx.db.hotelReservation.findFirst({
            where: { ...where, guestTokenHash: null },
            select: { id: true },
          });
          if (!cleared) throw new TRPCError({ code: 'NOT_FOUND' });
          return { revoked: true };
        }
        recordHotelAudit(ctx, {
          entity: { type: 'HotelReservation', id: input.id },
          action: 'hotel.reservation.revokeGuestLink',
          operation: 'UPDATE',
          metadata: { branchId: property.branchId },
        });
        return { revoked: true };
      },
      'hotel:reservations'
    )
  );
