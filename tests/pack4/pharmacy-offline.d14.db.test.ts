// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { seedDepartments } from '@/lib/test-support/departments';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const prefix = 'd14-' + randomUUID();
const home = prefix + '-home';
const other = prefix + '-other';
const target = { branchId: home + '-main', deviceId: home + '-device' };
const absent = { branchId: prefix + '-absent-branch', deviceId: prefix + '-absent-device' };

type Actor = 'owner' | 'foreignOwner' | 'manager' | 'cashier';
type Target = typeof target & { enrollmentToken?: string };
let scope: typeof import('@/lib/tenancy/scoped-db');
async function mount() {
  const { router } = await import('@/server/trpc');
  const { pharmacyOfflineRouter } = await import('@/server/routers/pharmacy-offline');
  return router({ pharmacyOffline: pharmacyOfflineRouter });
}
let mounted: Awaited<ReturnType<typeof mount>>;
type Caller = ReturnType<typeof mounted.createCaller>['pharmacyOffline'];

const calls = {
  reconnectLimit: (c, t) => c.reconnectLimit({ branchId: t.branchId }),
  setReconnectLimit: (c, t) => c.setReconnectLimit({ branchId: t.branchId, hours: 24 }),
  matchingUnpaidSales: (c, t) =>
    c.matchingUnpaidSales({ branchId: t.branchId, eventId: prefix + '-event' }),
  resolveCash: (c, t) =>
    c.resolveCash({
      branchId: t.branchId,
      eventId: prefix + '-event',
      outcome: 'REFUND',
      reason: 'Fixture refund',
      managerPin: '1234',
    }),
  counters: (c, t) => c.counters({ branchId: t.branchId }),
  preparationPlan: (c, t) => c.preparationPlan(t),
  receiptNumberGaps: (c, t) => c.receiptNumberGaps({ branchId: t.branchId }),
  refusedReceipts: (c, t) => c.refusedReceipts({ branchId: t.branchId }),
  offlineCashSelling: (c, t) => c.offlineCashSelling({ branchId: t.branchId }),
  setOfflineCashSelling: (c, t) =>
    c.setOfflineCashSelling({ branchId: t.branchId, enabled: false }),
  recordUnsentOfflineSale: (c, t) =>
    c.recordUnsentOfflineSale({
      ...t,
      commandId: prefix + '-command',
      sequence: 1,
      receiptNumber: 1,
      amountMinor: 10,
      soldAt: '2026-01-01T12:00:00.000Z',
      sealHash: null,
      outcome: 'OTHER',
      note: 'Fixture entry',
    }),
  enroll: (c, t) =>
    c.enroll({
      branchId: t.branchId,
      name: 'D14 fixture counter',
      enrollmentToken: t.enrollmentToken,
    }),
  rotate: (c, t) => c.rotate(t),
  revoke: (c, t) => c.revoke(t),
} satisfies Record<keyof Caller, (caller: Caller, input: Target) => Promise<unknown>>;
type Procedure = keyof typeof calls;
const procedures = Object.keys(calls) as Procedure[];
const deviceProcedures = [
  'preparationPlan',
  'recordUnsentOfflineSale',
  'rotate',
  'revoke',
] as const;

function organizationOf(actor: Actor) {
  return actor === 'foreignOwner' ? other : home;
}
function identity(actor: Actor) {
  const organizationId = organizationOf(actor);
  const id = prefix + '-' + actor;
  return {
    id,
    organizationId,
    organizationSlug: organizationId,
    organizationStatus: 'ACTIVE',
    name: id,
    email: id.toLowerCase() + '@example.test',
    department: 'PHARMACY',
    title: actor,
    role:
      actor === 'owner' || actor === 'foreignOwner' ? ('ADMIN' as const) : ('EMPLOYEE' as const),
    status: 'ACTIVE' as const,
  };
}

async function seed(tx: ScopedDb) {
  for (const org of [home, other]) {
    await tx.organization.create({
      data: {
        id: org,
        slug: org,
        displayName: org,
        legalName: org,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
      },
    });
    await scope.withOrganizationDefaults(tx, org, async (db) => {
      await seedDepartments(db, [org], ['PHARMACY']);
      for (const code of org === home ? ['main', 'assigned'] : ['main']) {
        await db.pharmacyBranch.create({
          data: {
            id: org + '-' + code,
            code,
            name: code,
            addressLine: 'Fixture road',
            city: 'Fixture city',
            provinceCode: 'PB',
          },
        });
      }
      const actors: Actor[] = org === home ? ['owner', 'manager', 'cashier'] : ['foreignOwner'];
      for (const actor of actors) {
        const { id, name, email, role, title, department, status } = identity(actor);
        const organizationRole = await db.organizationRole.create({
          data: {
            name: title,
            key: role === 'ADMIN' ? 'owner' : actor,
            isSystem: role === 'ADMIN',
            permissions: {
              create: {
                capability: actor === 'cashier' ? 'pharmacy:counter' : 'admin:access',
                effect: 'ALLOW',
              },
            },
          },
        });
        await db.user.create({
          data: {
            id,
            name,
            email,
            role,
            department,
            title,
            status,
            organizationRoleId: organizationRole.id,
          },
        });
        if (role === 'EMPLOYEE')
          await db.pharmacyBranchAssignment.create({
            data: {
              userId: id,
              branchId: actor === 'manager' ? home + '-assigned' : target.branchId,
            },
          });
      }
      await db.pharmacyRegisteredDevice.create({
        data: {
          id: org + '-device',
          name: 'Fixture',
          branchId: org + '-main',
          deviceSecretHash: randomBytes(32).toString('hex'),
          enrolledByActorId: identity(org === home ? 'owner' : 'foreignOwner').id,
        },
      });
    });
  }
}

// Each case owns a transaction. Rollback includes the fixtures and ordinary audit trail,
// including when an assertion fails. Only fixture setup uses platform scope.
const dbTest = it.extend<{ tx: ScopedDb }>({
  tx: async ({}, runCase) => {
    const rollback = new Error('D14 fixture complete');
    try {
      await scope.withPlatformDb(async (tx) => {
        await seed(tx);
        await runCase(tx);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    }
  },
});

type CallerOptions = { support?: boolean; wrap?: (db: ScopedDb) => ScopedDb };
function call(
  tx: ScopedDb,
  actor: Actor,
  procedure: Procedure,
  t: Target = target,
  options: CallerOptions = {}
) {
  const user = identity(actor);
  return scope.withOrganizationDefaults(tx, user.organizationId, async (db) => {
    const organization = await db.organization.findUniqueOrThrow({
      where: { id: user.organizationId },
    });
    const ctx: TRPCContext = {
      session: {
        expires: '2099-01-01T00:00:00.000Z',
        user: { ...user, isSupportSession: options.support },
      },
      organization,
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { db, detail: {} },
      entitlements: {
        organizationId: organization.id,
        vertical: 'PHARMACY',
        seatLimit: 10,
        activeSeats: 3,
        enabledModules: ['pharmacy-core', 'pharmacy-counter'],
        modules: [],
        limits: {},
      },
      db: options.wrap?.(db) ?? db,
    };
    return calls[procedure](mounted.createCaller(ctx).pharmacyOffline, t);
  });
}
async function refusal(callResult: Promise<unknown>) {
  try {
    await callResult;
    return null;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

// Includes devices from BOTH fixture businesses and domain audit records. Ordinary tRPC
// request/refusal audits have a path and are expected even for a refused request.
async function state(tx: ScopedDb) {
  async function tenantRows(organizationId: string) {
    return scope.withOrganizationDefaults(tx, organizationId, async (db) => ({
      devices: await db.pharmacyRegisteredDevice.findMany({ orderBy: { id: 'asc' } }),
      quotas: await db.pharmacyDeviceLotQuota.findMany({ orderBy: { id: 'asc' } }),
      commands: await db.pharmacyOfflineCommand.findMany({ orderBy: { id: 'asc' } }),
      leases: await db.pharmacyReceiptNumberLease.findMany({ orderBy: { id: 'asc' } }),
      sales: await db.pharmacySale.findMany({ orderBy: { id: 'asc' } }),
      records: await db.auditLog.findMany({ where: { path: null }, orderBy: { id: 'asc' } }),
    }));
  }
  // The same connection serves both snapshots, so finish one tenant scope before switching.
  const homeRows = await tenantRows(home);
  const otherRows = await tenantRows(other);
  expect(homeRows.devices.some((device) => device.id === target.deviceId)).toBe(true);
  expect(otherRows.devices.some((device) => device.id === other + '-device')).toBe(true);
  return { home: homeRows, other: otherRows };
}

// Replace only this resolver's transaction boundary. Authentication, ABAC and request
// auditing keep their own real, runtime-role transaction client.
function insideTransaction(work: (db: ScopedDb) => ScopedDb) {
  return (db: ScopedDb) =>
    new Proxy(db, {
      get(target, key) {
        if (key === '$transaction')
          return (run: (inner: ScopedDb) => Promise<unknown>) => run(work(db));
        return Reflect.get(target, key);
      },
    });
}

describe.skipIf(!databaseUrl)('D14 pharmacy offline router', () => {
  beforeAll(async () => {
    scope = await import('@/lib/tenancy/scoped-db');
    mounted = await mount();
    const [roles] = await scope.withPlatformDb(
      (db) => db.$queryRaw<
        { major: number; runtimeSafe: boolean; ownerSafe: boolean; separate: boolean }[]
      >`SELECT current_setting('server_version_num')::int / 10000 AS major,
       NOT (r.rolsuper OR r.rolbypassrls) AS "runtimeSafe",
       NOT (o.rolsuper OR o.rolbypassrls) AS "ownerSafe", r.oid <> o.oid AS separate
       FROM pg_database d JOIN pg_roles o ON o.oid=d.datdba JOIN pg_roles r ON r.rolname=current_user
       WHERE d.datname=current_database()`
    );
    expect(roles).toEqual({ major: 16, runtimeSafe: true, ownerSafe: true, separate: true });
  }, 60000);
  afterAll(async () => {
    await (await import('@/lib/db')).db.$disconnect();
  });

  for (const procedure of procedures) {
    dbTest(
      procedure +
        ' has the same refusal for a foreign or missing branch and preserves both businesses',
      async ({ tx }) => {
        const before = await state(tx);
        const denied = await refusal(call(tx, 'foreignOwner', procedure));
        expect(denied).toMatchObject({ code: 'FORBIDDEN' });
        expect(await refusal(call(tx, 'foreignOwner', procedure, absent))).toEqual(denied);
        expect(await state(tx)).toEqual(before);
      }
    );
  }

  for (const procedure of deviceProcedures) {
    dbTest(
      procedure + ' hides foreign and other-branch devices under the assigned branch',
      async ({ tx }) => {
        const before = await state(tx);
        for (const actor of ['foreignOwner', 'manager'] as const) {
          const branchId = actor === 'manager' ? home + '-assigned' : other + '-main';
          const denied = await refusal(
            call(tx, actor, procedure, { branchId, deviceId: target.deviceId })
          );
          expect(denied).toMatchObject({ code: 'NOT_FOUND' });
          expect(
            await refusal(call(tx, actor, procedure, { branchId, deviceId: absent.deviceId }))
          ).toEqual(denied);
        }
        expect(await state(tx)).toEqual(before);
      }
    );
  }

  // DEV-957 already covers the other seven admin:access denials.
  for (const procedure of [
    'refusedReceipts',
    'offlineCashSelling',
    'setOfflineCashSelling',
  ] as const) {
    dbTest(
      procedure + ' requires admin:access for an assigned cashier even when selling is off',
      async ({ tx }) => {
        const before = await state(tx);
        await expect(call(tx, 'cashier', procedure)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'You do not have permission for this action.',
        });
        expect(await state(tx)).toEqual(before);
      }
    );
  }

  // The remaining five unassigned-manager cases are in pharmacy-offline-enrolment.db.test.ts.
  for (const procedure of [
    'preparationPlan',
    'refusedReceipts',
    'rotate',
    'revoke',
    'setOfflineCashSelling',
  ] as const) {
    dbTest(
      procedure + ' refuses the unassigned manager without changing either business',
      async ({ tx }) => {
        const before = await state(tx);
        await expect(call(tx, 'manager', procedure)).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'branch_unavailable',
        });
        expect(await state(tx)).toEqual(before);
      }
    );
  }

  dbTest(
    'an assigned manager with admin:access cannot change the owner setting',
    async ({ tx }) => {
      const before = await state(tx);
      await expect(
        call(tx, 'manager', 'setOfflineCashSelling', { ...target, branchId: home + '-assigned' })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Only the owner can change this.',
      });
      expect(await state(tx)).toEqual(before);
    }
  );

  for (const procedure of [
    'enroll',
    'revoke',
    'rotate',
    'refusedReceipts',
    'setOfflineCashSelling',
  ] as const) {
    dbTest(
      procedure + ' refuses support acting as the owner and preserves business rows',
      async ({ tx }) => {
        const before = await state(tx);
        await expect(call(tx, 'owner', procedure, target, { support: true })).rejects.toMatchObject(
          {
            code: 'FORBIDDEN',
            message:
              procedure === 'setOfflineCashSelling'
                ? 'Only the owner can change this.'
                : SUPPORT_SESSION_REFUSED_MESSAGE,
          }
        );
        expect(await state(tx)).toEqual(before);
      }
    );
  }

  // Intended: support may run pharmacyOffline.recordUnsentOfflineSale (tests/fixtures/support-session-mutation-policy.ts:265).
  dbTest('support reaches the unsent-sale reconciliation resolver', async ({ tx }) => {
    const wrap = insideTransaction(() => {
      throw new Error('D14 stopped before reconciliation');
    });
    const denied = await refusal(
      call(tx, 'owner', 'recordUnsentOfflineSale', target, { support: true, wrap })
    );
    expect(denied).toEqual({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'D14 stopped before reconciliation',
    });
  });

  dbTest(
    'the shared branch guard gives one public refusal for either lookup result',
    async ({ tx }) => {
      async function withBranchResult(procedure: Procedure, row: { id: string } | null) {
        const wrap = insideTransaction(
          (db) =>
            new Proxy(db, {
              get(target, key) {
                if (key === 'pharmacyBranch') return { findFirst: async () => row };
                if (key === 'pharmacyBranchAssignment')
                  // OW3: branch reach reads the person's assignments with findMany.
                  return { findFirst: async () => null, findMany: async () => [] };
                return Reflect.get(target, key);
              },
            })
        );
        return refusal(call(tx, 'manager', procedure, absent, { wrap }));
      }
      const unavailable = [];
      const unassigned = [];
      for (const procedure of procedures) {
        const missing = await withBranchResult(procedure, null);
        expect(missing).toMatchObject({ code: 'FORBIDDEN' });
        unavailable.push({ procedure, refusal: missing });
        unassigned.push({
          procedure,
          refusal: await withBranchResult(procedure, { id: absent.branchId }),
        });
      }
      expect(unassigned).toEqual(unavailable);
    }
  );

  dbTest('enroll confirms the same ticket twice with only one device row', async ({ tx }) => {
    const before = await state(tx);
    const prepared = (await call(tx, 'owner', 'enroll')) as Awaited<ReturnType<Caller['enroll']>>;
    if (prepared.stage !== 'prepared') throw new Error('expected a prepared enrollment');
    expect(await state(tx)).toEqual(before);

    const confirmation = { ...target, enrollmentToken: prepared.enrollmentToken };
    const first = await call(tx, 'owner', 'enroll', confirmation);
    const afterFirst = await state(tx);
    expect(afterFirst.home.devices).toHaveLength(before.home.devices.length + 1);
    expect(await call(tx, 'owner', 'enroll', confirmation)).toEqual(first);
    expect(await state(tx)).toEqual(afterFirst);
  });

  dbTest('rotate writes a fresh credential for each identical owner request', async ({ tx }) => {
    const before = await state(tx);
    await call(tx, 'owner', 'rotate');
    const afterFirst = await state(tx);
    const device = afterFirst.home.devices.find((d) => d.id === target.deviceId);
    expect(device).toBeDefined();
    expect(afterFirst.home.devices).not.toEqual(before.home.devices);
    let repeatedWrites = 0;
    const wrap = insideTransaction((db) => {
      const devices = new Proxy(db.pharmacyRegisteredDevice, {
        get(delegate, method) {
          if (method === 'update')
            return async () => {
              repeatedWrites++;
              return device;
            };
          return Reflect.get(delegate, method);
        },
      });
      const guarded: ScopedDb = new Proxy(db, {
        get(target, key) {
          if (key === 'pharmacyRegisteredDevice') return devices;
          if (key === '$transaction')
            return (run: (inner: ScopedDb) => Promise<unknown>) => run(guarded);
          return Reflect.get(target, key);
        },
      });
      return guarded;
    });
    expect(await refusal(call(tx, 'owner', 'rotate', target, { wrap }))).toBeNull();
    expect(await state(tx)).toEqual(afterFirst);
    expect(repeatedWrites).toBe(1);
  });

  dbTest(
    'repeating the owner request to keep offline cash selling off is a no-op',
    async ({ tx }) => {
      const before = await state(tx);
      for (let attempt = 0; attempt < 2; attempt++) {
        await expect(call(tx, 'owner', 'setOfflineCashSelling')).resolves.toEqual({
          changed: false,
          setting: { enabled: false, available: false },
        });
      }
      expect(await state(tx)).toEqual(before);
    }
  );
});
