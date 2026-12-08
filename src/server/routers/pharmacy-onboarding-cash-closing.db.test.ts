// @vitest-environment node
/**
 * DEV-958: the owner's onboarding choice "Close cash once a day / every shift" and the day-end
 * hour write the branch's own settings. The onboarding step calls the same two procedures as the
 * branch settings screen (`setCashMode`, then `saveDayEndHour`), so this runs those real routers,
 * in that order, as the owner would, and reads the branch back. Skipped unless TEST_DATABASE_URL
 * is set (PostgreSQL as a NOSUPERUSER NOBYPASSRLS runtime role).
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

const suffix = randomBytes(5).toString('hex');
const ids = {
  org: `org_ocn_${suffix}`,
  branch: `br_ocn_${suffix}`,
  owner: `user_ocn_owner_${suffix}`,
  cashier: `user_ocn_cashier_${suffix}`,
  ownerRole: `role_ocn_owner_${suffix}`,
  cashierRole: `role_ocn_cashier_${suffix}`,
};

let scoped: typeof import('@/lib/tenancy/scoped-db');
let trpcModule: typeof import('@/server/trpc');
let assignments: typeof import('./pharmacy-branch-assignments').pharmacyBranchAssignmentsRouter;
let sales: typeof import('./pharmacy-sales').pharmacySalesRouter;
let disconnect: (() => Promise<void>) | null = null;

function context(db: import('@/lib/tenancy/scoped-db').ScopedDb, userId: string) {
  return {
    db,
    organization: {
      id: ids.org,
      slug: ids.org,
      displayName: ids.org,
      legalName: ids.org,
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 10,
      isDemo: false,
      vertical: 'PHARMACY',
    },
    entitlements: {
      organizationId: ids.org,
      enabledModules: ['pharmacy-core', 'pharmacy-counter'],
      modules: [],
      limits: {},
      activeSeats: 2,
      seatLimit: 10,
    },
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        id: userId,
        organizationId: ids.org,
        organizationSlug: ids.org,
        organizationStatus: 'ACTIVE',
        status: 'ACTIVE',
        role: userId === ids.owner ? 'ADMIN' : 'EMPLOYEE',
        name: userId,
        email: `${userId}@example.test`,
        department: 'FIXTURE',
        title: 'Fixture',
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } as unknown as import('@/server/trpc').TRPCContext;
}

function act<T>(
  userId: string,
  run: (api: {
    cash: ReturnType<ReturnType<typeof trpcModule.router>['createCaller']>['cash'];
    day: ReturnType<ReturnType<typeof trpcModule.router>['createCaller']>['day'];
  }) => Promise<T>
) {
  return scoped.withTenantDb(
    ids.org,
    (db) => {
      const app = trpcModule.router({ cash: assignments, day: sales });
      const caller = app.createCaller(context(db, userId));
      return run({ cash: caller.cash, day: caller.day });
    },
    { timeout: 60_000, userId }
  );
}

const readBranch = () =>
  scoped.withTenantDb(ids.org, (db) =>
    db.pharmacyBranch.findUniqueOrThrow({
      where: { id: ids.branch },
      select: { cashShiftsEnabled: true, businessDayEndsAtHistory: true },
    })
  );

describeIfDatabase('DEV-958 onboarding cash closing choice', () => {
  beforeAll(async () => {
    scoped = await import('@/lib/tenancy/scoped-db');
    trpcModule = await import('@/server/trpc');
    ({ pharmacyBranchAssignmentsRouter: assignments } =
      await import('./pharmacy-branch-assignments'));
    ({ pharmacySalesRouter: sales } = await import('./pharmacy-sales'));
    const { seedDepartments } = await import('@/lib/test-support/departments');
    const { db } = await import('@/lib/db');
    disconnect = () => db.$disconnect();
    await scoped.withPlatformDb(async (tx) => {
      await tx.organization.create({
        data: {
          id: ids.org,
          slug: ids.org,
          displayName: ids.org,
          legalName: ids.org,
          status: 'ACTIVE',
          vertical: 'PHARMACY',
        },
      });
      await scoped.withOrganizationDefaults(tx, ids.org, async (inner) => {
        await seedDepartments(inner, [ids.org], ['FIXTURE']);
        await inner.organizationRole.create({
          data: {
            id: ids.ownerRole,
            key: 'owner',
            name: 'Owner',
            isSystem: true,
            permissions: { create: [{ capability: 'pharmacy:*', effect: 'ALLOW' }] },
          },
        });
        await inner.organizationRole.create({
          data: {
            id: ids.cashierRole,
            key: 'cashier',
            name: 'Cashier',
            isSystem: true,
            permissions: { create: [{ capability: 'pharmacy:counter', effect: 'ALLOW' }] },
          },
        });
        for (const [id, role, orgRole] of [
          [ids.owner, 'ADMIN', ids.ownerRole],
          [ids.cashier, 'EMPLOYEE', ids.cashierRole],
        ] as const)
          await inner.user.create({
            data: {
              id,
              name: id,
              email: `${id}@example.test`,
              department: 'FIXTURE',
              title: 'Fixture',
              role,
              status: 'ACTIVE',
              organizationRoleId: orgRole,
            },
          });
        await inner.pharmacyBranch.create({
          data: {
            id: ids.branch,
            code: 'OCN',
            name: 'Main branch',
            addressLine: 'Fixture road',
            city: 'Fixture city',
            provinceCode: 'PB',
          },
        });
        await inner.pharmacyBranchAssignment.createMany({
          data: [ids.owner, ids.cashier].map((userId) => ({ branchId: ids.branch, userId })),
        });
      });
    });
  }, 60_000);

  // The audit trail of the run is retained by design, so the run's own uniquely named rows stay.
  afterAll(async () => {
    await disconnect?.();
  });

  it('starts as closing cash once a day, ending the day at midnight', async () => {
    const branch = await readBranch();
    expect(branch.cashShiftsEnabled).toBe(false);
    const rows = await act(ids.owner, (api) => api.cash.cashModes());
    expect(rows).toEqual([
      { id: ids.branch, name: 'Main branch', code: 'OCN', cashShiftsEnabled: false },
    ]);
    const hour = await act(ids.owner, (api) => api.day.dayEndHour({ branchId: ids.branch }));
    expect(hour).toMatchObject({ scheduledHour: 0, dayEndsAtHour: 0 });
  });

  it('writes the owner’s "every shift" choice and day-end hour to the branch', async () => {
    await act(ids.owner, async (api) => {
      // Exactly what the onboarding step does, in its order.
      await api.cash.setCashMode({ branchId: ids.branch, enabled: true });
      const current = await api.day.dayEndHour({ branchId: ids.branch });
      await api.day.saveDayEndHour({
        branchId: ids.branch,
        revision: current.revision,
        dayEndsAtHour: 4,
      });
    });
    const branch = await readBranch();
    expect(branch.cashShiftsEnabled).toBe(true);
    expect(branch.businessDayEndsAtHistory).toEqual([expect.objectContaining({ hour: 4 })]);
    const hour = await act(ids.owner, (api) => api.day.dayEndHour({ branchId: ids.branch }));
    expect(hour.scheduledHour).toBe(4);
    const rows = await act(ids.owner, (api) => api.cash.cashModes());
    expect(rows?.[0]?.cashShiftsEnabled).toBe(true);
  });

  it('writes the "once a day" choice back, through the same setting', async () => {
    await act(ids.owner, (api) => api.cash.setCashMode({ branchId: ids.branch, enabled: false }));
    expect((await readBranch()).cashShiftsEnabled).toBe(false);
  });

  it('does not let a cashier change how the pharmacy closes cash', async () => {
    await expect(
      act(ids.cashier, (api) => api.cash.setCashMode({ branchId: ids.branch, enabled: true }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect((await readBranch()).cashShiftsEnabled).toBe(false);
    await expect(act(ids.cashier, (api) => api.cash.cashModes())).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});
