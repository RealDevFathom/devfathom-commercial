import 'server-only';

import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { HotelProperty } from '@/generated/prisma/client';
import { can, subjectFromSession } from '@/lib/abac';
import { resolvePlatformOrganizationEntitlements } from '@/lib/entitlements';
import { reservationQuoteInput, reservationCreateInput } from '@/lib/hotel/reservations';
import type { TenantOrganization } from '@/lib/tenancy/host';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { recordAudit } from './audit';
import { assertSettled, iso } from './hotel-accounting';
import { linkExpiry, privateDigest } from './hotel-guest-links';
import { requireHotelAssignment } from './hotel-property-scope';
import {
  createReservation,
  quoteReservation,
  RESERVATION_CREATE_OPERATION,
} from './hotel-reservation-service';
import { createPrismaReservationStore } from './hotel-reservation-store';
import { bookingPolicy, stayScope } from './hotel-stays';

const secret = z.string().regex(/^[0-9a-f]{64}$/);
const { arrivalDate, departureDate, ratePlanId, slotStart, slotEnd, gender, adults, children } =
  reservationQuoteInput.shape;
const selection = z.strictObject({
  arrivalDate,
  departureDate,
  ratePlanId,
  slotStart,
  slotEnd,
  gender,
  adults,
  children,
});
const contact = reservationCreateInput.shape.guest
  .omit({ id: true })
  .extend({ email: z.email().max(254) });

export const publicBookingAction = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('property') }),
  z.strictObject({ action: z.literal('quote'), selection }),
  z.strictObject({
    action: z.literal('hold'),
    selection,
    guest: contact,
    token: secret,
    quoteId: secret,
  }),
  z.strictObject({ action: z.enum(['stay', 'confirm', 'cancel']), token: secret }),
]);

export type PublicBookingAction = z.infer<typeof publicBookingAction>;

function unavailable(): never {
  throw new TRPCError({ code: 'NOT_FOUND' });
}
function conflict(): never {
  throw new TRPCError({ code: 'CONFLICT' });
}

const anonymousActor = 'hotel-direct-booking';

async function logChange(
  db: ScopedDb,
  property: HotelProperty,
  id: string,
  action: 'hold' | 'confirm' | 'cancel'
) {
  await recordAudit(
    {
      organizationId: property.organizationId,
      actorType: 'ANONYMOUS',
      source: 'REST_API',
      category: 'HOTEL',
      operation: action === 'hold' ? 'CREATE' : 'UPDATE',
      action: 'hotel.direct.' + action,
      targetType: 'HotelReservation',
      targetId: id,
      metadata: { branchId: property.branchId },
    },
    db
  );
}

// Hold, confirmation and cancellation are serialized under one property lock.
// No guest names, contacts, room numbers, raw database rows or folios leave here.
async function guestStay(
  db: ScopedDb,
  property: HotelProperty,
  token: string,
  action: 'stay' | 'confirm' | 'cancel',
  businessDate: string
) {
  const scope = stayScope(property);
  const where = {
    ...scope,
    guestTokenHash: privateDigest(token),
    guestTokenExpiresAt: { gt: new Date() },
  };
  const stay = await db.hotelReservation.findFirst({
    where,
    select: {
      id: true,
      confirmationNumber: true,
      status: true,
      arrivalDate: true,
      departureDate: true,
      slotStart: true,
      slotEnd: true,
      adults: true,
      children: true,
      currency: true,
      holdExpiresAt: true,
      guestTokenExpiresAt: true,
      stayUnits: {
        select: {
          totalMinor: true,
          taxMinor: true,
          ratePlan: { select: { name: true, roomType: { select: { name: true } } } },
        },
      },
    },
  });
  if (
    !stay ||
    !stay.stayUnits.length ||
    !['HOLD', 'CONFIRMED', 'CHECKED_IN', 'CANCELLED'].includes(stay.status)
  )
    unavailable();
  const expired =
    stay.status === 'HOLD' && (!stay.holdExpiresAt || stay.holdExpiresAt <= new Date());
  let status = stay.status;
  if (action === 'confirm' && status !== 'CONFIRMED') {
    if (status !== 'HOLD' || expired || iso(stay.arrivalDate) < businessDate) conflict();
    status = 'CONFIRMED';
  }
  if (action === 'cancel' && status !== 'CANCELLED') {
    if (!['HOLD', 'CONFIRMED'].includes(status) || expired || iso(stay.arrivalDate) < businessDate)
      conflict();
    await assertSettled(db, { ...scope, actorId: anonymousActor }, stay.id);
    await db.hotelFolio.updateMany({
      where: { ...scope, reservationId: stay.id, status: 'OPEN' },
      data: { status: 'CLOSED', version: { increment: 1 } },
    });
    status = 'CANCELLED';
  }
  if (action !== 'stay' && status !== stay.status) {
    await db.hotelReservation.update({
      where: { ...scope, id: stay.id },
      data: { status, version: { increment: 1 } },
    });
    await logChange(db, property, stay.id, action);
  }
  const rate = stay.stayUnits[0].ratePlan;
  return {
    kind: 'stay' as const,
    name: property.name,
    city: property.city,
    addressLine: property.addressLine,
    checkInTime: property.checkInTime,
    checkOutTime: property.checkOutTime,
    timezone: property.timezone,
    confirmationNumber: stay.confirmationNumber,
    status: expired ? ('EXPIRED' as const) : status,
    arrivalDate: iso(stay.arrivalDate),
    departureDate: iso(stay.departureDate),
    slotStart: stay.slotStart,
    slotEnd: stay.slotEnd,
    adults: stay.adults,
    children: stay.children,
    roomTypeName: rate.roomType.name,
    rateName: rate.name,
    holdExpiresAt: status === 'HOLD' ? stay.holdExpiresAt?.toISOString() : null,
    expiresAt: stay.guestTokenExpiresAt!.toISOString(),
    currency: stay.currency,
    totalMinor: stay.stayUnits.reduce((n, u) => n + u.totalMinor, BigInt(0)).toString(),
    taxMinor: stay.stayUnits.reduce((n, u) => n + u.taxMinor, BigInt(0)).toString(),
  };
}

function propertyClock(timezone: string) {
  const now = new Date();
  return {
    today: new Intl.DateTimeFormat('sv-SE', { timeZone: timezone }).format(now),
    time: new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone,
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    }).format(now),
  };
}

/**
 * The anonymous caller never supplies a tenant, property or user ID. Discovery
 * resolves only the publishing assignment and package for this exact host/slug.
 * All guest access happens with tenant RLS, under the publication's still-live
 * assignment. Public writes are explicitly attributed to the anonymous channel.
 */
export async function publicBooking(
  organization: TenantOrganization,
  slug: string,
  input: PublicBookingAction
) {
  if (organization.vertical !== 'HOSPITALITY' || !['ACTIVE', 'GRACE'].includes(organization.status))
    unavailable();
  const organizationId = organization.id;
  const publication = await withPlatformDb(async (db) => {
    const page = await db.hotelProperty.findFirst({
      where: {
        organizationId,
        bookingEngineSlug: slug,
        active: true,
        bookingPublishedById: { not: null },
      },
      select: { branchId: true, bookingPublishedById: true },
    });
    if (!page?.bookingPublishedById) unavailable();
    return {
      branchId: page.branchId,
      publisher: page.bookingPublishedById,
      entitlements: await resolvePlatformOrganizationEntitlements(organizationId, db),
    };
  });
  const { branchId, publisher, entitlements } = publication;
  const scope = { organizationId, branchId };
  return withTenantDb(
    organizationId,
    async (db) => {
      if (['hold', 'confirm', 'cancel'].includes(input.action)) {
        await db.$queryRaw`SELECT "branchId" FROM hotel_properties WHERE "organizationId"=${organizationId}
        AND "branchId"=${branchId} FOR UPDATE`;
      }
      const property = await db.hotelProperty.findFirst({
        where: { ...scope, bookingEngineSlug: slug, bookingPublishedById: publisher, active: true },
      });
      if (!property) unavailable();
      const user = await db.user.findFirst({
        where: { organizationId, id: publisher, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
        select: { id: true, role: true, department: true, status: true },
      });
      if (
        !user ||
        !(await can(subjectFromSession(user), 'hotel:channels', undefined, { db, source: 'REST' }))
      )
        unavailable();
      await requireHotelAssignment(db, organizationId, publisher, branchId, 'hotel:channels');
      const policy = bookingPolicy({ organization, entitlements }, property);
      if (!policy.features.channels) unavailable();
      const { today, time } = propertyClock(property.timezone);
      const earliestArrival = policy.businessDate > today ? policy.businessDate : today;
      if (input.action !== 'property' && input.action !== 'quote' && input.action !== 'hold')
        return guestStay(db, property, input.token, input.action, earliestArrival);

      const rates = await db.hotelRatePlan.findMany({
        where: {
          ...scope,
          active: true,
          id: { in: property.bookingRatePlanIds.slice(0, 50) },
          billingCycle: { in: policy.billingCycles },
          roomType: { active: true, inventoryKind: { in: [...policy.inventoryKinds] } },
        },
        select: {
          id: true,
          name: true,
          minimumNights: true,
          billingCycle: true,
          roomTypeId: true,
          roomType: {
            select: {
              name: true,
              inventoryKind: true,
              bedConfig: true,
              maxAdults: true,
              maxChildren: true,
              amenities: true,
            },
          },
        },
        orderBy: [{ roomType: { sort: 'asc' } }, { name: 'asc' }, { id: 'asc' }],
      });
      if (input.action === 'property')
        return {
          kind: 'property' as const,
          name: property.name,
          city: property.city,
          addressLine: property.addressLine,
          checkInTime: property.checkInTime,
          checkOutTime: property.checkOutTime,
          timezone: property.timezone,
          earliestArrival,
          rates: rates.map(({ id, name, billingCycle, minimumNights, roomType }) => ({
            id,
            name,
            billingCycle,
            minimumNights,
            roomType,
          })),
        };

      const rate = rates.find((r) => r.id === input.selection.ratePlanId);
      if (!rate) unavailable();
      const request = reservationQuoteInput.parse({
        ...input.selection,
        branchId,
        roomTypeId: rate.roomTypeId,
      });
      if (
        request.arrivalDate < earliestArrival ||
        (request.arrivalDate === today && request.slotStart && request.slotStart < time)
      )
        conflict();
      const store = createPrismaReservationStore(db);
      const key =
        input.action === 'hold' ? 'direct:' + privateDigest('reservation:' + input.token) : null;
      const replay = key && (await store.findReplay(scope, RESERVATION_CREATE_OPERATION, key));
      if (!replay) {
        const { priced, units } = await quoteReservation(store, scope, request, policy);
        const amounts = {
          currency: priced.currency,
          netMinor: priced.netMinor.toString(),
          taxMinor: priced.taxMinor.toString(),
          totalMinor: priced.totalMinor.toString(),
        };
        const quoteId = privateDigest(JSON.stringify({ request, amounts }));
        if (input.action === 'quote')
          return { kind: 'quote' as const, available: units.length > 0, quoteId, ...amounts };
        // An earlier price can never authorize a silent change to the amount.
        if (!units.length || quoteId !== input.quoteId) conflict();
      }
      if (input.action !== 'hold' || !key) conflict();
      const created = await createReservation(
        store,
        scope,
        anonymousActor,
        { ...request, idempotencyKey: key, guest: input.guest, source: 'DIRECT' },
        policy
      );
      if (!replay) {
        await db.hotelReservation.update({
          where: { ...scope, id: created.id },
          data: {
            version: { increment: 1 },
            guestTokenHash: privateDigest(input.token),
            guestTokenExpiresAt: linkExpiry(new Date(request.departureDate)),
          },
        });
        await logChange(db, property, created.id, 'hold');
      }
      // A replay must not restore a revoked link.
      return guestStay(db, property, input.token, 'stay', earliestArrival);
    },
    { userId: publisher }
  );
}

export type BookingResponse = Awaited<ReturnType<typeof publicBooking>>;
