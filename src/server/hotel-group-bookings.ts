import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import { recordHotelAudit } from '@/lib/hotel/audit';
import {
  reservationCreateInput,
  reservationRequestHash,
  type ReservationCreateRequest,
} from '@/lib/hotel/reservations';
import { assertSettled, iso } from './hotel-accounting';
import { currentProperty, withLockedProperty } from './hotel-property-context';
import { hotelPropertySelectionInput } from './hotel-property-scope';
import { createReservation, quoteReservation } from './hotel-reservation-service';
import { createPrismaReservationStore } from './hotel-reservation-store';
import { bookingPolicy, stayConfiguration, stayError, stayScope } from './hotel-stays';
import type { TRPCContext } from './trpc';

const ACCESS = 'hotel:reservations';
export const groupInput = hotelPropertySelectionInput
  .extend({ groupId: z.string().trim().min(1).max(64) })
  .strict();
type GroupInput = z.infer<typeof groupInput>;
type Selection = { branchId: string; id: string };

/** A partial arrival or an individually released room requires individual handling. */
export function changeGroup(
  ctx: TRPCContext,
  input: GroupInput,
  status: 'CONFIRMED' | 'CANCELLED'
) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      const scope = stayScope(p);
      const policy = bookingPolicy(tx, p);
      const where = { ...scope, groupId: input.groupId };
      const members = await tx.db.hotelReservation.findMany({
        where,
        select: { id: true, status: true, holdExpiresAt: true, arrivalDate: true },
      });
      if (!members.length)
        throw new TRPCError({ code: 'NOT_FOUND', message: 'Group unavailable.' });
      const now = new Date();
      if (
        members.some((member) =>
          member.status === 'HOLD'
            ? !member.holdExpiresAt ||
              member.holdExpiresAt <= now ||
              (status === 'CONFIRMED' && iso(member.arrivalDate) < policy.businessDate)
            : member.status !== 'CONFIRMED' || status === 'CONFIRMED'
        )
      )
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'One or more rooms have changed. Review each booking separately.',
        });
      if (status === 'CANCELLED') {
        for (const member of members) {
          await assertSettled(tx.db, { ...scope, actorId: tx.session!.user.id }, member.id);
        }
        await tx.db.hotelFolio.updateMany({
          where: {
            ...scope,
            reservationId: { in: members.map((member) => member.id) },
            status: 'OPEN',
          },
          data: { status: 'CLOSED', version: { increment: 1 } },
        });
      }
      const result = await tx.db.hotelReservation.updateMany({
        where,
        data: { status, version: { increment: 1 } },
      });
      recordHotelAudit(tx, {
        entity: { type: 'HotelReservation', id: members[0].id, label: input.groupId },
        action:
          status === 'CANCELLED'
            ? 'hotel.reservation.cancelGroup'
            : 'hotel.reservation.confirmGroup',
        metadata: {
          branchId: p.branchId,
          groupId: input.groupId,
          reservationIds: members.map((m) => m.id),
        },
      });
      return result;
    },
    ACCESS
  ).catch(stayError);
}

/** No allocation or price guarantee. A later promotion quotes and holds afresh. */
export function joinWaitlist(ctx: TRPCContext, input: ReservationCreateRequest) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      const scope = stayScope(p);
      const policy = bookingPolicy(tx, p);
      const operation = { ...scope, scope: 'waitlist.join', key: input.idempotencyKey };
      const requestHash = reservationRequestHash(input);
      const prior = await tx.db.hotelOperationIdempotencyKey.findFirst({ where: operation });
      if (prior) {
        if (prior.requestHash !== requestHash || !prior.resultId)
          throw new TRPCError({ code: 'CONFLICT', message: 'That request key was already used.' });
        return { id: prior.resultId };
      }
      const { units } = await quoteReservation(
        createPrismaReservationStore(tx.db),
        scope,
        input,
        policy
      );
      const quantity = input.quantity ?? 1;
      if (units.length >= quantity)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'These rooms are available now. Hold them directly.',
        });
      const contact = input.guest;
      const guest = contact.id
        ? await tx.db.hotelGuest.findFirst({
            where: {
              ...scope,
              id: contact.id,
              firstName: contact.firstName,
              lastName: contact.lastName,
            },
            select: { id: true },
          })
        : await tx.db.hotelGuest.create({ data: { ...scope, ...contact }, select: { id: true } });
      if (!guest) throw new TRPCError({ code: 'NOT_FOUND', message: 'Choose the guest again.' });
      const request = await tx.db.hotelWaitlistEntry.create({
        data: {
          ...scope,
          quantity,
          guestId: guest.id,
          source: input.source,
          roomTypeId: input.roomTypeId,
          ratePlanId: input.ratePlanId,
          arrivalDate: new Date(input.arrivalDate),
          departureDate: new Date(input.departureDate),
          slotStart: input.slotStart,
          slotEnd: input.slotEnd,
          specialRequests: input.specialRequests,
          gender: input.gender,
          adults: input.adults,
          children: input.children,
          createdById: tx.session!.user.id,
        },
        select: { id: true },
      });
      await tx.db.hotelOperationIdempotencyKey.create({
        data: { ...operation, requestHash, resultType: 'HotelWaitlistEntry', resultId: request.id },
      });
      recordHotelAudit(tx, {
        entity: { type: 'HotelWaitlistEntry', id: request.id },
        action: 'hotel.waitlist.join',
        operation: 'CREATE',
        metadata: { branchId: p.branchId, quantity },
      });
      return request;
    },
    ACCESS
  ).catch(stayError);
}

export async function waitlistQueue(ctx: TRPCContext, branchId: string) {
  const property = await currentProperty(ctx, branchId, ACCESS);
  stayConfiguration(ctx, property, ACCESS);
  const entries = await ctx.db.hotelWaitlistEntry.findMany({
    where: { ...stayScope(property), cancelledAt: null, reservationId: null },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 100,
    select: {
      id: true,
      quantity: true,
      arrivalDate: true,
      departureDate: true,
      slotStart: true,
      slotEnd: true,
      guest: { select: { firstName: true, lastName: true } },
      ratePlan: { select: { name: true, roomType: { select: { name: true } } } },
    },
  });
  return entries.map(({ arrivalDate, departureDate, guest, ratePlan, ...facts }) => ({
    ...facts,
    ...guest,
    arrivalDate: iso(arrivalDate),
    departureDate: iso(departureDate),
    roomTypeName: ratePlan.roomType.name,
    ratePlanName: ratePlan.name,
  }));
}

export function promoteWaitlist(ctx: TRPCContext, input: Selection) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      const scope = stayScope(p);
      const policy = bookingPolicy(tx, p);
      const where = { ...scope, id: input.id, cancelledAt: null };
      const entry = await tx.db.hotelWaitlistEntry.findFirst({
        where,
        include: { guest: { select: { id: true, firstName: true, lastName: true } } },
      });
      if (!entry)
        throw new TRPCError({
          code: 'NOT_FOUND',
          message: 'This waitlist entry is no longer available.',
        });
      const request = reservationCreateInput.parse({
        branchId: p.branchId,
        guest: entry.guest,
        quantity: entry.quantity,
        source: entry.source,
        roomTypeId: entry.roomTypeId,
        ratePlanId: entry.ratePlanId,
        adults: entry.adults,
        children: entry.children,
        idempotencyKey: 'waitlist-' + entry.id,
        slotStart: entry.slotStart ?? undefined,
        slotEnd: entry.slotEnd ?? undefined,
        gender: entry.gender ?? undefined,
        specialRequests: entry.specialRequests ?? undefined,
        arrivalDate: iso(entry.arrivalDate),
        departureDate: iso(entry.departureDate),
      });
      const result = await createReservation(
        createPrismaReservationStore(tx.db),
        scope,
        tx.session!.user.id,
        request,
        policy
      );
      if (!entry.reservationId)
        await tx.db.hotelWaitlistEntry.updateMany({ where, data: { reservationId: result.id } });
      recordHotelAudit(tx, {
        entity: { type: 'HotelWaitlistEntry', id: entry.id },
        action: 'hotel.waitlist.promote',
        metadata: { branchId: p.branchId, reservationId: result.id },
      });
      return {
        id: result.id,
        confirmationNumber: result.confirmationNumber,
        status: result.status,
        groupId: result.groupId,
      };
    },
    ACCESS
  ).catch(stayError);
}

export function cancelWaitlist(ctx: TRPCContext, input: Selection) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, p) => {
      stayConfiguration(tx, p, ACCESS);
      const result = await tx.db.hotelWaitlistEntry.updateMany({
        where: { ...stayScope(p), id: input.id, cancelledAt: null, reservationId: null },
        data: { cancelledAt: new Date() },
      });
      if (!result.count)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'This waitlist entry is no longer available.',
        });
      recordHotelAudit(tx, {
        entity: { type: 'HotelWaitlistEntry', id: input.id },
        action: 'hotel.waitlist.cancel',
        metadata: { branchId: p.branchId },
      });
      return result;
    },
    ACCESS
  );
}
