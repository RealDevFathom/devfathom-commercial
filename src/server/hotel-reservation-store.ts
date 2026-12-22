import 'server-only';

import { TRPCError } from '@trpc/server';
import { mealPlanSnapshot } from '@/lib/hotel/meal-plans';
import { availableStayUnits, expireHolds } from './hotel-stay-units';
import { randomUUID } from 'node:crypto';

import { Prisma } from '@/generated/prisma/client';
import { calculateFolioBalance } from '@/lib/hotel/folios';
import type { FolioEvidence } from '@/lib/hotel/folio-security';
import {
  confirmationNumber,
  folioNumberFor,
  INVENTORY_CONSUMING_STATUSES,
  type AvailabilityFacts,
  type ReservationQuoteRequest,
} from '@/lib/hotel/reservations';
import type { FolioReadScope, HotelFolioReadStore } from './hotel-folio-read-service';
import { priceStay, type PricedStay, type RateQuoteDb } from './hotel-rate-quote';
import type {
  HotelReservationStore,
  ReservationCreated,
  ReservationRoomType,
} from './hotel-reservation-service';

export type ReservationDb = RateQuoteDb;

export type ReservationRow = {
  id: string;
  confirmationNumber: string;
  status: string;
  source: string;
  arrivalDate: Date;
  departureDate: Date;
  adults: number;
  children: number;
  currency: string;
  version: number;
  firstName: string;
  lastName: string;
};

const dateOnly = (value: Date) => value.toISOString().slice(0, 10);
const consuming = Prisma.join(INVENTORY_CONSUMING_STATUSES.map((status) => Prisma.sql`${status}`));

/** Room supply, consuming stay units and live blocks overlapping `[arrival, departure)`. */
export async function loadAvailabilityFacts(
  db: ReservationDb,
  scope: FolioReadScope,
  arrivalDate: string,
  departureDate: string
): Promise<AvailabilityFacts> {
  // Sequential on purpose: inside a transaction every query shares one connection.
  const rooms = await db.$queryRaw<{ id: string; roomTypeId: string; units: number }[]>(Prisma.sql`
      SELECT r.id, r."roomTypeId",
        CASE WHEN r."inventoryKind" = 'BED' THEN (
          SELECT count(*)::int FROM hotel_beds b
          WHERE b."organizationId" = r."organizationId" AND b."branchId" = r."branchId"
            AND b."roomId" = r.id AND b.active = true AND b.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE')
        ) ELSE 1 END AS units
      FROM hotel_rooms r
      WHERE r."organizationId" = ${scope.organizationId}
        AND r."branchId" = ${scope.branchId}
        AND r.active = true AND r.status NOT IN ('OUT_OF_ORDER','OUT_OF_SERVICE')`);
  const units = await db.$queryRaw<
    { roomTypeId: string; arrivalDate: Date; departureDate: Date; quantity: number }[]
  >(Prisma.sql`
      -- Several disjoint slots can intersect the same night's window. Each
      -- physical unit reduces that night's sellable supply only once.
      SELECT room."roomTypeId", day.d::date AS "arrivalDate", day.d::date+1 AS "departureDate",
        count(DISTINCT (r."roomId", r."bedId"))::int AS quantity
      FROM hotel_reservations r
      JOIN hotel_rooms room ON room."organizationId"=r."organizationId" AND room."branchId"=r."branchId" AND room.id=r."roomId"
      JOIN hotel_properties p ON p."organizationId"=r."organizationId" AND p."branchId"=r."branchId"
      CROSS JOIN generate_series(${arrivalDate}::date::timestamp,(${departureDate}::date-1)::timestamp,interval '1 day') AS day(d)
      WHERE r."organizationId" = ${scope.organizationId} AND r."branchId" = ${scope.branchId}
        AND r.status::text IN (${consuming})
        AND (r.status <> 'HOLD' OR r."holdExpiresAt" > (clock_timestamp() AT TIME ZONE 'UTC'))
        AND r."inventoryEnd" > day.d::date + p."checkInTime"::time
        AND r."inventoryStart" < (day.d::date+1) + p."checkOutTime"::time
      GROUP BY room."roomTypeId",day.d`);
  const blocks = await db.$queryRaw<
    { roomId: string; startDate: Date; endDate: Date }[]
  >(Prisma.sql`
      SELECT "roomId", "startDate", "endDate"
      FROM hotel_room_blocks
      WHERE "organizationId" = ${scope.organizationId}
        AND "branchId" = ${scope.branchId}
        AND "releasedAt" IS NULL
        AND "startDate" < ${departureDate}::date
        AND "endDate" > ${arrivalDate}::date`);
  return {
    rooms: rooms.map((room) => ({ ...room, units: Number(room.units) })),
    consuming: units.map((unit) => ({
      roomTypeId: unit.roomTypeId,
      quantity: Number(unit.quantity),
      arrivalDate: dateOnly(unit.arrivalDate),
      departureDate: dateOnly(unit.departureDate),
    })),
    blocks: blocks.map((block) => ({
      roomId: block.roomId,
      startDate: dateOnly(block.startDate),
      endDate: dateOnly(block.endDate),
    })),
  };
}

/** One reservation's folio-free projection (with the primary guest's name). */
export async function readReservationRow(
  db: ReservationDb,
  scope: FolioReadScope,
  id: string
): Promise<ReservationRow | null> {
  const rows = await db.$queryRaw<ReservationRow[]>(Prisma.sql`
    SELECT r.id, r."confirmationNumber", r.status::text AS status, r.source::text AS source,
      r."arrivalDate", r."departureDate", r.adults, r.children, r.currency, r.version,
      g."firstName", g."lastName"
    FROM hotel_reservations r
    JOIN hotel_guests g
      ON g."organizationId" = r."organizationId" AND g."branchId" = r."branchId" AND g.id = r."primaryGuestId"
    WHERE r."organizationId" = ${scope.organizationId}
      AND r."branchId" = ${scope.branchId}
      AND r.id = ${id}`);
  return rows[0] ?? null;
}

/** The reservation's folio with its balance: entries net of reversals, net of payments. */
export async function readFolioEvidence(
  db: ReservationDb,
  scope: FolioReadScope,
  reservationId: string
): Promise<FolioEvidence | null> {
  const folios = await db.$queryRaw<
    { id: string; folioNumber: string; status: string; currency: string }[]
  >(
    Prisma.sql`
      SELECT id, "folioNumber", status::text AS status, currency
      FROM hotel_folios
      WHERE "organizationId" = ${scope.organizationId}
        AND "branchId" = ${scope.branchId}
        AND "reservationId" = ${reservationId}`
  );
  const folio = folios[0];
  if (!folio) return null;
  const entries = await db.$queryRaw<
    { grossMinor: bigint; currency: string; reversesEntryId: string | null }[]
  >(Prisma.sql`
      SELECT "grossMinor", currency, "reversesEntryId"
      FROM hotel_folio_entries
      WHERE "organizationId" = ${scope.organizationId}
        AND "branchId" = ${scope.branchId}
        AND "folioId" = ${folio.id}`);
  const payments = await db.$queryRaw<
    { amountMinor: bigint; currency: string; direction: 'COLLECTION' | 'REFUND' }[]
  >(Prisma.sql`
      SELECT "amountMinor", currency, direction::text AS direction
      FROM hotel_folio_payments
      WHERE "organizationId" = ${scope.organizationId}
        AND "branchId" = ${scope.branchId}
        AND "folioId" = ${folio.id}`);
  return { ...folio, balanceMinor: calculateFolioBalance(folio.currency, entries, payments) };
}

export function createPrismaFolioReadStore(db: ReservationDb): HotelFolioReadStore {
  return {
    readReservation: (scope, id) => readReservationRow(db, scope, id),
    readFolio: (scope, reservationId) => readFolioEvidence(db, scope, reservationId),
  };
}

/** Must be given the transaction client of a `withLockedProperty` callback. */
export function createPrismaReservationStore(db: ReservationDb): HotelReservationStore {
  return {
    async findReplay(scope, operation, key) {
      const rows = await db.$queryRaw<{ requestHash: string; response: unknown }[]>(Prisma.sql`
        SELECT "requestHash", response
        FROM hotel_operation_idempotency_keys
        WHERE "organizationId" = ${scope.organizationId}
          AND "branchId" = ${scope.branchId}
          AND scope = ${operation}
          AND key = ${key}`);
      return rows[0] ?? null;
    },

    /** Share-locked so the type's limits and active flag cannot change under the booking. */
    async roomType(scope, roomTypeId) {
      const rows = await db.$queryRaw<ReservationRoomType[]>(Prisma.sql`
        SELECT active, "maxAdults", "maxChildren", "inventoryKind"::text AS "inventoryKind"
        FROM hotel_room_types
        WHERE "organizationId" = ${scope.organizationId}
          AND "branchId" = ${scope.branchId}
          AND id = ${roomTypeId}
        FOR SHARE`);
      return rows[0] ?? null;
    },

    priceStay: (scope, request) => priceStay(db, scope, request, { lock: true }),

    availability: (scope, input) => availableStayUnits(db, scope, input),

    async insertReservation(scope, actorId, input, priced, unit, groupId) {
      await expireHolds(db, scope);
      const sequence = await db.$queryRaw<{ n: number }[]>(Prisma.sql`
        INSERT INTO hotel_confirmation_sequences (id, "organizationId", "branchId", "nextNumber")
        VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.branchId}, 2)
        ON CONFLICT ("organizationId", "branchId")
        DO UPDATE SET "nextNumber" = hotel_confirmation_sequences."nextNumber" + 1,
                      "updatedAt" = CURRENT_TIMESTAMP
        RETURNING "nextNumber" - 1 AS n`);
      const confirmation = confirmationNumber(
        Number(input.arrivalDate.slice(0, 4)),
        Number(sequence[0].n)
      );
      const folioNumber = folioNumberFor(confirmation);
      const group = (input.quantity ?? 1) > 1 ? (groupId ?? confirmation) : null;
      const guestId = input.guest.id ?? randomUUID();
      const reservationId = randomUUID();
      const folioId = randomUUID();
      if (input.guest.id) {
        const existing = await db.$queryRaw<{ id: string }[]>(Prisma.sql`
          SELECT id FROM hotel_guests WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId}
          AND id=${guestId} AND "firstName"=${input.guest.firstName} AND "lastName"=${input.guest.lastName}`);
        if (!existing.length)
          throw new TRPCError({ code: 'NOT_FOUND', message: 'Select the returning guest again.' });
      } else
        await db.$queryRaw(Prisma.sql`
        INSERT INTO hotel_guests (id, "organizationId", "branchId", "firstName", "lastName", email, phone)
        VALUES (${guestId}, ${scope.organizationId}, ${scope.branchId}, ${input.guest.firstName},
          ${input.guest.lastName}, ${input.guest.email ?? null}, ${input.guest.phone ?? null})
        RETURNING id`);
      await db.$queryRaw(Prisma.sql`
        INSERT INTO hotel_reservations
          (id, "organizationId", "branchId", "confirmationNumber", status, source, "primaryGuestId",
           "arrivalDate", "departureDate", adults, children, "specialRequests", currency, "createdById",
           "roomId","bedId","slotStart","slotEnd",gender,"groupId")
        VALUES (${reservationId}, ${scope.organizationId}, ${scope.branchId}, ${confirmation},
          'HOLD'::"HotelReservationStatus", ${input.source}::"HotelReservationSource", ${guestId},
          ${input.arrivalDate}::date, ${input.departureDate}::date, ${input.adults}, ${input.children},
          ${input.specialRequests ?? null}, ${priced.currency}, ${actorId},
          ${unit.roomId},${unit.bedId},${input.slotStart ?? null},${input.slotEnd ?? null},${input.gender ?? null},${group})
        RETURNING id`);
      await appendPricedUnit(db, scope, reservationId, input, priced);
      await db.$queryRaw(Prisma.sql`
        INSERT INTO hotel_folios (id, "organizationId", "branchId", "reservationId", "folioNumber", currency)
        VALUES (${folioId}, ${scope.organizationId}, ${scope.branchId}, ${reservationId}, ${folioNumber},
          ${priced.currency})
        RETURNING id`);

      return {
        id: reservationId,
        guestId,
        groupId: group,
        confirmationNumber: confirmation,
        status: 'HOLD',
        folioId,
        folioNumber,
      };
    },

    async saveReplay(scope, operation, key, requestHash, result: ReservationCreated) {
      await db.$queryRaw(Prisma.sql`
        INSERT INTO hotel_operation_idempotency_keys
          (id, "organizationId", "branchId", scope, key, "requestHash", "resultType", "resultId", response)
        VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.branchId}, ${operation}, ${key},
          ${requestHash}, 'HotelReservation', ${result.id}, ${JSON.stringify(result)}::jsonb)
        RETURNING id`);
    },
  };
}

/** Extensions are a new priced segment. The original rate and meal snapshots never change. */
export async function appendPricedUnit(
  db: ReservationDb,
  scope: FolioReadScope,
  reservationId: string,
  input: Pick<ReservationQuoteRequest, 'arrivalDate' | 'departureDate' | 'adults' | 'children'>,
  priced: PricedStay
) {
  let snapshot = null;
  if (priced.mealPlanId && priced.billingCycle !== 'SLOT') {
    const [meal] = await db.$queryRaw<
      { id: string; code: string; name: string; nameUr: string | null; meals: unknown }[]
    >(Prisma.sql`
    SELECT id,code,name,"nameUr",meals FROM hotel_meal_plans
    WHERE "organizationId"=${scope.organizationId} AND "branchId"=${scope.branchId} AND id=${priced.mealPlanId} AND active
    FOR SHARE`);
    if (!meal)
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'The meal plan on this rate is no longer available.',
      });
    snapshot = mealPlanSnapshot(meal);
  }
  const nightlyRates = priced.nights.map((night) => ({
    date: night.date,
    netMinor: night.netMinor.toString(),
    taxMinor: night.taxMinor.toString(),
    totalMinor: night.totalMinor.toString(),
  }));

  await db.$queryRaw(Prisma.sql`
        INSERT INTO hotel_reservation_stay_units
          (id, "organizationId", "branchId", "reservationId", "roomTypeId", "ratePlanId", quantity,
           adults, children, "arrivalDate", "departureDate", "netMinor", "taxMinor", "totalMinor",
           "taxBasisPoints", "nightlyRates", currency, "mealSnapshot")
        VALUES (${randomUUID()}, ${scope.organizationId}, ${scope.branchId}, ${reservationId},
          ${priced.roomTypeId}, ${priced.ratePlanId}, 1, ${input.adults}, ${input.children},
          ${input.arrivalDate}::date, ${input.departureDate}::date, ${priced.netMinor},
          ${priced.taxMinor}, ${priced.totalMinor}, ${priced.taxBasisPoints},
          ${JSON.stringify(nightlyRates)}::jsonb, ${priced.currency}, ${snapshot ? JSON.stringify(snapshot) : null}::jsonb)
        RETURNING id`);
  // A price a booking has snapshotted is "used": the immutability trigger
  // then refuses to change or delete it even if it is ever unpublished.
  if (priced.priceIds.length > 0) {
    await db.$queryRaw(Prisma.sql`
          UPDATE hotel_rate_plan_prices
          SET "usedAt" = CURRENT_TIMESTAMP
          WHERE "organizationId" = ${scope.organizationId}
            AND "branchId" = ${scope.branchId}
            AND id IN (${Prisma.join(priced.priceIds)})
            AND "usedAt" IS NULL
          RETURNING id`);
  }
}
