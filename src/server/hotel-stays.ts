import 'server-only';
import { TRPCError } from '@trpc/server';
import { z } from 'zod';

import type { HotelProperty, Prisma } from '@/generated/prisma/client';
import { recordHotelAudit } from '@/lib/hotel/audit';
import { evaluateHotelFeatures } from '@/lib/hotel/features';
import { readHotelModeOverrides } from '@/lib/hotel/mode-overrides';
import { applyHotelModeDefaults } from '@/lib/hotel/modes';
import { hotelBusinessDatePolicy } from '@/lib/hotel/property';
import { hotelDate } from '@/lib/hotel/reservations';
import { businessDate } from './hotel-accounting';
import {
  currentProperty,
  hasSqlState,
  withLockedProperty,
  type PropertyContext,
} from './hotel-property-context';
import { hotelPropertySelectionInput, requireHotelPropertyScope } from './hotel-property-scope';
import { expireHolds } from './hotel-stay-units';
import type { TRPCContext } from './trpc';

export const stayId = hotelPropertySelectionInput
  .extend({ id: z.string().trim().min(1).max(191) })
  .strict();
export const stayVersion = stayId.extend({ version: z.number().int().positive() });
export const stayReason = z.string().trim().min(1, 'Give a reason.').max(300);
export const stayList = hotelPropertySelectionInput
  .extend({
    id: stayId.shape.id.optional(),
    query: z.string().trim().max(120).optional(),
    date: hotelDate.optional(),
  })
  .strict();

type Access = 'hotel:reservations' | 'hotel:front-desk';

export function stayScope(property: HotelProperty) {
  return { organizationId: property.organizationId, branchId: property.branchId };
}

export function stayConfiguration(
  ctx: Pick<PropertyContext, 'entitlements'>,
  property: HotelProperty,
  access: Access
) {
  const config = applyHotelModeDefaults(
    property.mode,
    readHotelModeOverrides(property.modeOverrides)
  );
  const features = evaluateHotelFeatures(config, ctx.entitlements);
  if (
    ctx.entitlements.vertical !== 'HOSPITALITY' ||
    !(access === 'hotel:reservations' ? features.reservations : features.frontDesk)
  ) {
    throw new TRPCError({
      code: 'FORBIDDEN',
      message: 'This property does not have this operation enabled.',
    });
  }
  return {
    inventoryKinds: config.inventoryKinds,
    billingCycles: config.billingCycles.filter((cycle) => cycle !== 'SLOT' || features.dayUse),
    features,
  };
}

export function bookingPolicy(
  ctx: Pick<PropertyContext, 'entitlements' | 'organization'>,
  property: HotelProperty
) {
  const config = stayConfiguration(ctx, property, 'hotel:reservations');
  if (
    !config.features.folio ||
    !['ACTIVE', 'GRACE'].includes(ctx.organization?.status ?? '') ||
    !hotelBusinessDatePolicy.safeParse(property.businessDatePolicy).success
  ) {
    throw new TRPCError({
      code: 'PRECONDITION_FAILED',
      message:
        'Activate the property and set up billing and the business day before taking reservations.',
    });
  }
  return { ...config, businessDate: businessDate(property) };
}

export function stayError(error: unknown): never {
  if (error instanceof RangeError)
    throw new TRPCError({ code: 'BAD_REQUEST', message: error.message });
  if (hasSqlState(error, '23P01') || hasSqlState(error, '23514'))
    throw new TRPCError({
      code: 'CONFLICT',
      message: 'The stay or room has changed. Refresh and choose an available unit.',
    });
  throw error;
}

export async function listStays(ctx: TRPCContext, input: z.infer<typeof stayList>, access: Access) {
  const property = await currentProperty(ctx, input.branchId, access);
  const { features } = stayConfiguration(ctx, property, access);
  let guestAccess = true;
  if (access !== 'hotel:reservations') {
    try {
      await requireHotelPropertyScope(ctx, property.branchId, 'hotel:reservations');
    } catch (error) {
      if (!(error instanceof TRPCError && error.code === 'FORBIDDEN')) throw error;
      guestAccess = false;
    }
  }
  const date = input.date ? new Date(input.date + 'T00:00:00Z') : undefined;
  const term = {
    contains: input.query?.replace(/[\\%_]/g, (s) => '\\' + s),
    mode: 'insensitive' as const,
  };
  const rows = await ctx.db.hotelReservation.findMany({
    where: {
      ...stayScope(property),
      id: input.id,
      ...(date
        ? { arrivalDate: { lte: date }, departureDate: { gte: date } }
        : !input.id && access === 'hotel:front-desk'
          ? { status: { in: ['CHECKED_IN', 'CONFIRMED'] } }
          : {}),
      ...(input.query
        ? {
            OR: [
              { groupId: term },
              { confirmationNumber: term },
              { room: { number: term } },
              ...(guestAccess
                ? [{ primaryGuest: { firstName: term } }, { primaryGuest: { lastName: term } }]
                : []),
            ],
          }
        : {}),
    },
    orderBy:
      access === 'hotel:front-desk'
        ? [{ arrivalDate: 'asc' }, { id: 'asc' }]
        : [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 100,
    select: {
      id: true,
      confirmationNumber: true,
      status: true,
      version: true,
      arrivalDate: true,
      departureDate: true,
      groupId: true,
      holdExpiresAt: true,
      guestTokenExpiresAt:
        access === 'hotel:reservations' &&
        !!input.id &&
        !ctx.support &&
        !ctx.session?.user.isSupportSession,
      source: true,
      slotStart: true,
      slotEnd: true,
      currency: true,
      adults: true,
      children: true,
      roomId: true,
      bedId: true,
      room: { select: { number: true } },
      bed: { select: { label: true } },
      specialRequests: guestAccess,
      primaryGuest: guestAccess
        ? { select: { firstName: true, lastName: true, identityDocumentType: true } }
        : false,
      stayUnits: {
        orderBy: { arrivalDate: 'asc' },
        select: {
          roomTypeId: true,
          totalMinor: true,
          mealSnapshot: true,
          arrivalDate: true,
          departureDate: true,
          ratePlan: {
            select: {
              name: true,
              billingCycle: true,
              roomType: { select: { name: true, inventoryKind: true } },
            },
          },
        },
      },
    },
  });
  const groups = rows.flatMap((row) => (row.groupId ? [row.groupId] : []));
  const sizes = new Map(
    (groups.length
      ? await ctx.db.hotelReservation.groupBy({
          by: ['groupId'],
          where: { ...stayScope(property), groupId: { in: groups } },
          _count: true,
        })
      : []
    ).map((result) => [result.groupId, result._count])
  );
  return {
    timezone: property.timezone,
    businessDate: businessDate(property),
    reservations: rows.map((row) => {
      const {
        primaryGuest,
        room,
        bed,
        stayUnits,
        arrivalDate,
        departureDate,
        guestTokenExpiresAt,
        ...facts
      } = row;
      const unit = stayUnits[0];
      const expired = row.status === 'HOLD' && row.holdExpiresAt && row.holdExpiresAt <= new Date();
      const snapshot = unit?.mealSnapshot as { name?: string } | null;
      const tenancy =
        access === 'hotel:reservations' &&
        features.tenancyDocuments &&
        !!input.id &&
        !ctx.support &&
        !ctx.session?.user.isSupportSession &&
        unit?.ratePlan.roomType.inventoryKind === 'UNIT' &&
        ['CONFIRMED', 'CHECKED_IN', 'CHECKED_OUT'].includes(row.status);
      return {
        ...facts,
        hasGuestLink: Boolean(guestTokenExpiresAt),
        groupCode: row.groupId,
        groupSize: sizes.get(row.groupId) ?? 1,
        status: expired ? ('CANCELLED' as const) : row.status,
        firstName: primaryGuest?.firstName ?? 'Guest',
        lastName: primaryGuest?.lastName ?? '',
        identityCaptured: Boolean(primaryGuest?.identityDocumentType),
        roomTypeId: unit?.roomTypeId ?? '',
        roomTypeName: unit?.ratePlan.roomType.name ?? '',
        inventoryKind: unit?.ratePlan.roomType.inventoryKind,
        billingCycle: unit?.ratePlan.billingCycle,
        tenancy: tenancy
          ? {
              property: property.name,
              segments: stayUnits.map((s) => ({
                from: s.arrivalDate.toISOString().slice(0, 10),
                to: s.departureDate.toISOString().slice(0, 10),
                rate: s.ratePlan.name,
                totalMinor: s.totalMinor.toString(),
              })),
            }
          : null,
        roomNumber: room?.number ?? '',
        bedLabel: bed?.label ?? null,
        ratePlanName: unit?.ratePlan.name ?? '',
        mealPlanName: snapshot?.name ?? null,
        mealCount: stayUnits.reduce((count, segment) => {
          const plan = segment.mealSnapshot as { meals?: { per_person: boolean }[] } | null;
          const nights =
            (segment.departureDate.getTime() - segment.arrivalDate.getTime()) / 86_400_000;
          return (
            count +
            (plan?.meals ?? []).reduce(
              (total, meal) => total + nights * (meal.per_person ? row.adults + row.children : 1),
              0
            )
          );
        }, 0),
        arrivalDate: arrivalDate.toISOString().slice(0, 10),
        departureDate: departureDate.toISOString().slice(0, 10),
        totalMinor: stayUnits.reduce((s, u) => s + u.totalMinor, BigInt(0)).toString(),
      };
    }),
  };
}

/** Load the current physical assignment and the last immutable priced segment. */
export async function currentStay(
  db: Prisma.TransactionClient,
  property: HotelProperty,
  id: string
) {
  const stay = await db.hotelReservation.findFirst({
    where: { ...stayScope(property), id },
    include: {
      stayUnits: { orderBy: { departureDate: 'desc' }, take: 1 },
      bed: { select: { label: true } },
    },
  });
  if (!stay || !stay.stayUnits.length)
    throw new TRPCError({ code: 'NOT_FOUND', message: 'Reservation unavailable.' });
  return stay;
}

export type LockedStay = Awaited<ReturnType<typeof currentStay>>;
export type StayScope = ReturnType<typeof stayScope> & { actorId: string };

export function changeStay(
  ctx: TRPCContext,
  input: z.infer<typeof stayVersion>,
  access: Access,
  action: string,
  run: (
    tx: PropertyContext,
    property: HotelProperty,
    scope: StayScope,
    stay: LockedStay
  ) => Promise<Prisma.HotelReservationUncheckedUpdateManyInput>
) {
  return withLockedProperty(
    ctx,
    input.branchId,
    async (tx, property) => {
      stayConfiguration(tx, property, access);
      const actorId = tx.session?.user?.id;
      if (!actorId) throw new TRPCError({ code: 'UNAUTHORIZED' });
      const scope = { ...stayScope(property), actorId };
      await expireHolds(tx.db, scope);
      const stay = await currentStay(tx.db, property, input.id);
      if (stay.version !== input.version)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The reservation changed or the hold expired. Refresh and retry.',
        });
      const data = await run(tx, property, scope, stay);
      const updated = await tx.db.hotelReservation.updateMany({
        where: { ...stayScope(property), id: input.id, version: input.version },
        data: { ...data, version: { increment: 1 } },
      });
      if (!updated.count)
        throw new TRPCError({
          code: 'CONFLICT',
          message: 'The reservation changed. Refresh and retry.',
        });
      const after = await tx.db.hotelReservation.findFirstOrThrow({
        where: { ...stayScope(property), id: input.id },
        select: {
          id: true,
          status: true,
          version: true,
          roomId: true,
          bedId: true,
          departureDate: true,
        },
      });
      recordHotelAudit(tx, {
        entity: { type: 'HotelReservation', id: stay.id, label: stay.confirmationNumber },
        action: 'hotel.reservation.' + action,
        before: stay,
        after,
        fields: ['status', 'version', 'roomId', 'bedId', 'departureDate'],
        metadata: { branchId: scope.branchId },
      });
      return after;
    },
    access
  ).catch(stayError);
}
