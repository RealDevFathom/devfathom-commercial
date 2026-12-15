// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/db/rls-role';
import { seedDepartments } from '@/lib/test-support/departments';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const prefix = `d1_${randomUUID()}`;
const orgA = `${prefix}_a`;
const orgB = `${prefix}_b`;
const assigned = { organizationId: orgA, userId: `${prefix}_assigned` };
const unassigned = { organizationId: orgA, userId: `${prefix}_unassigned` };
const noGrants = { organizationId: orgA, userId: `${prefix}_no_grants` };
const inactive = { organizationId: orgA, userId: `${prefix}_inactive` };
const outsider = { organizationId: orgB, userId: `${prefix}_outsider` };
type MemberKey = typeof assigned;

async function seed(db: ScopedDb) {
  const organizationIds = [orgA, orgB];
  await db.organization.createMany({
    data: organizationIds.map((id) => ({
      id,
      slug: id,
      legalName: id,
      displayName: id,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
    })),
  });
  await seedDepartments(db, organizationIds, ['Pharmacy']);
  await db.user.createMany({
    data: [assigned, unassigned, noGrants, outsider, inactive].map(
      ({ organizationId, userId }) => ({
        organizationId,
        id: userId,
        name: userId,
        email: `${userId}@example.test`,
        department: 'Pharmacy',
        title: 'Fixture member',
        status: userId === inactive.userId ? 'INACTIVE' : 'ACTIVE',
      })
    ),
  });
  await db.userPermissionOverride.createMany({
    data: [
      ...[assigned, unassigned].flatMap((member) =>
        ['pharmacy:counter', 'pharmacy:manage'].map((capability) => ({ ...member, capability }))
      ),
      { ...outsider, capability: 'pharmacy:inventory' },
    ].map((grant) => ({ ...grant, effect: 'ALLOW', reason: 'D1 navigation fixture' })),
  });
  const branch = await db.pharmacyBranch.create({
    data: {
      organizationId: orgA,
      code: 'D1',
      name: 'Fixture branch',
      addressLine: 'Test site',
      city: 'Test city',
      provinceCode: 'PB',
    },
  });
  await db.pharmacyBranchAssignment.createMany({
    data: [assigned, noGrants].map((member) => ({ ...member, branchId: branch.id })),
  });
}

async function loadRuntime() {
  const { db } = await import('@/lib/db');
  const { withTenantDb, withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  const { appRouter } = await import('@/server/routers/_app');
  return { db, withTenantDb, withPlatformDb, appRouter };
}

describe.skipIf(!runtimeUrl)('D1 pharmacyAccess.navigation under the runtime role', () => {
  let runtime: Awaited<ReturnType<typeof loadRuntime>>;
  let seeded = false;

  beforeAll(async () => {
    assertDisposableRlsDatabase(runtimeUrl!);
    vi.stubEnv('DATABASE_URL', runtimeUrl);
    runtime = await loadRuntime();
    await assertRlsEnforcingRole((sql) => runtime.db.$queryRawUnsafe(sql));
    expect(
      await runtime.db.$queryRaw`
      SELECT current_setting('server_version_num')::int / 10000 AS major,
             owner.rolname <> current_user AS distinct_roles,
             owner.rolsuper AS owner_super, owner.rolbypassrls AS owner_bypass
      FROM pg_database d JOIN pg_roles owner ON owner.oid = d.datdba
      WHERE d.datname = current_database()
    `
    ).toEqual([{ major: 16, distinct_roles: true, owner_super: false, owner_bypass: false }]);
    await runtime.withPlatformDb(seed);
    seeded = true;
  }, 60_000);

  afterAll(async () => {
    try {
      if (seeded) {
        await runtime.withPlatformDb(async (db) => {
          await db.pharmacyBranch.deleteMany({ where: { organizationId: orgA } });
          await db.organization.deleteMany({ where: { id: { in: [orgA, orgB] } } });
        });
      }
    } finally {
      await runtime?.db.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  function navigate(member: MemberKey | null, key?: MemberKey) {
    const organizationId = member?.organizationId ?? orgA;
    return runtime.withTenantDb(
      organizationId,
      async (db) => {
        const user = member
          ? await db.user.findUniqueOrThrow({
              where: { id: member.userId },
              select: {
                id: true,
                organizationId: true,
                role: true,
                status: true,
                department: true,
                title: true,
                name: true,
                email: true,
              },
            })
          : null;
        const caller = runtime.appRouter.createCaller({
          db,
          session: user
            ? {
                user: { ...user, organizationSlug: organizationId, organizationStatus: 'ACTIVE' },
                expires: '2099-01-01T00:00:00Z',
              }
            : null,
          organization: null,
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
          entitlements: {
            organizationId,
            vertical: 'PHARMACY',
            enabledModules: ['pharmacy-core', 'pharmacy-counter'],
            activeSeats: 1,
            seatLimit: 10,
            modules: [],
            limits: {},
          },
        });
        try {
          return await caller.pharmacyAccess.navigation(key);
        } finally {
          // PostgreSQL assigns a transaction ID for a row write. Check before a refusal rolls back.
          expect(
            await db.$queryRaw`SELECT pg_current_xact_id_if_assigned() IS NULL AS "readOnly"`
          ).toEqual([{ readOnly: true }]);
        }
      },
      { userId: member?.userId }
    );
  }

  const refusal = { code: 'FORBIDDEN', message: 'Access is read for the signed-in member only.' };

  it('returns only the other business member’s own inventory grant and refuses foreign and missing tenants identically', async () => {
    await expect(navigate(outsider)).resolves.toEqual({
      ...outsider,
      capabilities: ['pharmacy:inventory'],
      reportsGranted: false,
    });
    for (const key of [
      assigned,
      { ...outsider, organizationId: orgA },
      { ...outsider, organizationId: `${prefix}_missing` },
    ]) {
      await expect(navigate(outsider, key)).rejects.toMatchObject(refusal);
    }
  });

  it('refuses a colleague at an unassigned branch and a missing member identically', async () => {
    for (const key of [assigned, { ...assigned, userId: `${prefix}_missing` }]) {
      await expect(navigate(unassigned, key)).rejects.toMatchObject(refusal);
    }
  });

  it('returns branch-dependent decisions only to the assigned member with the same grants', async () => {
    await expect(navigate(assigned, assigned)).resolves.toEqual({
      ...assigned,
      reportsGranted: false,
      capabilities: [
        'reports:operational',
        'pharmacy:counter',
        'pharmacy:close',
        'pharmacy:manage',
      ],
    });
    await expect(navigate(unassigned, unassigned)).resolves.toEqual({
      ...unassigned,
      reportsGranted: false,
      capabilities: ['pharmacy:manage'],
    });
  });

  it('returns no capabilities to a signed-in member with an assignment but no grants', async () => {
    await expect(navigate(noGrants, noGrants)).resolves.toEqual({
      ...noGrants,
      reportsGranted: false,
      capabilities: [],
    });
  });

  it('refuses an inactive member reading their own key', async () => {
    await expect(navigate(inactive, inactive)).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Your account is no longer active. Contact your workspace administrator.',
    });
  });

  it('requires a signed-in member even when the requested key exists', async () => {
    await expect(navigate(null, assigned)).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
      message: 'You must be logged in to access this resource',
    });
  });
});
