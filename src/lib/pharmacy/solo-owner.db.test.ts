// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { isSoloPharmacyOwner } from './solo-owner';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const suffix = randomUUID();
const organizations = {
  home: `solo-home-${suffix}`,
  other: `solo-other-${suffix}`,
};
const ownerId = `solo-owner-${suffix}`;
const colleagueId = `solo-colleague-${suffix}`;
const outsideMemberId = `solo-outside-${suffix}`;
type Scoped = typeof import('@/lib/tenancy/scoped-db');
let withTenantDb: Scoped['withTenantDb'];
let withPlatformDb: Scoped['withPlatformDb'];
let disconnect: (() => Promise<void>) | undefined;
const seededOrganizations: string[] = [];

function eligible(organizationId = organizations.home, actorOrganizationId = organizations.home) {
  return withTenantDb(organizationId, (db) =>
    isSoloPharmacyOwner(db, { organizationId, actorId: ownerId, actorOrganizationId })
  );
}

describe.skipIf(!runtimeUrl)('isSoloPharmacyOwner under restricted PostgreSQL', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!);
    vi.stubEnv('DATABASE_URL', runtimeUrl);
    ({ withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db'));
    const client = await import('@/lib/db');
    disconnect = () => client.db.$disconnect();
    await assertRlsEnforcingRole(withPlatformDb);

    for (const id of Object.values(organizations)) {
      await withPlatformDb((db) =>
        db.organization.create({
          data: {
            id,
            slug: id,
            legalName: 'Synthetic pharmacy',
            displayName: 'Synthetic pharmacy',
            vertical: 'PHARMACY',
            status: 'ACTIVE',
          },
        })
      );
      seededOrganizations.push(id);
      await withTenantDb(id, async (db) => {
        await seedDepartments(db, [id], ['PHARMACY']);
        const actorId = id === organizations.home ? ownerId : outsideMemberId;
        const role = await db.organizationRole.create({
          data: { organizationId: id, key: 'owner', name: 'Owner', isSystem: true },
        });
        await db.user.create({
          data: {
            id: actorId,
            organizationId: id,
            organizationRoleId: role.id,
            name: 'Synthetic owner',
            email: `${actorId}@example.test`,
            role: 'ADMIN',
            department: 'PHARMACY',
            title: 'Owner',
          },
        });
      });
    }
    await withTenantDb(organizations.home, (db) =>
      db.user.create({
        data: {
          id: colleagueId,
          organizationId: organizations.home,
          name: 'Synthetic colleague',
          email: `${colleagueId}@example.test`,
          status: 'INVITED',
          department: 'PHARMACY',
          title: 'Staff',
        },
      })
    );
  }, 30_000);

  afterAll(async () => {
    try {
      for (const id of seededOrganizations) {
        await withTenantDb(id, (db) => db.user.deleteMany({ where: { organizationId: id } }));
        await withPlatformDb((db) => db.organization.delete({ where: { id } }));
      }
    } finally {
      await disconnect?.();
      vi.unstubAllEnvs();
    }
  });

  it('counts active and on-leave members, but not invited or inactive members or another tenant', async () => {
    await expect(eligible()).resolves.toBe(true);

    for (const [status, expected] of [
      ['ACTIVE', false],
      ['ON_LEAVE', false],
      ['INACTIVE', true],
    ] as const) {
      await withTenantDb(organizations.home, async (db) => {
        await db.user.update({ where: { id: colleagueId }, data: { status } });
        try {
          await expect(
            isSoloPharmacyOwner(db, {
              organizationId: organizations.home,
              actorOrganizationId: organizations.home,
              actorId: ownerId,
            }),
            `colleague is ${status}`
          ).resolves.toBe(expected);
        } finally {
          await db.user.update({ where: { id: colleagueId }, data: { status: 'INVITED' } });
        }
      });
    }
  });

  it('refuses when the session organization differs from the requested organization', async () => {
    await expect(eligible(organizations.other)).resolves.toBe(false);
  });

  it('cannot see a different tenant’s owner through the restricted client', async () => {
    await expect(
      withTenantDb(organizations.other, (db) =>
        isSoloPharmacyOwner(db, {
          organizationId: organizations.home,
          actorOrganizationId: organizations.home,
          actorId: ownerId,
        })
      )
    ).resolves.toBe(false);
  });

  it('rechecks the live owner row instead of trusting an earlier decision', async () => {
    await withTenantDb(organizations.home, async (db) => {
      const input = {
        organizationId: organizations.home,
        actorOrganizationId: organizations.home,
        actorId: ownerId,
      };
      await expect(isSoloPharmacyOwner(db, input)).resolves.toBe(true);

      await db.user.update({ where: { id: ownerId }, data: { status: 'ON_LEAVE' } });
      try {
        await expect(isSoloPharmacyOwner(db, input)).resolves.toBe(false);
      } finally {
        await db.user.update({ where: { id: ownerId }, data: { status: 'ACTIVE' } });
      }
    });
  });

  it('refuses a live procurement deny until the precise expiry instant', async () => {
    const expiresAt = new Date('2030-06-01T12:00:00.000Z');
    await withTenantDb(organizations.home, async (db) => {
      const override = await db.userPermissionOverride.create({
        data: {
          organizationId: organizations.home,
          userId: ownerId,
          capability: 'pharmacy:procurement',
          effect: 'DENY',
          reason: 'Synthetic expiry fixture',
          expiresAt,
        },
      });
      const input = {
        organizationId: organizations.home,
        actorOrganizationId: organizations.home,
        actorId: ownerId,
      };

      vi.useFakeTimers({ toFake: ['Date'] });
      try {
        vi.setSystemTime(expiresAt.getTime() - 1);
        await expect(isSoloPharmacyOwner(db, input)).resolves.toBe(false);

        vi.setSystemTime(expiresAt);
        await expect(isSoloPharmacyOwner(db, input)).resolves.toBe(true);
      } finally {
        vi.useRealTimers();
        await db.userPermissionOverride.delete({ where: { id: override.id } });
      }
    });
  });
});
