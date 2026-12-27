import { TRPCError } from '@trpc/server';
import { z } from 'zod';
import { captureServerEvent } from '@/lib/posthog-server';

import { Prisma } from '@/generated/prisma/client';
import { recordHotelAudit } from '@/lib/hotel/audit';
import {
  calculateAvailability,
  MAX_STAY_NIGHTS,
  reservationCreateInput,
  reservationQuoteInput,
  stayNightCount,
  stayRangeInput,
} from '@/lib/hotel/reservations';
import { issueFolioReadGrant, readReservationProjection } from '@/server/hotel-folio-read-service';
import { currentProperty, withLockedProperty } from '@/server/hotel-property-context';
import { hotelPropertySelectionInput } from '@/server/hotel-property-scope';
import { assertSettled, businessDate, iso } from '@/server/hotel-accounting';
import {
  bookingPolicy,
  changeStay,
  listStays,
  stayConfiguration,
  stayError,
  stayList,
  stayReason,
  stayScope,
  stayVersion,
} from '@/server/hotel-stays';
import {
  changeGroup,
  groupInput,
  joinWaitlist,
  waitlistQueue,
  promoteWaitlist,
  cancelWaitlist,
} from '@/server/hotel-group-bookings';
import { createReservation, quoteReservation } from '@/server/hotel-reservation-service';
import {
  createPrismaFolioReadStore,
  createPrismaReservationStore,
  loadAvailabilityFacts,
  type ReservationRow,
} from '@/server/hotel-reservation-store';
import {
  directBooking,
  setDirectBooking,
  guestLink,
  revokeGuestLink,
} from '@/server/hotel-guest-links';
import { capabilityProcedure, router } from '../trpc';

const reservations = capabilityProcedure('hotel:reservations');

const scopedId = hotelPropertySelectionInput
  .extend({ id: z.string().trim().min(1).max(191) })
  .strict();

/** Guest search is bounded: a real term (no bare wildcard), prefix match, capped rows. */
export const reservationSearchInput = hotelPropertySelectionInput
  .extend({ query: z.string().trim().min(2).max(120) })
  .strict();
export const SEARCH_LIMIT = 25;

export const availabilityInput = hotelPropertySelectionInput
  .extend({ arrivalDate: z.string(), departureDate: z.string() })
  .strict()
  .superRefine((value, context) => {
    const range = stayRangeInput.safeParse({
      arrivalDate: value.arrivalDate,
      departureDate: value.departureDate,
    });
    if (!range.success) {
      context.addIssue({
        code: 'custom',
        path: ['departureDate'],
        message: 'Choose a valid stay.',
      });
    } else if (stayNightCount(value.arrivalDate, value.departureDate) > MAX_STAY_NIGHTS) {
      context.addIssue({
        code: 'custom',
        path: ['departureDate'],
        message: `Check at most ${MAX_STAY_NIGHTS} nights at a time.`,
      });
    }
  });

/** LIKE metacharacters in user input are literals. */
function likePrefix(term: string): string {
  return `${term.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

function actorId(ctx: { session: { user?: { id?: string } } | null }): string {
  const id = ctx.session?.user?.id;
  if (!id) throw new TRPCError({ code: 'UNAUTHORIZED' });
  return id;
}

const ACCESS = 'hotel:reservations';

function endReservation(status: 'CANCELLED' | 'NO_SHOW') {
  return reservations.input(stayVersion.extend({ reason: stayReason })).mutation(({ ctx, input }) =>
    changeStay(
      ctx,
      input,
      ACCESS,
      status === 'CANCELLED' ? 'cancel' : 'noShow',
      async (tx, property, scope, stay) => {
        if (!['HOLD', 'CONFIRMED'].includes(stay.status))
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Only open bookings can be cancelled.',
          });
        if (
          status === 'NO_SHOW' &&
          (stay.status !== 'CONFIRMED' || iso(stay.arrivalDate) > businessDate(property))
        )
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'No-show is only available for confirmed arrivals due today or earlier.',
          });
        await assertSettled(tx.db, scope, stay.id);
        await tx.db.hotelFolio.updateMany({
          where: { ...stayScope(property), reservationId: stay.id, status: 'OPEN' },
          data: { status: 'CLOSED', version: { increment: 1 } },
        });
        return { status };
      }
    )
  );
}

export const hotelReservationsRouter = router({
  directBooking,
  setDirectBooking,
  guestLink,
  revokeGuestLink,
  confirmGroup: reservations
    .input(groupInput)
    .mutation(({ ctx, input }) => changeGroup(ctx, input, 'CONFIRMED')),
  cancelGroup: reservations
    .input(groupInput.extend({ reason: stayReason }))
    .mutation(({ ctx, input }) => changeGroup(ctx, input, 'CANCELLED')),
  waitlist: reservations
    .input(reservationCreateInput)
    .mutation(({ ctx, input }) => joinWaitlist(ctx, input)),
  waitlistQueue: reservations
    .input(hotelPropertySelectionInput.strict())
    .query(({ ctx, input }) => waitlistQueue(ctx, input.branchId)),
  promoteWaitlist: reservations
    .input(scopedId)
    .mutation(({ ctx, input }) => promoteWaitlist(ctx, input)),
  cancelWaitlist: reservations
    .input(scopedId.extend({ reason: stayReason }))
    .mutation(({ ctx, input }) => cancelWaitlist(ctx, input)),

  list: reservations.input(stayList).query(({ ctx, input }) => listStays(ctx, input, ACCESS)),

  options: reservations
    .input(hotelPropertySelectionInput.strict())
    .query(async ({ ctx, input }) => {
      const property = await currentProperty(ctx, input.branchId, ACCESS);
      const config = stayConfiguration(ctx, property, ACCESS);
      const scope = stayScope(property);
      const types = await ctx.db.hotelRoomType.findMany({
        where: { ...scope, active: true, inventoryKind: { in: [...config.inventoryKinds] } },
        orderBy: [{ sort: 'asc' }, { name: 'asc' }],
        select: {
          id: true,
          name: true,
          inventoryKind: true,
          maxAdults: true,
          maxChildren: true,
          ratePlans: {
            where: {
              ...scope,
              active: true,
              currency: property.currency,
              billingCycle: { in: config.billingCycles },
              prices: { some: { ...scope, published: true } },
            },
            select: {
              id: true,
              name: true,
              code: true,
              billingCycle: true,
              minimumNights: true,
              extraAdultMinor: true,
            },
            orderBy: { name: 'asc' },
          },
        },
      });
      return {
        businessDate: businessDate(property),
        currency: property.currency,
        roomTypes: types.map(({ ratePlans, ...type }) => ({ ...type, plans: ratePlans })),
      };
    }),

  guests: reservations.input(reservationSearchInput).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, ACCESS);
    stayConfiguration(ctx, property, ACCESS);
    const term = likePrefix(input.query);
    return ctx.db.$queryRaw<
      {
        id: string;
        firstName: string;
        lastName: string;
        email: string | null;
        phone: string | null;
      }[]
    >(Prisma.sql`
      SELECT id,"firstName","lastName",email,phone FROM hotel_guests
      WHERE "organizationId"=${property.organizationId} AND "branchId"=${property.branchId}
        AND ("firstName" ILIKE ${term} OR "lastName" ILIKE ${term} OR email ILIKE ${term} OR phone ILIKE ${term})
      ORDER BY "lastName","firstName",id LIMIT ${SEARCH_LIMIT}`);
  }),

  quote: reservations.input(reservationQuoteInput).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, ACCESS);
    const { priced, units } = await quoteReservation(
      createPrismaReservationStore(ctx.db),
      stayScope(property),
      input,
      bookingPolicy(ctx, property)
    ).catch(stayError);
    return {
      available: units.length,
      currency: priced.currency,
      netMinor: priced.netMinor.toString(),
      taxMinor: priced.taxMinor.toString(),
      totalMinor: priced.totalMinor.toString(),
    };
  }),

  confirm: reservations.input(stayVersion).mutation(({ ctx, input }) =>
    changeStay(ctx, input, ACCESS, 'confirm', async (tx, property, _scope, stay) => {
      const policy = bookingPolicy(tx, property);
      if (
        stay.status !== 'HOLD' ||
        !stay.holdExpiresAt ||
        stay.holdExpiresAt <= new Date() ||
        iso(stay.arrivalDate) < policy.businessDate
      )
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This hold is no longer available. Make a new reservation.',
        });
      return { status: 'CONFIRMED' };
    })
  ),
  cancel: endReservation('CANCELLED'),
  noShow: endReservation('NO_SHOW'),

  search: reservations.input(reservationSearchInput).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, 'hotel:reservations');
    stayConfiguration(ctx, property, ACCESS);
    const term = likePrefix(input.query);
    return ctx.db.$queryRaw<
      Pick<
        ReservationRow,
        | 'id'
        | 'confirmationNumber'
        | 'status'
        | 'arrivalDate'
        | 'departureDate'
        | 'firstName'
        | 'lastName'
      >[]
    >(Prisma.sql`
      SELECT r.id, r."confirmationNumber", r.status::text AS status, r."arrivalDate", r."departureDate",
        g."firstName", g."lastName"
      FROM hotel_reservations r
      JOIN hotel_guests g
        ON g."organizationId" = r."organizationId" AND g."branchId" = r."branchId" AND g.id = r."primaryGuestId"
      WHERE r."organizationId" = ${ctx.entitlements.organizationId}
        AND r."branchId" = ${property.branchId}
        AND (r."confirmationNumber" ILIKE ${term} ESCAPE '\\' OR g."lastName" ILIKE ${term} ESCAPE '\\')
      ORDER BY r."arrivalDate", r.id
      LIMIT ${SEARCH_LIMIT}`);
  }),

  /** Folio-free: no `hotel:folio` grant is issued here, so the read service never loads it. */
  get: reservations.input(scopedId).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, 'hotel:reservations');
    stayConfiguration(ctx, property, ACCESS);
    const scope = { organizationId: ctx.entitlements.organizationId, branchId: property.branchId };
    return readReservationProjection(createPrismaFolioReadStore(ctx.db), scope, input.id);
  }),

  /**
   * The projection carries guest identity and stay dates, so it is gated on
   * `hotel:reservations` like every other guest read; the folio grant is then
   * issued only after `hotel:folio` is also verified for this property. A role
   * with folio access alone (e.g. housekeeping supervision) gets neither.
   */
  getWithFolio: reservations.input(scopedId).query(async ({ ctx, input }) => {
    await currentProperty(ctx, input.branchId, 'hotel:reservations');
    const property = await currentProperty(ctx, input.branchId, 'hotel:folio');
    if (!stayConfiguration(ctx, property, ACCESS).features.folio)
      throw new TRPCError({ code: 'FORBIDDEN' });
    const scope = { organizationId: ctx.entitlements.organizationId, branchId: property.branchId };
    return readReservationProjection(
      createPrismaFolioReadStore(ctx.db),
      scope,
      input.id,
      issueFolioReadGrant(scope, new Set(['hotel:folio']))
    );
  }),

  availability: reservations.input(availabilityInput).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, 'hotel:reservations');
    const config = stayConfiguration(ctx, property, ACCESS);
    if (!config.features.availabilityDays) return [];
    const scope = { organizationId: ctx.entitlements.organizationId, branchId: property.branchId };
    const roomTypes = await ctx.db.hotelRoomType.findMany({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        active: true,
        inventoryKind: { in: [...config.inventoryKinds] },
      },
      select: { id: true },
    });
    const facts = await loadAvailabilityFacts(
      ctx.db,
      scope,
      input.arrivalDate,
      input.departureDate
    );
    const ids = new Set(roomTypes.map((type) => type.id));
    return calculateAvailability(
      { ...facts, rooms: facts.rooms.filter((room) => ids.has(room.roomTypeId)) },
      input.arrivalDate,
      input.departureDate,
      roomTypes.map((type) => type.id)
    );
  }),

  create: reservations.input(reservationCreateInput).mutation(async ({ ctx, input }) => {
    const actor = actorId(ctx);
    const reservation = await withLockedProperty(
      ctx,
      input.branchId,
      async (tx, property) => {
        const scope = {
          organizationId: tx.entitlements.organizationId,
          branchId: property.branchId,
        };
        const created = await createReservation(
          createPrismaReservationStore(tx.db),
          scope,
          actor,
          input,
          bookingPolicy(tx, property)
        ).catch(stayError);
        recordHotelAudit(ctx, {
          entity: { type: 'HotelReservation', id: created.id, label: created.confirmationNumber },
          action: 'hotel.reservation.create',
          operation: 'CREATE',
          after: {
            confirmationNumber: created.confirmationNumber,
            status: created.status,
            roomTypeId: input.roomTypeId,
            ratePlanId: input.ratePlanId,
            arrivalDate: input.arrivalDate,
            departureDate: input.departureDate,
            source: input.source,
          },
          metadata: { branchId: property.branchId },
        });
        return {
          id: created.id,
          confirmationNumber: created.confirmationNumber,
          status: created.status,
          groupId: created.groupId,
        };
      },
      'hotel:reservations'
    );
    await captureServerEvent('hotel_reservation_created', {
      reservation_id: reservation?.id,
      organization_id: ctx.entitlements.organizationId,
      branch_id: input.branchId,
      source: input.source,
      status: reservation?.status,
    });
    return reservation;
  }),
});
