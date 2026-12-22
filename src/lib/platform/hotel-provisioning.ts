import 'server-only';
import { z } from 'zod';

import type { Prisma, PrismaClient } from '@/generated/prisma/client';
import { resolvePlatformOrganizationEntitlements } from '@/lib/entitlements';
import { resolveHotelLimits, hotelRoomLimit } from '@/lib/hotel/features';
import { sellableUnitsUsed } from '@/lib/hotel/inventory';
import { defaultJourneyTemplateSeeds } from '@/lib/hotel/journey-templates';
import { DEFAULT_HOTEL_MEAL_PLANS } from '@/lib/hotel/meal-plans';
import { evaluateHotelReadiness } from '@/lib/hotel/onboarding-checklist';
import {
  hotelPropertyUpdateInput,
  initialHotelBusinessDate,
  type HotelPropertyModeValue,
} from '@/lib/hotel/property';
import { roleTemplatesForVertical } from '@/lib/vertical-catalog';
import { PlatformSecurityError } from './security';

export const additionalHotelPropertyInput = hotelPropertyUpdateInput
  .pick({
    name: true,
    addressLine: true,
    city: true,
    timezone: true,
    bookingEngineSlug: true,
  })
  .extend({
    organizationId: z.string().trim().min(1).max(128),
    userId: z.string().trim().min(1).max(128),
    reason: z.string().trim().min(10).max(500),
  });

/** All lifecycle changes acquire the organization lock before any property lock.
 * Count active properties under platform scope, including properties the
 * named manager cannot see. A missing commercial ceiling is not a grant. */
export async function lockHotelOrganization(db: PrismaClient, organizationId: string) {
  await db.$queryRaw`SELECT id FROM organizations WHERE id = ${organizationId} FOR UPDATE`;
}

export async function checkHotelCapacity(
  db: PrismaClient,
  organizationId: string,
  adding: boolean
) {
  const snapshot = await resolvePlatformOrganizationEntitlements(organizationId, db);
  if (snapshot.vertical !== 'HOSPITALITY' || !snapshot.enabledModules.includes('hotel-core'))
    throw new PlatformSecurityError('A hospitality package with Hotel Core is required.', 400);
  const { limits } = resolveHotelLimits(snapshot);
  const count = await db.hotelProperty.count({ where: { organizationId, active: true } });
  const maximum = limits['hotel.properties.max'] ?? 0;
  if (count + Number(adding) > maximum)
    throw new PlatformSecurityError(
      `Active property limit reached (${count}/${maximum}). Review the package or property limit.`,
      400
    );
  if (snapshot.activeSeats > snapshot.seatLimit)
    throw new PlatformSecurityError('The workspace exceeds its hospitality seat limit.', 400);
  if ((await sellableUnitsUsed(db, organizationId)) > hotelRoomLimit(snapshot))
    throw new PlatformSecurityError('This workspace exceeds its sellable unit limit.', 400);
  return snapshot;
}

/** Create the property and its first assignment in the same platform transaction.
 * The tenant cannot bootstrap a property because reading it requires an assignment. */
export async function provisionHotelProperty(
  db: PrismaClient,
  input: {
    organizationId: string;
    userId: string;
    ownerRoleId: string;
    name: string;
    addressLine: string;
    city: string;
    timezone: string;
    bookingEngineSlug: string;
    mode?: HotelPropertyModeValue;
  }
) {
  const { userId, ownerRoleId, ...facts } = input;
  const { organizationId } = facts;
  const { branchId } = await db.hotelProperty.create({ data: facts });
  await db.hotelPropertyAssignment.create({
    data: { organizationId, branchId, userId, organizationRoleId: ownerRoleId, active: true },
  });
  await db.hotelMealPlan.createMany({
    data: DEFAULT_HOTEL_MEAL_PLANS.map((plan) => ({
      organizationId,
      branchId,
      code: plan.code,
      name: plan.name,
      nameUr: plan.nameUr,
      meals: plan.meals,
      active: plan.active,
    })),
  });
  await db.hotelJourneyTemplate.createMany({
    data: defaultJourneyTemplateSeeds().map((seed) => ({
      ...seed,
      organizationId,
      branchId,
      createdByUserId: userId,
    })),
  });
  return { branchId, name: input.name, userId, organizationRoleId: ownerRoleId };
}

export async function addHotelProperty(
  db: PrismaClient,
  input: z.infer<typeof additionalHotelPropertyInput>
) {
  const { organizationId, userId, name, city, addressLine, timezone, bookingEngineSlug } = input;
  await lockHotelOrganization(db, organizationId);
  const org = await db.organization.findFirst({
    where: {
      id: organizationId,
      vertical: 'HOSPITALITY',
      status: { in: ['ONBOARDING', 'ACTIVE', 'GRACE'] },
    },
    select: { id: true },
  });
  if (!org)
    throw new PlatformSecurityError(
      'Choose an operating or onboarding hospitality workspace.',
      400
    );
  const snapshot = await checkHotelCapacity(db, organizationId, true);
  const user = await db.user.findFirst({
    where: { organizationId, id: userId, role: 'ADMIN', status: { in: ['ACTIVE', 'ON_LEAVE'] } },
    select: { id: true },
  });
  const role = await db.organizationRole.findFirst({
    where: { organizationId, key: 'owner' },
    select: { id: true },
  });
  if (!user || !role)
    throw new PlatformSecurityError(
      'Choose an active workspace administrator with the Owner role available.',
      400
    );
  if (
    await db.hotelProperty.findFirst({
      where: { organizationId, bookingEngineSlug },
      select: { branchId: true },
    })
  )
    throw new PlatformSecurityError('That booking page address is already in use.', 409);
  return provisionHotelProperty(db, {
    organizationId,
    userId,
    ownerRoleId: role.id,
    name,
    city,
    addressLine,
    timezone,
    bookingEngineSlug,
    ...(hotelRoomLimit(snapshot) === 0 && snapshot.enabledModules.includes('hotel-banquets')
      ? { mode: 'VENUE' }
      : {}),
  });
}

/** An active assignment without an effective administration grant cannot
 * resolve property settings. Match the tenant gate's explicit deny precedence. */
export function activeHotelManager(
  organizationId: string,
  branchId?: string
): Prisma.HotelPropertyAssignmentWhereInput {
  const capability = { in: ['*', 'hotel:*', 'hotel:property-admin'] };
  return {
    organizationId,
    branchId,
    active: true,
    user: { organizationId, status: { in: ['ACTIVE', 'ON_LEAVE'] } },
    role: {
      organizationId,
      key: { in: roleTemplatesForVertical('HOSPITALITY').map((role) => role.key) },
      permissions: { some: { effect: 'ALLOW', capability }, none: { effect: 'DENY', capability } },
    },
  };
}

/** Inspect every active property. No assignment or inventory can stand in
 * for another property's evidence. Never move an already opened ledger. */
export async function activateHotelProperties(db: PrismaClient, organizationId: string) {
  await lockHotelOrganization(db, organizationId);
  const properties = await db.$queryRaw<
    {
      branchId: string;
      name: string;
      timezone: string;
      auditTime: string;
      businessDate: Date | null;
    }[]
  >`
    SELECT "branchId", name, timezone, "auditTime", "businessDate" FROM hotel_properties
    WHERE "organizationId" = ${organizationId} AND active
    ORDER BY "branchId" FOR UPDATE`;
  if (!properties.length)
    throw new PlatformSecurityError('Activation requires an active property.', 400);
  await checkHotelCapacity(db, organizationId, false);
  const now = new Date();
  for (const property of properties) {
    const { branchId } = property;
    const readiness = await evaluateHotelReadiness(db, organizationId, branchId);
    if (!readiness.ready) {
      throw new PlatformSecurityError(
        `Activation preflight failed: hotel onboarding steps not done (${readiness.blocking.map((item) => item.key).join(', ')}) at ${property.name}.`,
        400
      );
    }
    const assigned = await db.hotelPropertyAssignment.count({
      where: activeHotelManager(organizationId, branchId),
    });
    if (!assigned)
      throw new PlatformSecurityError(
        `Assign a property administrator at ${property.name} before activation.`,
        400
      );
    if (!property.businessDate) {
      await db.hotelProperty.updateMany({
        where: { organizationId, branchId, active: true, businessDate: null },
        data: {
          businessDate: initialHotelBusinessDate(now, property.timezone, property.auditTime),
        },
      });
    }
  }
}
