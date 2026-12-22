/** Synthetic QA workspace. Real credential flow, confined to a local test database. */
import 'dotenv/config';
import assert from 'node:assert/strict';
import { hash } from 'bcryptjs';
import { db, runtimeDatabaseUrl } from '@/lib/db';
import { publishedHotelTaxProfileSchema } from '@/lib/hotel/tax-profile';
import { checkHotelCapacity, provisionHotelProperty } from '@/lib/platform/hotel-provisioning';
import { withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { workspaceToday } from '@/lib/timezone';
import { defaultDepartmentRowsForVertical, roleTemplatesForVertical } from '@/lib/vertical-catalog';
import { seedHotelScenarios } from './hotel-scenarios';
import { syncPlatformCatalog } from '../catalog-sync';

const organizationId = 'org_harbour_light_demo';
const slug = 'harbour-light-demo';
const name = 'Harbour Light Hotel';
const timezone = 'Asia/Karachi';
const vertical = 'HOSPITALITY';
const packageKey = 'hotel-pro';
const personas = new Set([
  'owner',
  'front-office-manager',
  'front-desk-agent',
  'reservations-agent',
  'night-auditor',
  'housekeeper',
  'accounts-ar',
]);
const owner = organizationId + '_owner';
const today = workspaceToday(timezone);

async function provision() {
  const url = new URL(runtimeDatabaseUrl());
  if (
    process.env.NODE_ENV === 'production' ||
    process.env.TEST_DATABASE_URL !== process.env.DATABASE_URL ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    url.search ||
    !/^\/hotel_(checks|test|e2e)$/.test(url.pathname)
  )
    throw new Error(
      'Hotel demo requires matching local DATABASE_URL and TEST_DATABASE_URL on a dedicated hotel_checks, hotel_test or hotel_e2e database.'
    );
  const password = process.env.HOTEL_DEMO_PASSWORD;
  if (!password || password.length < 12 || Buffer.byteLength(password) > 72)
    throw new Error('Supply a distinct HOTEL_DEMO_PASSWORD (12 to 72 bytes).');
  const passwordHash = await hash(password, 12);
  return withPlatformDb(
    async (tx) => {
      const [role] = await tx.$queryRaw<
        { safe: boolean }[]
      >`SELECT (NOT rolsuper AND NOT rolbypassrls AND current_database() = ${url.pathname.slice(1)}) AS safe FROM pg_roles WHERE rolname=current_user`;
      assert(role?.safe, 'Use a scoped non-superuser application role.');
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${organizationId}))`;
      const existing = await tx.organization.findMany({
        where: { OR: [{ id: organizationId }, { slug }] },
      });
      assert(
        existing.length === 0 ||
          (existing.length === 1 &&
            existing[0].id === organizationId &&
            existing[0].slug === slug &&
            existing[0].vertical === vertical &&
            existing[0].legalName === name + ' (synthetic)'),
        'Demo workspace identity collision.'
      );
      await syncPlatformCatalog(tx, { vertical, packageKey });
      const pkg = await tx.platformPackage.findUniqueOrThrow({ where: { key: packageKey } });
      if (!existing.length) {
        await tx.organization.create({
          data: {
            id: organizationId,
            slug,
            legalName: name + ' (synthetic)',
            displayName: name,
            vertical,
            status: 'ACTIVE',
            deploymentMode: 'SHARED',
            currency: 'PKR',
            timezone,
            packageId: pkg.id,
            seatLimit: pkg.defaultSeats,
          },
        });
        await tx.organizationDepartment.createMany({
          data: defaultDepartmentRowsForVertical(vertical).map(({ key, name, sortOrder }) => ({
            organizationId,
            key,
            name,
            sortOrder,
          })),
        });
      }
      const members = [];
      for (const template of roleTemplatesForVertical(vertical)) {
        const { id: organizationRoleId } = await tx.organizationRole.upsert({
          where: { organizationId_key: { organizationId, key: template.key } },
          create: {
            organizationId,
            key: template.key,
            name: template.name,
            isSystem: template.isSystem,
            permissions: {
              create: template.capabilities.map((capability) => ({
                organizationId,
                capability,
                effect: 'ALLOW',
              })),
            },
          },
          update: {},
        });
        if (!personas.has(template.key)) continue;
        const userId = organizationId + '_' + template.key;
        const email = template.key + '@' + slug + '.example.test';
        await tx.user.upsert({
          where: { id: userId, organizationId, email },
          create: {
            id: userId,
            organizationId,
            organizationRoleId,
            name: 'Demo ' + template.name,
            email,
            role: template.key === 'owner' ? 'ADMIN' : 'EMPLOYEE',
            department:
              template.key === 'housekeeper'
                ? 'HOUSEKEEPING'
                : template.key === 'accounts-ar'
                  ? 'FINANCE'
                  : 'FRONT_OFFICE',
            title: template.name,
            password: passwordHash,
            status: 'ACTIVE',
          },
          update: { password: passwordHash },
        });
        members.push({ userId, organizationRoleId });
      }
      assert.equal(members.length, personas.size);
      const property =
        (await tx.hotelProperty.findFirst({
          where: { organizationId, bookingEngineSlug: slug },
        })) ??
        (await provisionHotelProperty(tx, {
          organizationId,
          userId: owner,
          ownerRoleId: members.find((m) => m.userId === owner)!.organizationRoleId,
          name,
          addressLine: '1 Harbour Road (demo)',
          city: 'Karachi',
          timezone,
          bookingEngineSlug: slug,
        }));
      const { branchId } = property;
      for (const { userId, organizationRoleId } of members) {
        const ref = { organizationId, branchId, userId };
        await tx.hotelPropertyAssignment.upsert({
          where: { organizationId_branchId_userId: ref },
          create: { ...ref, organizationRoleId },
          update: { organizationRoleId, active: true },
        });
      }
      await tx.hotelProperty.update({
        where: { organizationId, branchId },
        data: {
          checkInTime: '14:00',
          checkOutTime: '11:00',
          auditTime: '02:00',
          businessDatePolicy: { rollover: 'audit' },
          ...(!('businessDate' in property) || !property.businessDate
            ? { businessDate: new Date(today) }
            : {}),
          taxProfileId: 'Synthetic hotel tax 10%',
          taxConfiguration: publishedHotelTaxProfileSchema.parse({
            productClass: 'HOTEL',
            province: 'SINDH',
            priceMode: 'EXCLUSIVE',
            roomServicesTaxBps: 1000,
            eventServicesTaxBps: 1000,
            levies: [],
          }),
        },
      });
      await checkHotelCapacity(tx, organizationId, false);
      return branchId;
    },
    { timeout: 90000 }
  );
}
async function run() {
  const branchId = await provision();
  await withTenantDb(
    organizationId,
    async (tx) => {
      await seedHotelScenarios(tx, { organizationId, branchId, actorId: owner }, today);
      const where = { organizationId, branchId };
      const rates = await tx.hotelRatePlan.findMany({
        where: { ...where, active: true, code: { in: ['STD-RO', 'DLX-RO', 'STE-RO'] } },
        select: { id: true },
        orderBy: { code: 'asc' },
      });
      await tx.hotelProperty.update({
        where,
        data: { bookingPublishedById: owner, bookingRatePlanIds: rates.map((rate) => rate.id) },
      });
    },
    { userId: owner, timeout: 90000 }
  );
  console.log('Seeded synthetic hotel', slug, branchId, today);
}
run()
  .catch((e) => {
    console.error(e);
    process.exitCode = 1;
  })
  .finally(() => db.$disconnect());
