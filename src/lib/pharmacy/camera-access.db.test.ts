// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type * as Scoped from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { hasPharmacyCameraBranchAccess, pharmacyCameraBranchFilter } from './camera-access';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;

suite('camera branch access on migrated PostgreSQL', () => {
  const run = randomUUID();
  const org = `camera-a-${run}`;
  const otherOrg = `camera-b-${run}`;
  const staff = `camera-staff-${run}`;
  const colleague = `camera-colleague-${run}`;
  const admin = `camera-admin-${run}`;
  const owner = `camera-owner-${run}`;
  const holder = `camera-holder-${run}`;
  const branch = `assigned-${run}`;
  const inactiveAssignment = `inactive-assignment-${run}`;
  const sibling = `sibling-${run}`;
  const inactiveBranch = `inactive-branch-${run}`;
  const foreign = `foreign-${run}`;
  const createdOrganizations: string[] = [];
  let scoped: typeof Scoped;

  const tenant = <T>(organizationId: string, fn: (tx: Scoped.ScopedDb) => Promise<T>) =>
    scoped.withTenantDb(organizationId, fn, { skipDrain: true });

  beforeAll(async () => {
    assertDisposableRlsDatabase(url!, {});
    process.env.DATABASE_URL = url;
    scoped = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(scoped.withPlatformDb);
    for (const organizationId of [org, otherOrg]) {
      await scoped.withPlatformDb((db) =>
        db.organization.create({
          data: {
            id: organizationId,
            slug: organizationId,
            legalName: 'Synthetic Camera',
            displayName: 'Synthetic Camera',
            vertical: 'PHARMACY',
          },
        })
      );
      createdOrganizations.push(organizationId);
    }
    await scoped.withPlatformDb((db) => seedDepartments(db, [org], ['LEADERSHIP']));
    await tenant(org, async (db) => {
      const ownerRole = await db.organizationRole.create({
        data: { key: 'owner', name: 'Owner', isSystem: true },
      });
      for (const [id, role] of [
        [staff, 'EMPLOYEE'],
        [colleague, 'EMPLOYEE'],
        [admin, 'ADMIN'],
        [owner, 'ADMIN'],
        [holder, 'EMPLOYEE'],
      ] as const) {
        await db.user.create({
          data: {
            ...(id === owner ? { organizationRoleId: ownerRole.id } : {}),
            id,
            organizationId: org,
            role,
            name: 'Synthetic member',
            email: `${id}@example.test`,
            department: 'LEADERSHIP',
            title: 'Synthetic role',
          },
        });
      }
      await db.userPermissionOverride.create({
        data: {
          userId: holder,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW',
          reason: 'OW3 personal all-branches grant',
        },
      });
      for (const id of [branch, sibling, inactiveAssignment, inactiveBranch]) {
        await db.pharmacyBranch.create({ data: branchData(id, org, id !== inactiveBranch) });
      }
      for (const [branchId, userId, active] of [
        [branch, staff, true],
        [sibling, colleague, true],
        [inactiveAssignment, staff, false],
        [inactiveBranch, staff, true],
      ] as const) {
        await db.pharmacyBranchAssignment.create({
          data: { organizationId: org, branchId, userId, active },
        });
      }
    });
    await tenant(otherOrg, (db) =>
      db.pharmacyBranch.create({ data: branchData(foreign, otherOrg, true) })
    );
  }, 60_000);

  afterAll(async () => {
    for (const organizationId of createdOrganizations.reverse()) {
      await tenant(organizationId, async (db) => {
        await db.pharmacyBranch.deleteMany({ where: { organizationId } });
      });
      await scoped.withPlatformDb((db) =>
        db.organization.delete({ where: { id: organizationId } })
      );
    }
  });

  function branchData(id: string, organizationId: string, active: boolean) {
    return {
      id,
      organizationId,
      active,
      code: id,
      name: 'Synthetic branch',
      addressLine: 'Test',
      city: 'Test',
      provinceCode: 'PB',
    };
  }

  const actors = { EMPLOYEE: staff, ADMIN: admin, owner, holder } as const;

  function access(branchId: string, who: keyof typeof actors = 'EMPLOYEE') {
    const role = who === 'ADMIN' || who === 'owner' ? 'ADMIN' : 'EMPLOYEE';
    return tenant(org, (db) =>
      hasPharmacyCameraBranchAccess(db, {
        organizationId: org,
        branchId,
        user: { id: actors[who], organizationId: org, role },
      })
    );
  }

  function filteredIds(who: keyof typeof actors) {
    const role = who === 'ADMIN' || who === 'owner' ? 'ADMIN' : 'EMPLOYEE';
    return tenant(org, async (db) => {
      const where = await pharmacyCameraBranchFilter(db, {
        organizationId: org,
        user: { id: actors[who], organizationId: org, role },
      });
      const rows = await db.pharmacyBranch.findMany({
        where,
        select: { id: true },
      });
      return rows.map((r) => r.id).sort();
    });
  }

  it('allows staff assigned to the requested active branch', async () => {
    await expect(access(branch)).resolves.toBe(true);
  });

  it('refuses a mere local admin on an active branch without an assignment', async () => {
    await expect(access(sibling, 'ADMIN')).resolves.toBe(false);
    await expect(access(branch, 'ADMIN')).resolves.toBe(false);
    await expect(filteredIds('ADMIN')).resolves.toEqual([]);
  });

  it.each(['owner', 'holder'] as const)(
    'allows the %s on every active branch of the organization and no other',
    async (who) => {
      await expect(access(sibling, who)).resolves.toBe(true);
      await expect(access(branch, who)).resolves.toBe(true);
      await expect(access(inactiveBranch, who)).resolves.toBe(false);
      await expect(access(foreign, who)).resolves.toBe(false);
      await expect(filteredIds(who)).resolves.toEqual([branch, sibling, inactiveAssignment].sort());
    }
  );

  it('lists only the assigned active branch for assigned staff', async () => {
    await expect(filteredIds('EMPLOYEE')).resolves.toEqual([branch]);
  });

  it('does not use another member’s active assignment on a sibling branch', async () => {
    await expect(access(sibling)).resolves.toBe(false);
  });

  it('does not use a revoked assignment on an active branch', async () => {
    await expect(access(inactiveAssignment)).resolves.toBe(false);
  });

  it('does not admit assigned staff or an admin to an inactive branch', async () => {
    await expect(access(inactiveBranch)).resolves.toBe(false);
    await expect(access(inactiveBranch, 'ADMIN')).resolves.toBe(false);
  });

  it('does not admit a local admin to a foreign active branch', async () => {
    await expect(access(foreign, 'ADMIN')).resolves.toBe(false);
  });
});
