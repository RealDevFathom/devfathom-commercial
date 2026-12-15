import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { deleteTable, updateTable } from './floor';
import { assignServer, setSectionTables } from './sections';
import { createStation, deleteStation, updateStation } from './stations';

const url = process.env.TEST_DATABASE_URL;
const orgId = 'n1_' + randomUUID();
const branchId = 'branch_' + randomUUID();
let db: ScopedDb;

describe.runIf(url)('N1 restaurant floor transactions', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { withPlatformDb, createTenantDb } = await import('@/lib/tenancy/scoped-db');
    await withPlatformDb(async (tx) => {
      const roles = await tx.$queryRaw<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>`
        SELECT rolsuper, rolbypassrls FROM pg_roles
        WHERE rolname = current_user OR oid = (SELECT relowner FROM pg_class WHERE oid = 'restaurant_server_sections'::regclass)`;
      expect(roles).toEqual(Array(2).fill({ rolsuper: false, rolbypassrls: false }));
      await tx.organization.create({
        data: {
          id: orgId,
          slug: orgId,
          displayName: 'Fixture',
          legalName: 'Fixture',
          status: 'ACTIVE',
        },
      });
    });
    db = createTenantDb(orgId);
    await db.restaurantBranch.create({ data: { id: branchId, name: 'Fixture' } });
  });

  it('commits exactly one replacement for the version both editors saw', async () => {
    const section = await db.restaurantServerSection.create({
      data: { branchId, name: 'Section' },
    });
    const floor = await db.restaurantFloor.create({ data: { branchId, name: 'Floor' } });
    const tables = await Promise.all(
      ['A', 'B'].map((code) =>
        db.restaurantTable.create({ data: { floorId: floor.id, code, capacity: 2 } })
      )
    );
    const saves = await Promise.allSettled(
      tables.map((table) => setSectionTables(db, section.id, [table.id], section.updatedAt))
    );
    expect(saves.filter((result) => result.status === 'rejected')).toMatchObject([
      { reason: { reason: 'VERSION_CONFLICT' } },
    ]);
    const winner = saves.findIndex((result) => result.status === 'fulfilled');
    expect(
      await db.restaurantServerSectionTable.findMany({
        where: { sectionId: section.id },
        select: { tableId: true },
      })
    ).toEqual([{ tableId: tables[winner].id }]);
  });

  it('requires the version read by the seating editor for changes and deletes', async () => {
    const floor = await db.restaurantFloor.create({ data: { branchId, name: 'Patio' } });
    const table = await db.restaurantTable.create({
      data: { floorId: floor.id, code: 'T', capacity: 2 },
    });
    const edited = await updateTable(db, table.id, {
      expectedUpdatedAt: table.updatedAt,
      capacity: 4,
    });
    await expect(
      updateTable(db, table.id, { expectedUpdatedAt: table.updatedAt, capacity: 6 })
    ).rejects.toMatchObject({ reason: 'VERSION_CONFLICT' });
    await expect(deleteTable(db, table.id, table.updatedAt)).rejects.toMatchObject({
      reason: 'VERSION_CONFLICT',
    });
    expect(await deleteTable(db, table.id, edited.updatedAt)).toMatchObject({ capacity: 4 });
  });

  it('uses the same refusal for missing and ineligible section references', async () => {
    const other = await db.restaurantBranch.create({ data: { name: 'Second branch' } });
    const section = await db.restaurantServerSection.create({ data: { branchId, name: 'Dining' } });
    const floor = await db.restaurantFloor.create({
      data: { branchId: other.id, name: 'Second floor' },
    });
    const table = await db.restaurantTable.create({
      data: { floorId: floor.id, code: 'T', capacity: 2 },
    });
    for (const tableId of [table.id, randomUUID()]) {
      await expect(
        setSectionTables(db, section.id, [tableId], section.updatedAt)
      ).rejects.toMatchObject({ reason: 'TABLE_NOT_FOUND', message: 'Table not found.' });
    }
    const staff = await db.restaurantStaffProfile.create({
      data: { primaryBranchId: other.id, displayName: 'Second server', status: 'ACTIVE' },
    });
    const inactive = await db.restaurantStaffProfile.create({
      data: { primaryBranchId: branchId, displayName: 'Inactive server', status: 'SUSPENDED' },
    });
    for (const staffProfileId of [staff.id, inactive.id, randomUUID()]) {
      await expect(
        assignServer(db, {
          sectionId: section.id,
          staffProfileId,
          businessDate: new Date('2026-12-01'),
        })
      ).rejects.toMatchObject({ reason: 'STAFF_NOT_FOUND', message: 'Staff profile not found.' });
    }
    expect(
      await db.restaurantServerSection.findUniqueOrThrow({ where: { id: section.id } })
    ).toMatchObject({ updatedAt: section.updatedAt });
  });

  it('preserves the first active fallback until a replacement is promoted', async () => {
    const station = await createStation(db, { branchId, name: 'Kitchen', isDefault: false });
    expect(station.isDefault).toBe(true);
    await expect(updateStation(db, station.id, { active: false })).rejects.toMatchObject({
      reason: 'INVALID',
    });
    await expect(deleteStation(db, station.id)).rejects.toMatchObject({
      reason: 'DEFAULT_CONFLICT',
    });
    const replacement = await createStation(db, { branchId, name: 'Expo', isDefault: true });
    await deleteStation(db, station.id);
    expect(
      await db.restaurantKitchenStation.findMany({
        where: { branchId, isDefault: true, active: true },
        select: { id: true },
      })
    ).toEqual([{ id: replacement.id }]);
  });
});
