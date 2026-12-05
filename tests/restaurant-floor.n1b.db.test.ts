import { randomUUID } from 'node:crypto';

import { beforeAll, describe, expect, it } from 'vitest';

import { seedDepartments } from '@/lib/test-support/departments';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
const organizationId = `n1b-${randomUUID()}`;
const foreignOrganizationId = `n1b-${randomUUID()}`;
const adminId = randomUUID();
const managerId = randomUUID();
const branchId = randomUUID();
const activeBranchId = randomUUID();
const foreignBranchId = randomUUID();
const floorData = { branchId, name: 'Archived floor' };
const stationData = { branchId, name: 'Archived station' };
const notFound = { code: 'NOT_FOUND', message: 'Record not found.' };

async function loadRouter() {
  const { router } = await import('@/server/trpc');
  const { restaurantFloorRouter } = await import('@/server/routers/restaurant-floor');
  return router({ restaurantFloor: restaurantFloorRouter });
}

let db: ScopedDb;
let foreignDb: ScopedDb;
let mounted: Awaited<ReturnType<typeof loadRouter>>;

function caller(role: 'ADMIN' | 'EMPLOYEE', isSupportSession = false) {
  const id = role === 'ADMIN' ? adminId : managerId;
  const ctx = {
    db,
    session: {
      expires: 'later',
      user: {
        id,
        organizationId,
        organizationSlug: organizationId,
        organizationStatus: 'ACTIVE',
        name: role,
        email: `${id}@example.test`,
        role,
        status: 'ACTIVE',
        department: 'OPERATIONS',
        title: role,
        isSupportSession,
      },
    },
    entitlements: {
      organizationId,
      vertical: 'RESTAURANT',
      enabledModules: ['restaurant-pos'],
      modules: [],
      limits: {},
      activeSeats: 2,
      seatLimit: 10,
    },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } satisfies TRPCContext;
  return mounted.createCaller(ctx).restaurantFloor;
}

describe.runIf(databaseUrl)('N1b restaurant branch cleanup under restricted PostgreSQL', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = databaseUrl;
    const { createTenantDb, withPlatformDb, withTenantDb } =
      await import('@/lib/tenancy/scoped-db');
    mounted = await loadRouter();
    await withPlatformDb(async (tx) => {
      const roles = await tx.$queryRaw<
        Array<{ login: boolean; superuser: boolean; bypass: boolean; elevated: boolean }>
      >`
        SELECT rolcanlogin AS login, rolsuper AS superuser, rolbypassrls AS bypass,
          EXISTS (
            SELECT 1 FROM pg_roles AS elevated
            WHERE (elevated.rolsuper OR elevated.rolbypassrls)
              AND pg_has_role(role.oid, elevated.oid, 'member')
          ) AS elevated
        FROM pg_roles AS role
        WHERE rolname = current_user
           OR oid = (SELECT relowner FROM pg_class WHERE oid = 'restaurant_branches'::regclass)
      `;
      expect(roles).toEqual(
        Array(2).fill({ login: true, superuser: false, bypass: false, elevated: false })
      );
      await tx.organization.createMany({
        data: [organizationId, foreignOrganizationId].map((id) => ({
          id,
          slug: id,
          displayName: 'N1b fixture',
          legalName: 'N1b fixture',
          status: 'ACTIVE',
          vertical: 'RESTAURANT',
        })),
      });
    });

    db = createTenantDb(organizationId);
    foreignDb = createTenantDb(foreignOrganizationId);
    await withTenantDb(organizationId, async (tx) => {
      await seedDepartments(tx, [organizationId], ['OPERATIONS']);
      const role = await tx.organizationRole.create({
        data: {
          key: 'scope-fixture',
          name: 'Scope fixture',
          permissions: {
            create: ['orders:read', 'floor:manage', 'restaurant:configure'].map((capability) => ({
              capability,
              effect: 'ALLOW',
            })),
          },
        },
      });
      await tx.user.createMany({
        data: (
          [
            ['ADMIN', adminId],
            ['EMPLOYEE', managerId],
          ] as const
        ).map(([kind, id]) => ({
          id,
          name: kind,
          role: kind,
          email: `${id}@example.test`,
          department: 'OPERATIONS',
          title: kind,
          status: 'ACTIVE',
          organizationRoleId: role.id,
        })),
      });
      await tx.restaurantBranch.createMany({
        data: [
          { id: branchId, name: 'Archived', active: false },
          { id: activeBranchId, name: 'Open' },
        ],
      });
      await tx.restaurantBranchAssignment.create({ data: { branchId, userId: managerId } });
    });
    await foreignDb.restaurantBranch.create({
      data: { id: foreignBranchId, name: 'Foreign archived branch', active: false },
    });
  });

  it('lets an admitted administrator list and delete an eligible floor and station', async () => {
    const floor = await db.restaurantFloor.create({ data: floorData });
    const station = await db.restaurantKitchenStation.create({ data: stationData });
    const admin = caller('ADMIN');
    await expect(admin.listFloors({ branchId })).resolves.toContainEqual(
      expect.objectContaining({ id: floor.id })
    );
    await expect(admin.listStations({ branchId })).resolves.toContainEqual(
      expect.objectContaining({ id: station.id })
    );
    await expect(
      admin.deleteFloor({ id: floor.id, expectedUpdatedAt: floor.updatedAt })
    ).resolves.toMatchObject({ id: floor.id });
    await expect(admin.deleteStation({ id: station.id })).resolves.toMatchObject({
      id: station.id,
    });
    expect(await db.restaurantFloor.findUnique({ where: { id: floor.id } })).toBeNull();
    expect(await db.restaurantKitchenStation.findUnique({ where: { id: station.id } })).toBeNull();
  });

  it('still refuses creates, edits, and default changes on the archived branch', async () => {
    const floor = await db.restaurantFloor.create({ data: floorData });
    const station = await db.restaurantKitchenStation.create({ data: stationData });
    const admin = caller('ADMIN');
    await expect(admin.createFloor(floorData)).rejects.toMatchObject(notFound);
    await expect(admin.createStation(stationData)).rejects.toMatchObject(notFound);
    await expect(
      admin.updateFloor({ id: floor.id, expectedUpdatedAt: floor.updatedAt, name: 'Edited' })
    ).rejects.toMatchObject(notFound);
    await expect(admin.updateStation({ id: station.id, name: 'Edited' })).rejects.toMatchObject(
      notFound
    );
    await expect(admin.setDefaultStation({ id: station.id })).rejects.toMatchObject(notFound);
    await expect(
      admin.listSections({ branchId, businessDate: '2026-12-05' })
    ).rejects.toMatchObject(notFound);
  });

  it('keeps the floor version check and station default guard during cleanup', async () => {
    const floor = await db.restaurantFloor.create({ data: floorData });
    const station = await db.restaurantKitchenStation.create({
      data: { ...stationData, isDefault: true },
    });
    const admin = caller('ADMIN');
    await expect(
      admin.deleteFloor({ id: floor.id, expectedUpdatedAt: new Date(0) })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    await expect(admin.deleteStation({ id: station.id })).rejects.toMatchObject({
      code: 'CONFLICT',
      message: 'Reassign the branch default before deleting this station.',
    });
  });

  it('does not extend archived access to an assigned manager or a support session', async () => {
    const floor = await db.restaurantFloor.create({ data: floorData });
    const station = await db.restaurantKitchenStation.create({ data: stationData });
    const manager = caller('EMPLOYEE');
    await expect(manager.listFloors({ branchId: activeBranchId })).resolves.toEqual([]);
    for (const actor of [manager, caller('ADMIN', true)]) {
      await expect(actor.listFloors({ branchId })).rejects.toMatchObject(notFound);
      await expect(actor.listStations({ branchId })).rejects.toMatchObject(notFound);
      await expect(
        actor.deleteFloor({ id: floor.id, expectedUpdatedAt: floor.updatedAt })
      ).rejects.toMatchObject(notFound);
      await expect(actor.deleteStation({ id: station.id })).rejects.toMatchObject(notFound);
    }
  });

  it('keeps another tenant indistinguishable from a missing branch or record', async () => {
    const floor = await foreignDb.restaurantFloor.create({
      data: { ...floorData, branchId: foreignBranchId },
    });
    const station = await foreignDb.restaurantKitchenStation.create({
      data: { ...stationData, branchId: foreignBranchId },
    });
    const admin = caller('ADMIN');
    for (const id of [foreignBranchId, randomUUID()]) {
      await expect(admin.listFloors({ branchId: id })).rejects.toMatchObject(notFound);
      await expect(admin.listStations({ branchId: id })).rejects.toMatchObject(notFound);
    }
    for (const id of [floor.id, randomUUID()]) {
      await expect(
        admin.deleteFloor({ id, expectedUpdatedAt: floor.updatedAt })
      ).rejects.toMatchObject(notFound);
    }
    for (const id of [station.id, randomUUID()]) {
      await expect(admin.deleteStation({ id })).rejects.toMatchObject(notFound);
    }
    expect(await foreignDb.restaurantFloor.findUnique({ where: { id: floor.id } })).toEqual(floor);
    expect(
      await foreignDb.restaurantKitchenStation.findUnique({ where: { id: station.id } })
    ).toEqual(station);
  });
});
