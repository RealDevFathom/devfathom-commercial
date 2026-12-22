import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { applyInventoryActor } from '@/lib/hotel/inventory';
import { hotelDate, MAX_STAY_NIGHTS, stayNightCount } from '@/lib/hotel/reservations';
import { encryptionConfigured, encryptSecret } from '@/lib/secret-crypto';
import { refuseSupportSession } from '@/lib/tenancy/support-session-rule';
import {
  assertSettled,
  businessDate,
  checkoutChargeCutoff,
  iso,
  postDueCharges,
} from '@/server/hotel-accounting';
import { currentProperty } from '@/server/hotel-property-context';
import { requireHotelPropertyScope } from '@/server/hotel-property-scope';
import { priceStay } from '@/server/hotel-rate-quote';
import { appendPricedUnit } from '@/server/hotel-reservation-store';
import { availableStayUnits } from '@/server/hotel-stay-units';
import {
  bookingPolicy,
  changeStay,
  currentStay,
  listStays,
  stayConfiguration,
  stayId,
  stayList,
  stayReason,
  stayScope,
  stayVersion,
  type LockedStay,
  type StayScope,
} from '@/server/hotel-stays';
import type { HotelProperty, Prisma } from '@/generated/prisma/client';
import { capabilityProcedure, router } from '../trpc';

const DESK = 'hotel:front-desk';
const desk = capabilityProcedure(DESK);
const assignment = stayVersion.extend({
  roomId: stayId.shape.id,
  bedId: stayId.shape.id.nullish(),
});

export const identityInput = stayVersion
  .extend({
    documentType: z.enum(['CNIC', 'PASSPORT']),
    documentNumber: z.string().trim().max(30).toUpperCase(),
  })
  .refine(
    ({ documentType, documentNumber }) =>
      documentType === 'CNIC'
        ? /^(?:\d{13}|\d{5}-\d{7}-\d)$/.test(documentNumber)
        : /^[A-Z0-9]{6,15}$/.test(documentNumber),
    {
      path: ['documentNumber'],
      message: 'Use a 13-digit CNIC or a 6–15 character passport number.',
    }
  );

function assertActive(stay: LockedStay, status: 'CHECKED_IN' | 'CONFIRMED') {
  if (stay.status !== status)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The stay is not in the required state. Refresh and try again.',
    });
}

function available(db: Prisma.TransactionClient, property: HotelProperty, stay: LockedStay) {
  return availableStayUnits(db, stayScope(property), {
    roomTypeId: stay.stayUnits[0].roomTypeId,
    arrivalDate: iso(stay.arrivalDate),
    departureDate: iso(stay.departureDate),
    slotStart: stay.slotStart,
    slotEnd: stay.slotEnd,
    gender: stay.gender,
    excludeId: stay.id,
    readyOnly: true,
  });
}

async function checkUnit(
  db: Prisma.TransactionClient,
  property: HotelProperty,
  stay: LockedStay,
  input: z.infer<typeof assignment>
) {
  const units = await available(db, property, stay);
  const unit = units.find(
    (row) => row.roomId === input.roomId && row.bedId === (input.bedId ?? null)
  );
  if (!unit)
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'Choose a clean, available room or bed of the booked type.',
    });
  return { roomId: unit.roomId, bedId: unit.bedId };
}

async function turnover(db: Prisma.TransactionClient, scope: StayScope, stay: LockedStay) {
  if (!stay.roomId)
    throw new TRPCError({ code: 'CONFLICT', message: 'The stay has no assigned unit.' });
  await db.hotelHousekeepingTask.create({
    data: {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      roomId: stay.roomId,
      title: stay.bed ? 'Clean bed ' + stay.bed.label : 'Clean room after departure',
      createdById: scope.actorId,
    },
  });
}

export const hotelFrontDeskRouter = router({
  board: desk.input(stayList).query(({ ctx, input }) => listStays(ctx, input, DESK)),
  units: desk.input(stayId).query(async ({ ctx, input }) => {
    const property = await currentProperty(ctx, input.branchId, DESK);
    stayConfiguration(ctx, property, DESK);
    const stay = await currentStay(ctx.db, property, input.id);
    if (!['CONFIRMED', 'CHECKED_IN'].includes(stay.status)) return [];
    return available(ctx.db, property, stay);
  }),
  checkIn: desk.input(assignment).mutation(({ ctx, input }) =>
    changeStay(ctx, input, DESK, 'checkIn', async (tx, property, scope, stay) => {
      assertActive(stay, 'CONFIRMED');
      const date = businessDate(property);
      if (date !== iso(stay.arrivalDate))
        throw new TRPCError({
          code: 'PRECONDITION_FAILED',
          message: 'Check in on the booked arrival business date.',
        });
      if (
        !(await tx.db.hotelFolio.findFirst({
          where: { ...stayScope(property), reservationId: stay.id, status: 'OPEN' },
          select: { id: true },
        }))
      )
        throw new TRPCError({ code: 'CONFLICT', message: 'This stay needs an open folio.' });
      const unit = await checkUnit(tx.db, property, stay, input);
      await applyInventoryActor(tx.db, scope, 'Check-in ' + stay.confirmationNumber);
      return { ...unit, status: 'CHECKED_IN', checkedInAt: new Date() };
    })
  ),
  move: desk.input(assignment.extend({ reason: stayReason })).mutation(({ ctx, input }) =>
    changeStay(ctx, input, DESK, 'move', async (tx, property, scope, stay) => {
      assertActive(stay, 'CHECKED_IN');
      const unit = await checkUnit(tx.db, property, stay, input);
      await applyInventoryActor(
        tx.db,
        scope,
        'Room move ' + stay.confirmationNumber + ': ' + input.reason
      );
      await turnover(tx.db, scope, stay);
      return unit;
    })
  ),
  extend: desk.input(stayVersion.extend({ departureDate: hotelDate })).mutation(({ ctx, input }) =>
    changeStay(ctx, input, DESK, 'extend', async (tx, property, scope, stay) => {
      assertActive(stay, 'CHECKED_IN');
      const policy = bookingPolicy(tx, property);
      const oldDeparture = iso(stay.departureDate);
      if (
        stay.slotStart ||
        input.departureDate <= oldDeparture ||
        input.departureDate <= policy.businessDate ||
        stayNightCount(oldDeparture, input.departureDate) > MAX_STAY_NIGHTS
      ) {
        throw new TRPCError({
          code: 'BAD_REQUEST',
          message: 'Extend an overnight booking by up to ' + MAX_STAY_NIGHTS + ' nights.',
        });
      }
      const unit = stay.stayUnits[0];
      const request = {
        arrivalDate: oldDeparture,
        departureDate: input.departureDate,
        roomTypeId: unit.roomTypeId,
        ratePlanId: unit.ratePlanId,
        adults: stay.adults,
        children: stay.children,
      };
      // The extension occupies the checkout-to-checkin gap too. Respect every
      // competing slot and night across the new full interval.
      const candidates = await availableStayUnits(tx.db, scope, {
        ...request,
        arrivalDate: iso(stay.arrivalDate),
        gender: stay.gender,
        excludeId: stay.id,
      });
      if (!candidates.some((c) => c.roomId === stay.roomId && c.bedId === stay.bedId))
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This unit is unavailable for the extension.',
        });
      const priced = await priceStay(tx.db, scope, request, { lock: true });
      if (
        !priced ||
        priced.currency !== stay.currency ||
        !policy.billingCycles.some((c) => c === priced.billingCycle)
      )
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The original rate is unavailable for the extension.',
        });
      await appendPricedUnit(tx.db, scope, stay.id, request, priced);
      return { departureDate: new Date(input.departureDate) };
    })
  ),
  captureIdentity: desk
    .meta(refuseSupportSession)
    .input(identityInput)
    .mutation(({ ctx, input }) =>
      changeStay(ctx, input, DESK, 'captureIdentity', async (tx, property, _scope, stay) => {
        await requireHotelPropertyScope(tx, input.branchId, 'hotel:guest-identity');
        if (!['CONFIRMED', 'CHECKED_IN'].includes(stay.status))
          throw new TRPCError({
            code: 'CONFLICT',
            message: 'Confirm the reservation before recording ID.',
          });
        if (!encryptionConfigured())
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message:
              'Identity storage is not configured. Ask your administrator to enable encryption.',
          });
        const number = input.documentNumber.replaceAll('-', '');
        await tx.db.hotelGuest.updateMany({
          where: { ...stayScope(property), id: stay.primaryGuestId },
          data: {
            identityDocumentType: input.documentType,
            identityCiphertext: encryptSecret(number),
            identityLast4: number.slice(-4),
          },
        });
        return {};
      })
    ),
  checkOut: desk
    .meta(refuseSupportSession)
    .input(stayVersion)
    .mutation(({ ctx, input }) =>
      changeStay(ctx, input, DESK, 'checkOut', async (tx, property, scope, stay) => {
        assertActive(stay, 'CHECKED_IN');
        if (!stayConfiguration(tx, property, DESK).features.folio)
          throw new TRPCError({ code: 'FORBIDDEN' });
        await requireHotelPropertyScope(tx, property.branchId, 'hotel:folio');
        const today = businessDate(property);
        if (today > iso(stay.departureDate))
          throw new TRPCError({
            code: 'PRECONDITION_FAILED',
            message: 'Extend this overdue stay before checking out.',
          });
        await postDueCharges(tx.db, scope, stay.id, checkoutChargeCutoff(today, stay.arrivalDate));
        await assertSettled(tx.db, scope, stay.id);
        await tx.db.hotelFolio.updateMany({
          where: { ...stayScope(property), reservationId: stay.id, status: 'OPEN' },
          data: { status: 'CLOSED', version: { increment: 1 } },
        });
        await applyInventoryActor(tx.db, scope, 'Check-out ' + stay.confirmationNumber);
        await turnover(tx.db, scope, stay);
        return { status: 'CHECKED_OUT', checkedOutAt: new Date() };
      })
    ),
});
