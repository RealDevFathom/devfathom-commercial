import { TRPCError } from '@trpc/server';

import {
  rejectClientMoney,
  reservationRequestHash,
  type ReservationQuoteRequest,
  type ReservationCreateRequest,
} from '@/lib/hotel/reservations';
import type { UnitSelection } from './hotel-stay-units';
import type { PricedStay, StayPriceRequest } from './hotel-rate-quote';

export type HotelWriteScope = { organizationId: string; branchId: string };

export const RESERVATION_CREATE_OPERATION = 'reservation.create';

export type ReservationCreated = {
  id: string;
  confirmationNumber: string;
  status: 'HOLD';
  folioId: string;
  folioNumber: string;
  guestId: string;
  groupId: string | null;
};

export type StoredReplay = { requestHash: string; response: unknown };

/** The room type's sellable state and occupancy limits, read under the property lock. */
export type ReservationRoomType = {
  active: boolean;
  maxAdults: number;
  maxChildren: number;
  inventoryKind: 'ROOM' | 'BED' | 'UNIT';
};

/**
 * The persistence port. Every method takes both tenant keys. The caller must
 * run the whole command inside one transaction that holds the property lock
 * (`withLockedProperty`), which is what makes "check availability, then
 * insert" and "look up the key, then record it" atomic per property.
 */
export interface HotelReservationStore {
  findReplay(scope: HotelWriteScope, operation: string, key: string): Promise<StoredReplay | null>;
  roomType(scope: HotelWriteScope, roomTypeId: string): Promise<ReservationRoomType | null>;
  priceStay(scope: HotelWriteScope, request: StayPriceRequest): Promise<PricedStay | null>;
  availability(scope: HotelWriteScope, input: ReservationQuoteRequest): Promise<UnitSelection[]>;
  insertReservation(
    scope: HotelWriteScope,
    actorId: string,
    input: ReservationCreateRequest,
    priced: PricedStay,
    unit: UnitSelection,
    groupId?: string
  ): Promise<ReservationCreated>;
  saveReplay(
    scope: HotelWriteScope,
    operation: string,
    key: string,
    requestHash: string,
    result: ReservationCreated
  ): Promise<void>;
}

/**
 * Create a HOLD reservation with its stay unit and open folio.
 *
 * - The idempotency key is bound to the canonical request hash: an exact
 *   replay returns the stored result without writing, and reuse of the key for
 *   a different request is a CONFLICT without writing.
 * - The party must fit the active room type's occupancy limits. A BED stay
 *   unit is one berth (quantity 1), so it takes one guest.
 * - Money comes only from the server-side rate plan prices.
 * - Availability is re-derived under the property lock; no night may be sold
 *   beyond supply.
 */
export async function createReservation(
  store: HotelReservationStore,
  scope: HotelWriteScope,
  actorId: string,
  input: ReservationCreateRequest,
  policy?: BookingPolicy
): Promise<ReservationCreated> {
  rejectClientMoney(input as unknown as Record<string, unknown>);
  if (input.branchId !== scope.branchId) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'That reservation belongs to another property.',
    });
  }
  const requestHash = reservationRequestHash(input);
  const replay = await store.findReplay(scope, RESERVATION_CREATE_OPERATION, input.idempotencyKey);
  if (replay) {
    if (replay.requestHash !== requestHash) {
      throw new TRPCError({
        code: 'CONFLICT',
        message: 'That idempotency key was already used for a different reservation.',
      });
    }
    return replay.response as ReservationCreated;
  }

  const { priced, units } = await quoteReservation(store, scope, input, policy);
  const quantity = input.quantity ?? 1;
  if (units.length < quantity) {
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Too few units of that type are available for the whole stay.',
    });
  }

  const created = await store.insertReservation(scope, actorId, input, priced, units[0]);
  // This entire block shares one transaction, idempotency key and guest contact.
  // Members retain separate confirmation numbers, check-ins and folios.
  for (let index = 1; index < quantity; index++) {
    await store.insertReservation(
      scope,
      actorId,
      { ...input, guest: { ...input.guest, id: created.guestId } },
      priced,
      units[index],
      created.confirmationNumber
    );
  }
  await store.saveReplay(
    scope,
    RESERVATION_CREATE_OPERATION,
    input.idempotencyKey,
    requestHash,
    created
  );
  return created;
}

export type BookingPolicy = {
  businessDate: string;
  inventoryKinds: readonly string[];
  billingCycles: readonly string[];
};

/** The same quote and validations apply to the preview and the locked sale. */
export async function quoteReservation(
  store: HotelReservationStore,
  scope: HotelWriteScope,
  input: ReservationQuoteRequest,
  policy?: BookingPolicy
) {
  const roomType = await store.roomType(scope, input.roomTypeId);
  if (!roomType || !roomType.active) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'That room type is not available for booking.',
    });
  }
  if (input.adults > roomType.maxAdults || input.children > roomType.maxChildren) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'The party is larger than that room type allows.',
    });
  }
  if (roomType.inventoryKind === 'BED' && input.adults + input.children > 1) {
    throw new TRPCError({ code: 'BAD_REQUEST', message: 'A bed booking holds one guest.' });
  }

  const priced = await store.priceStay(scope, {
    adults: input.adults,
    roomTypeId: input.roomTypeId,
    ratePlanId: input.ratePlanId,
    arrivalDate: input.arrivalDate,
    departureDate: input.departureDate,
  });
  if (!priced) {
    throw new TRPCError({
      code: 'NOT_FOUND',
      message: 'That rate plan is not available for this room type.',
    });
  }

  if (
    policy &&
    (input.arrivalDate < policy.businessDate || input.arrivalDate.startsWith('0000-'))
  ) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Choose an arrival on or after the open business date.',
    });
  }
  if (
    policy &&
    (!policy.inventoryKinds.includes(roomType.inventoryKind) ||
      !policy.billingCycles.includes(priced.billingCycle ?? 'NIGHTLY'))
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This room type or billing cycle is disabled for this property.',
    });
  }
  if ((priced.billingCycle === 'SLOT') !== Boolean(input.slotStart)) {
    throw new TRPCError({
      code: 'BAD_REQUEST',
      message: 'Supply a time range only for day-use rates.',
    });
  }
  const units = await store.availability(scope, input);
  return { priced, units };
}
