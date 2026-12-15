// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

const url = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const org = 'advice_access_test_' + randomUUID();
const otherOrg = 'advice_access_test_' + randomUUID();
let tenant: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let read: typeof import('./advice-access').readPharmacyAdviceAccess;

const none = { reorder: false, expiry: false };
const reorderOnly = { reorder: true, expiry: false };

async function actor(
  db: ScopedDb,
  role: 'ADMIN' | 'EMPLOYEE',
  operational: 'ALLOW' | 'DENY',
  financialExpiry: Date | null = null
) {
  const user = await db.user.create({
    data: {
      organizationId: org,
      role,
      name: 'Synthetic pharmacy user',
      email: `${randomUUID()}@example.test`,
      department: 'synthetic',
      title: 'Synthetic staff',
      permissionOverrides: {
        create: [
          {
            organizationId: org,
            capability: 'reports:operational',
            effect: operational,
            reason: 'Synthetic test',
          },
          {
            organizationId: org,
            capability: 'reports:financial',
            effect: 'ALLOW',
            expiresAt: financialExpiry,
            reason: 'Synthetic test',
          },
        ],
      },
    },
    select: {
      id: true,
      role: true,
      organizationId: true,
      name: true,
      email: true,
      department: true,
      title: true,
      status: true,
    },
  });
  return user;
}

function context(db: ScopedDb, user: Awaited<ReturnType<typeof actor>>): TRPCContext {
  return {
    db,
    session: {
      user: { ...user, organizationSlug: org, organizationStatus: 'ACTIVE' },
      expires: '2099-01-01T00:00:00.000Z',
    },
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-reports'],
      modules: [],
      limits: {},
      seatLimit: 4,
      activeSeats: 4,
    },
    audit: { detail: {} },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
  };
}

suite('advice access with persisted scoped permissions', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = url;
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await assertRlsEnforcingRole(withPlatformDb);
    tenant = withTenantDb;
    ({ readPharmacyAdviceAccess: read } = await import('./advice-access'));
    await withPlatformDb((db) =>
      db.organization.createMany({
        data: [org, otherOrg].map((id) => ({
          id,
          slug: id,
          legalName: 'Synthetic advice tenant',
          displayName: 'Synthetic advice tenant',
          vertical: 'PHARMACY',
          status: 'ACTIVE',
          deploymentMode: 'SHARED',
        })),
      })
    );
    await tenant(org, (db) =>
      db.organizationDepartment.create({
        data: { organizationId: org, key: 'synthetic', name: 'Synthetic department' },
      })
    );
  }, 60_000);

  it('applies active and expired overrides without showing expiry advice to employees', async () => {
    await tenant(org, async (db) => {
      const owner = await actor(db, 'ADMIN', 'ALLOW');
      const employee = await actor(db, 'EMPLOYEE', 'ALLOW');
      const expired = await actor(db, 'ADMIN', 'ALLOW', new Date('2000-01-01T00:00:00Z'));
      const denied = await actor(db, 'ADMIN', 'DENY');
      await expect(read(context(db, owner))).resolves.toEqual({ reorder: true, expiry: true });
      await expect(read(context(db, employee))).resolves.toEqual(reorderOnly);
      await expect(read(context(db, expired))).resolves.toEqual(reorderOnly);
      await expect(read(context(db, denied))).resolves.toEqual(none);
    });
  });

  it('cannot resolve another business’s permissions', async () => {
    const owner = await tenant(org, (db) => actor(db, 'ADMIN', 'ALLOW'));
    await expect(tenant(otherOrg, (db) => read(context(db, owner)))).resolves.toEqual(none);
  });
});
