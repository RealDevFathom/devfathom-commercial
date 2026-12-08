// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedDepartments } from '@/lib/test-support/departments';
import type { TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

/**
 * OW4: owner-level pharmacy reports reach only the branches a person reaches. A role ADMIN who
 * holds every report right is NOT organisation-wide: they see the branches they are assigned to.
 * The owner and a holder of the all-branches grant see the whole business.
 */
const url = process.env.TEST_DATABASE_URL;
const org = 'ow4rep_' + randomUUID().slice(0, 8);
const branchA = org + '_a';
const branchB = org + '_b';
type Who = 'admin' | 'owner' | 'holder' | 'unassigned';
const period = { from: '2026-11-01', to: '2026-11-07' };

let trpc: typeof import('@/server/trpc');
let reports: typeof import('@/server/routers/pharmacy-reports').pharmacyReportsRouter;
let scope: typeof import('@/lib/tenancy/scoped-db');
let client: typeof import('@/lib/db').db;

function caller(db: ScopedDb, who: Who) {
  const id = org + '_' + who;
  const app = trpc.router({ pharmacyReports: reports });
  return app.createCaller({
    db,
    organization: {
      id: org,
      slug: org,
      displayName: org,
      legalName: org,
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'USD',
      seatLimit: 10,
      isDemo: false,
      vertical: 'PHARMACY',
    },
    entitlements: {
      organizationId: org,
      enabledModules: ['pharmacy-core', 'pharmacy-reports'],
      modules: [],
      limits: {},
      activeSeats: 4,
      seatLimit: 10,
    },
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        id,
        organizationId: org,
        organizationSlug: org,
        organizationStatus: 'ACTIVE',
        status: 'ACTIVE',
        role: 'ADMIN',
        name: who,
        email: id + '@example.test',
        department: 'LEADERSHIP',
        title: who,
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } satisfies TRPCContext).pharmacyReports;
}

async function seed(db: ScopedDb) {
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      displayName: org,
      legalName: org,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      timezone: 'UTC',
    },
  });
  await scope.withOrganizationDefaults(db, org, async (tx) => {
    await seedDepartments(tx, [org], ['LEADERSHIP']);
    await tx.organizationRole.create({
      data: { id: org + '_owner_role', key: 'owner', name: 'Owner', isSystem: true },
    });
    for (const branchId of [branchA, branchB]) {
      await tx.pharmacyBranch.create({
        data: {
          id: branchId,
          code: branchId.slice(-1),
          name: 'Branch ' + branchId.slice(-1),
          addressLine: 'Fixture road',
          city: 'Fixture city',
          provinceCode: 'PB',
        },
      });
    }
    for (const who of ['admin', 'owner', 'holder', 'unassigned'] as const) {
      const id = org + '_' + who;
      await tx.user.create({
        data: {
          id,
          department: 'LEADERSHIP',
          title: who,
          name: who,
          email: id + '@example.test',
          role: 'ADMIN',
          status: 'ACTIVE',
          ...(who === 'owner' ? { organizationRoleId: org + '_owner_role' } : {}),
        },
      });
      // Every person holds every report right; only reach differs.
      await tx.userPermissionOverride.createMany({
        data: [
          'admin:access',
          'reports:operational',
          'reports:financial',
          ...(who === 'holder' ? ['pharmacy:all-branches'] : []),
        ].map((capability) => ({
          organizationId: org,
          userId: id,
          capability,
          effect: 'ALLOW' as const,
          reason: 'OW4 fixture',
        })),
      });
      if (who === 'admin')
        await tx.pharmacyBranchAssignment.create({
          data: { organizationId: org, branchId: branchA, userId: id },
        });
    }
  });
}

async function inFixture<T>(who: Who, run: (api: ReturnType<typeof caller>) => Promise<T>) {
  const rollback = new Error('rollback OW4 reports fixture');
  let result!: T;
  try {
    await scope.withPlatformDb(async (tx) => {
      await seed(tx);
      result = await scope.withOrganizationDefaults(tx, org, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_user_id', ${org + '_' + who}, true)`;
        return run(caller(db, who));
      });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result;
}

async function refusal(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
  return null;
}

describe.skipIf(!url)('OW4 pharmacy reports branch reach on PostgreSQL 16', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(url!);
    process.env.DATABASE_URL = url;
    ({ db: client } = await import('@/lib/db'));
    scope = await import('@/lib/tenancy/scoped-db');
    trpc = await import('@/server/trpc');
    ({ pharmacyReportsRouter: reports } = await import('@/server/routers/pharmacy-reports'));
    const [roles] = await client.$queryRaw<object[]>`
      SELECT current_setting('server_version_num')::int / 10000 AS version,
             runtime.rolsuper OR runtime.rolbypassrls AS "runtimeBypass"
      FROM pg_roles runtime WHERE runtime.rolname=current_user`;
    expect(roles).toEqual({ version: 16, runtimeBypass: false });
  }, 30_000);
  afterAll(async () => {
    await client?.$disconnect();
  });

  it('the dashboard of a mere administrator lists only their assigned branch', async () => {
    const result = await inFixture('admin', (api) => api.branches({ dashboard: true }));
    expect(result.branches.map((branch) => branch.id)).toEqual([branchA]);
  });

  it.each(['owner', 'holder'] as const)(
    'the dashboard of the %s lists every branch',
    async (who) => {
      const result = await inFixture(who, (api) => api.branches({ dashboard: true }));
      expect(result.branches.map((branch) => branch.id).sort()).toEqual([branchA, branchB]);
    }
  );

  it('an administrator with no assignment sees no branch', async () => {
    const result = await inFixture('unassigned', (api) => api.branches({ dashboard: true }));
    expect(result.branches).toEqual([]);
  });

  it('an unfiltered owner-level report covers only the assigned branch for a mere administrator', async () => {
    await expect(inFixture('admin', (api) => api.marketing(period))).resolves.toBeDefined();
    const none = await inFixture('unassigned', (api) => refusal(api.marketing(period)));
    expect(none).toEqual({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
  });

  it('a branch the administrator is not assigned to is refused exactly like an absent one', async () => {
    await inFixture('admin', async (api) => {
      const outside = await refusal(api.marketing({ ...period, branchId: branchB }));
      const absent = await refusal(api.marketing({ ...period, branchId: org + '_nowhere' }));
      expect(outside).toEqual({
        code: 'FORBIDDEN',
        message: 'Branch is outside your report scope.',
      });
      expect(outside).toEqual(absent);
      const preview = await refusal(api.winBackPreview({ branchId: branchB, page: 1 }));
      expect(preview).toEqual(outside);
    });
  });

  it.each(['owner', 'holder'] as const)(
    'the %s reads an owner-level report for any branch',
    async (who) => {
      await inFixture(who, async (api) => {
        await expect(api.marketing({ ...period, branchId: branchB })).resolves.toBeDefined();
        await expect(api.marketing(period)).resolves.toBeDefined();
      });
    }
  );

  it('the digest settings of a mere administrator offer only their branch', async () => {
    const overview = await inFixture('admin', (api) => api.digestOverview());
    expect(overview.branches.map((branch) => branch.id)).toEqual([branchA]);
  });

  it('the branch comparison covers only the reached branches', async () => {
    const own = await inFixture('admin', (api) =>
      api.branchComparison({ from: period.from, to: period.to })
    );
    expect(JSON.stringify(own)).not.toContain(branchB);
    const all = await inFixture('owner', (api) =>
      api.branchComparison({ from: period.from, to: period.to })
    );
    expect(JSON.stringify(all)).toContain(branchB);
  });
});
