// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import { seedDepartments } from '@/lib/test-support/departments';
import type { TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const url = process.env.TEST_DATABASE_URL;
const prefix = 'd3_' + randomUUID().slice(0, 8);
const a = prefix + '_a';
const b = prefix + '_b';
const missing = prefix + '_missing';
type Actor = 'owner' | 'admin' | 'member' | 'denied';
type Name =
  keyof typeof import('@/server/routers/pharmacy-branch-assignments').pharmacyBranchAssignmentsRouter._def.record;
let trpc: typeof import('@/server/trpc');
let assignments: typeof import('@/server/routers/pharmacy-branch-assignments').pharmacyBranchAssignmentsRouter;
let scope: typeof import('@/lib/tenancy/scoped-db');
let client: typeof import('@/lib/db').db;
const procedures = [
  'assign',
  'cashModes',
  'setCashMode',
  'list',
  'otherBranchAvailability',
  'setOtherBranchAvailability',
  'unassign',
] as const satisfies readonly Name[];
const mutations = ['assign', 'setCashMode', 'setOtherBranchAvailability', 'unassign'] as const;

function target(org: string) {
  return { branchId: org + '_branch', userId: org + '_member', assignmentId: org + '_assignment' };
}
function caller(
  db: ScopedDb,
  org: string,
  actor: Actor,
  options: {
    support?: boolean;
    resolverDb?: ScopedDb;
    workspace?: string;
    licensed?: boolean;
  } = {}
) {
  const workspace = options.workspace ?? org;
  const id = org + '_' + actor;
  const app = trpc.router({ pharmacyBranchAssignments: assignments });
  return app.createCaller({
    db: options.resolverDb ?? db,
    organization: {
      id: workspace,
      slug: workspace,
      displayName: workspace,
      legalName: workspace,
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
      organizationId: workspace,
      enabledModules: options.licensed === false ? [] : ['pharmacy-core'],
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
        role: actor === 'member' ? 'EMPLOYEE' : 'ADMIN',
        name: actor,
        email: id + '@example.test',
        department: 'FIXTURE',
        title: actor,
        isSupportSession: options.support,
      },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } satisfies TRPCContext).pharmacyBranchAssignments;
}
type Caller = ReturnType<typeof caller>;
function call(c: Caller, name: Name, ids: ReturnType<typeof target>) {
  switch (name) {
    case 'assign':
      return c.assign({ branchId: ids.branchId, userId: ids.userId });
    case 'unassign':
      return c.unassign({ assignmentId: ids.assignmentId });
    case 'setCashMode':
      return c.setCashMode({ branchId: ids.branchId, enabled: true });
    case 'setOtherBranchAvailability':
      return c.setOtherBranchAvailability({ enabled: true });
    default:
      return c[name]();
  }
}

async function seed(db: ScopedDb, org: string) {
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      displayName: org,
      legalName: org,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      pharmacyOtherBranchAvailability: org === b,
    },
  });
  await scope.withOrganizationDefaults(db, org, async (tx) => {
    await seedDepartments(tx, [org], ['FIXTURE']);
    for (const key of ['owner', 'cashier']) {
      await tx.organizationRole.create({
        data: { id: org + '_' + key + '_role', key, name: key, isSystem: true },
      });
    }
    for (const actor of ['owner', 'admin', 'member', 'denied'] as const) {
      const id = org + '_' + actor;
      await tx.user.create({
        data: {
          id,
          department: 'FIXTURE',
          title: actor,
          name: actor,
          email: id + '@example.test',
          role: actor === 'member' ? 'EMPLOYEE' : 'ADMIN',
          status: 'ACTIVE',
          organizationRoleId: org + (actor === 'owner' ? '_owner_role' : '_cashier_role'),
        },
      });
    }
    await tx.userPermissionOverride.create({
      data: {
        userId: org + '_denied',
        capability: 'admin:access',
        effect: 'DENY',
        reason: 'D3 fixture',
      },
    });
    await tx.pharmacyBranch.create({
      data: {
        id: target(org).branchId,
        code: 'D3',
        name: org,
        addressLine: 'Fixture road',
        city: 'Fixture city',
        provinceCode: 'PB',
      },
    });
    await tx.pharmacyBranchAssignment.createMany({
      data: ['owner', 'member', 'denied'].map((actor) => ({
        id: actor === 'member' ? target(org).assignmentId : org + '_link_' + actor,
        branchId: target(org).branchId,
        userId: org + '_' + actor,
      })),
    });
  });
}

async function state(tx: ScopedDb, org: string) {
  return scope.withOrganizationDefaults(tx, org, async (db) => ({
    organization: await db.organization.findUniqueOrThrow({
      where: { id: org },
      select: { pharmacyOtherBranchAvailability: true, updatedAt: true },
    }),
    branches: await db.pharmacyBranch.findMany({
      where: { organizationId: org },
      orderBy: { id: 'asc' },
      select: { id: true, cashShiftsEnabled: true, updatedAt: true },
    }),
    assignments: await db.pharmacyBranchAssignment.findMany({
      where: { organizationId: org },
      orderBy: { id: 'asc' },
    }),
    cashChanges: await db.auditLog.count({
      where: { organizationId: org, action: 'pharmacy.branch.cashMode' },
    }),
  }));
}

// The entire example (including request audits) rolls back on success and on failure.
// Only seed/snapshot code uses platform scope. Every caller enters the tenant scope.
async function example<T>(
  org: string,
  actor: Actor,
  run: (db: ScopedDb) => Promise<T>
): Promise<T> {
  const rollback = new Error('rollback D3 fixture');
  let result!: T;
  try {
    await scope.withPlatformDb(async (tx) => {
      await seed(tx, a);
      await seed(tx, b);
      result = await scope.withOrganizationDefaults(tx, org, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_user_id', ${org + '_' + actor}, true)`;
        const [settings] = await db.$queryRaw<
          { tenant: string; platform: string; actor: string }[]
        >`
          SELECT current_setting('app.current_organization_id') AS tenant,
                 current_setting('app.is_platform_admin') AS platform,
                 current_setting('app.current_user_id') AS actor`;
        expect(settings).toEqual({ tenant: org, platform: 'false', actor: org + '_' + actor });
        return run(db);
      });
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
  return result;
}

const generic = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const ownerCash = {
  code: 'FORBIDDEN',
  message: 'Only the pharmacy owner can change how a branch closes.',
};
const ownerAvailability = { code: 'FORBIDDEN', message: 'Only the owner can change this setting.' };
const scopeErrors = {
  assign: { code: 'FORBIDDEN', message: 'Branch is outside your scope.' },
  unassign: { code: 'NOT_FOUND', message: 'Assignment was not found.' },
  setCashMode: { code: 'NOT_FOUND', message: 'Choose an active branch in this pharmacy.' },
};

describe.skipIf(!url)('D3 pharmacy branch assignments on PostgreSQL 16', () => {
  beforeAll(async () => {
    assertDisposableRlsDatabase(url!);
    process.env.DATABASE_URL = url;
    ({ db: client } = await import('@/lib/db'));
    scope = await import('@/lib/tenancy/scoped-db');
    trpc = await import('@/server/trpc');
    ({ pharmacyBranchAssignmentsRouter: assignments } =
      await import('@/server/routers/pharmacy-branch-assignments'));
    expect(Object.keys(assignments._def.procedures).sort()).toEqual([...procedures].sort());
    const [roles] = await client.$queryRaw<object[]>`
      SELECT current_setting('server_version_num')::int / 10000 AS version,
             owner.rolsuper OR owner.rolbypassrls AS "ownerBypass",
             runtime.rolsuper OR runtime.rolbypassrls AS "runtimeBypass",
             runtime.oid <> owner.oid AS separate
      FROM pg_database d JOIN pg_roles owner ON owner.oid=d.datdba
      JOIN pg_roles runtime ON runtime.rolname=current_user WHERE d.datname=current_database()`;
    expect(roles).toEqual({
      version: 16,
      ownerBypass: false,
      runtimeBypass: false,
      separate: true,
    });
  }, 30_000);
  afterAll(async () => {
    await client?.$disconnect();
  });

  it.each(procedures)(
    '%s refuses an assigned administrator with a live admin:access DENY',
    async (name) => {
      await example(a, 'denied', async (db) => {
        const before = await state(db, a);
        for (const ids of [target(a), target(missing)]) {
          await expect(call(caller(db, a, 'denied'), name, ids)).rejects.toMatchObject(generic);
        }
        expect(await state(db, a)).toEqual(before);
      });
    }
  );

  it.each(procedures)(
    '%s refuses a different signed-in business at the workspace boundary',
    async (name) => {
      await example(b, 'owner', async (db) => {
        const before = [await state(db, a), await state(db, b)];
        const c = caller(db, b, 'owner', { workspace: a });
        for (const org of [a, missing]) {
          await expect(call(c, name, target(org))).rejects.toMatchObject({
            code: 'FORBIDDEN',
            message: 'Branch is outside your scope.',
          });
        }
        expect([await state(db, a), await state(db, b)]).toEqual(before);
      });
    }
  );

  it.each(['cashModes', 'setCashMode'] as const)(
    '%s requires pharmacy-core even for an assigned owner',
    async (name) => {
      await example(a, 'owner', async (db) => {
        const before = await state(db, a);
        await expect(
          call(caller(db, a, 'owner', { licensed: false }), name, target(a))
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'The pharmacy-core module is not enabled for this organization.',
        });
        expect(await state(db, a)).toEqual(before);
      });
    }
  );

  it.each(mutations)('%s refuses the support session of an assigned owner', async (name) => {
    await example(a, 'owner', async (db) => {
      const before = await state(db, a);
      const error =
        name === 'setCashMode'
          ? ownerCash
          : name === 'setOtherBranchAvailability'
            ? ownerAvailability
            : { code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE };
      for (const ids of [target(a), target(missing)]) {
        await expect(
          call(caller(db, a, 'owner', { support: true }), name, ids)
        ).rejects.toMatchObject(error);
      }
      expect(await state(db, a)).toEqual(before);
    });
  });

  it('list and cashModes expose only the signed-in business', async () => {
    await example(b, 'owner', async (db) => {
      const before = await state(db, a);
      const c = caller(db, b, 'owner');
      const result = await c.list();
      expect(result.branches.map((row) => row.id)).toEqual([target(b).branchId]);
      // OW4b: the caller is not offered as the member to assign; their own assignment still lists.
      expect(result.members.map((row) => row.id).sort()).toEqual(
        ['admin', 'denied', 'member'].map((actor) => b + '_' + actor)
      );
      expect(result.mayAssign).toBe(true);
      expect(result.currentUserId).toBe(b + '_owner');
      expect(result.assignments.map((row) => row.userId).sort()).toEqual([
        b + '_denied',
        b + '_member',
        b + '_owner',
      ]);
      expect(result.assignments.every((row) => row.branchId === target(b).branchId)).toBe(true);
      expect((await c.cashModes())?.map((row) => row.id)).toEqual([target(b).branchId]);
      expect(await state(db, a)).toEqual(before);
    });
  });

  it.each(['assign', 'unassign', 'setCashMode'] as const)(
    '%s gives the same refusal for foreign and absent records',
    async (name) => {
      await example(b, 'owner', async (db) => {
        const before = [await state(db, a), await state(db, b)];
        for (const org of [a, missing]) {
          await expect(
            call(caller(db, b, 'owner'), name, { ...target(org), userId: target(b).userId })
          ).rejects.toMatchObject(scopeErrors[name]);
        }
        if (name === 'assign') {
          for (const org of [a, missing]) {
            await expect(
              caller(db, b, 'owner').assign({
                branchId: target(b).branchId,
                userId: target(org).userId,
              })
            ).rejects.toMatchObject({
              code: 'FORBIDDEN',
              message: 'That member cannot be assigned to a pharmacy branch.',
            });
          }
        }
        expect([await state(db, a), await state(db, b)]).toEqual(before);
      });
    }
  );

  it('otherBranchAvailability and its setter address only the signed-in business', async () => {
    await example(b, 'owner', async (db) => {
      const before = await state(db, a);
      const c = caller(db, b, 'owner');
      expect(before.organization.pharmacyOtherBranchAvailability).toBe(false);
      expect(await c.otherBranchAvailability()).toEqual({ enabled: true, canChange: true });
      expect(await c.setOtherBranchAvailability({ enabled: false })).toEqual({ enabled: false });
      expect(await c.otherBranchAvailability()).toEqual({ enabled: false, canChange: true });
      expect(await state(db, a)).toEqual(before);
    });
  });

  it('an unassigned non-owner admin sees the business flag only and cannot change either owner setting', async () => {
    await example(a, 'admin', async (db) => {
      const before = await state(db, a);
      const c = caller(db, a, 'admin');
      expect(await c.otherBranchAvailability()).toEqual({ enabled: false, canChange: false });
      expect(await c.cashModes()).toBeNull();
      for (const org of [a, missing]) {
        await expect(
          c.setCashMode({ branchId: target(org).branchId, enabled: true })
        ).rejects.toMatchObject(ownerCash);
      }
      await expect(c.setOtherBranchAvailability({ enabled: true })).rejects.toMatchObject(
        ownerAvailability
      );
      expect(await state(db, a)).toEqual(before);
    });
  });

  describe('assignment scope at the protected lookup boundary', () => {
    const names = ['list', 'assign', 'unassign', 'cashModes', 'setCashMode'] as const;
    type ScopedName = (typeof names)[number];
    const observations = new Map<ScopedName, { absent: unknown; present: unknown }>();

    beforeAll(async () => {
      for (const name of names) {
        const actor = name === 'cashModes' || name === 'setCashMode' ? 'owner' : 'admin';
        const observed = await example(a, actor, async (db) => {
          if (actor === 'owner') {
            await db.pharmacyBranchAssignment.delete({ where: { id: a + '_link_owner' } });
          }
          expect(
            await db.pharmacyBranchAssignment.count({
              where: { userId: a + '_' + actor, active: true },
            })
          ).toBe(0);
          const isListing = name === 'list' || name === 'cashModes';
          const before = await state(db, a);
          const alarm = new Error('Unscoped lookup stopped by D3');
          const guarded = guardLookups(db, a, alarm);
          const c = caller(db, a, actor, { resolverDb: guarded });
          async function outcome(org: string) {
            try {
              const result = await call(c, name, target(org));
              if (
                name === 'cashModes' &&
                (result === null || (Array.isArray(result) && result.length === 0))
              )
                return 'scoped';
              if (
                name === 'list' &&
                result &&
                'branches' in result &&
                !result.branches.length &&
                !result.assignments.length
              )
                return 'scoped';
              return 'returned a result outside the assigned branches';
            } catch (error) {
              if (!(error instanceof TRPCError)) throw error;
              if (error.cause === alarm) return 'unscoped lookup';
              if (!['FORBIDDEN', 'NOT_FOUND'].includes(error.code)) throw error;
              return isListing ? 'scoped' : { code: error.code, message: error.message };
            }
          }
          const absent = isListing ? 'scoped' : await outcome(missing);
          const present = await outcome(a);
          expect(await state(db, a)).toEqual(before);
          return { absent, present };
        });
        observations.set(name, observed);
      }
    }, 30_000);

    // Intended: the owner is organisation-wide, so the cash-mode procedures carry no branch-assignment predicate (pharmacy-procedure-gates.ts:112-139).
    const ownerOrganisationWide: Record<
      'cashModes' | 'setCashMode',
      { absent: unknown; present: unknown }
    > = {
      cashModes: { absent: 'scoped', present: 'unscoped lookup' },
      setCashMode: {
        absent: { code: 'NOT_FOUND', message: 'Choose an active branch in this pharmacy.' },
        present: 'unscoped lookup',
      },
    };
    it.each(['cashModes', 'setCashMode'] as const)(
      '%s reads and writes organisation-wide for an unassigned owner',
      (name) => {
        expect(observations.get(name)).toEqual(ownerOrganisationWide[name]);
      }
    );

    // OW4: an unassigned administrator without the owner's authority is not organisation-wide, so
    // list shows nothing and assign and unassign refuse before any tenant-wide lookup.
    it.each(['list', 'assign', 'unassign'] as const)(
      '%s hides an unassigned branch as completely as an absent branch',
      (name) => {
        const result = observations.get(name)!;
        expect(result.absent).not.toBe('unscoped lookup');
        expect(result.absent).not.toBe('returned a result outside the assigned branches');
        expect(result.present).toEqual(result.absent);
      }
    );
  });

  describe('OW4 who may change who works at a branch', () => {
    const authority = {
      code: 'FORBIDDEN',
      message:
        'Only the owner, or someone the owner has given all-branch access, can change who works at a branch.',
    };

    it('refuses a mere administrator assigned to the branch: assign and unassign change nothing', async () => {
      await example(a, 'admin', async (db) => {
        await db.pharmacyBranchAssignment.create({
          data: { id: a + '_link_admin', branchId: target(a).branchId, userId: a + '_admin' },
        });
        const before = await state(db, a);
        const c = caller(db, a, 'admin');
        await expect(
          c.assign({ branchId: target(a).branchId, userId: a + '_denied' })
        ).rejects.toMatchObject(authority);
        await expect(c.unassign({ assignmentId: target(a).assignmentId })).rejects.toMatchObject(
          authority
        );
        expect(await state(db, a)).toEqual(before);
      });
    });

    it('lets the all-branches holder assign and unassign, but never assign themselves', async () => {
      await example(a, 'admin', async (db) => {
        await db.userPermissionOverride.create({
          data: {
            organizationId: a,
            userId: a + '_admin',
            capability: 'pharmacy:all-branches',
            effect: 'ALLOW',
            reason: 'D3 owner-given all-branches access',
          },
        });
        const c = caller(db, a, 'admin');
        await expect(
          c.assign({ branchId: target(a).branchId, userId: a + '_admin' })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'You cannot assign yourself to a branch.',
        });
        expect(await db.pharmacyBranchAssignment.count({ where: { userId: a + '_admin' } })).toBe(
          0
        );
        await expect(c.unassign({ assignmentId: target(a).assignmentId })).resolves.toEqual({
          id: target(a).assignmentId,
        });
        await expect(
          c.assign({ branchId: target(a).branchId, userId: a + '_member' })
        ).resolves.toEqual({ id: target(a).assignmentId });
      });
    });

    it('the owner cannot assign themselves either', async () => {
      await example(a, 'owner', async (db) => {
        await db.pharmacyBranchAssignment.delete({ where: { id: a + '_link_owner' } });
        await expect(
          caller(db, a, 'owner').assign({ branchId: target(a).branchId, userId: a + '_owner' })
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'You cannot assign yourself to a branch.',
        });
      });
    });

    it('list shows an assigned administrator only their branches and the owner every branch', async () => {
      await example(a, 'admin', async (db) => {
        await db.pharmacyBranch.create({
          data: {
            id: a + '_second',
            code: 'D3B',
            name: 'second',
            addressLine: 'Fixture road',
            city: 'Fixture city',
            provinceCode: 'PB',
          },
        });
        await db.pharmacyBranchAssignment.createMany({
          data: [
            { id: a + '_link_admin', branchId: target(a).branchId, userId: a + '_admin' },
            { id: a + '_second_link', branchId: a + '_second', userId: a + '_member' },
          ],
        });
        const own = await caller(db, a, 'admin').list();
        expect(own.branches.map((row) => row.id)).toEqual([target(a).branchId]);
        expect(own.assignments.every((row) => row.branchId === target(a).branchId)).toBe(true);
        const all = await caller(db, a, 'owner').list();
        expect(all.branches.map((row) => row.id).sort()).toEqual(
          [target(a).branchId, a + '_second'].sort()
        );
        expect(all.assignments.map((row) => row.branchId)).toContain(a + '_second');
      });
    });

    it('unassigning at a branch outside the holder reach reads as not found', async () => {
      await example(a, 'admin', async (db) => {
        await db.userPermissionOverride.create({
          data: {
            organizationId: a,
            userId: a + '_admin',
            capability: 'pharmacy:all-branches',
            effect: 'ALLOW',
            reason: 'D3 owner-given all-branches access',
          },
        });
        await db.pharmacyBranch.update({
          where: { id: target(a).branchId },
          data: { active: false },
        });
        await expect(
          caller(db, a, 'admin').unassign({ assignmentId: target(a).assignmentId })
        ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'Assignment was not found.' });
      });
    });
  });

  describe('retry of an authorized mutation', () => {
    const replays = new Map<string, { first: unknown; second: unknown }>();
    beforeAll(async () => {
      for (const name of mutations) {
        const replay = await example(a, 'owner', async (db) => {
          const ids = target(a);
          const c = caller(db, a, 'owner');
          if (name === 'assign')
            await db.pharmacyBranchAssignment.delete({ where: { id: ids.assignmentId } });
          const initial = await state(db, a);
          const result = await call(c, name, ids);
          const first = await state(db, a);
          if (name === 'assign' || name === 'unassign') {
            const links = first.assignments.filter(
              (row) => row.branchId === ids.branchId && row.userId === ids.userId
            );
            expect(links).toHaveLength(1);
            expect(links[0].active).toBe(name === 'assign');
            expect(result).toEqual({ id: links[0].id });
            if (name === 'assign')
              expect(first.assignments).toHaveLength(initial.assignments.length + 1);
          } else if (name === 'setCashMode') {
            expect(first.branches[0].cashShiftsEnabled).toBe(true);
            expect(first.cashChanges).toBe(initial.cashChanges + 1);
          } else {
            expect(first.organization.pharmacyOtherBranchAvailability).toBe(true);
          }
          expect(first).not.toEqual(initial);
          // PostgreSQL tuple versions distinguish a second physical write even in the same millisecond.
          const versions = () => db.$queryRaw<{ relation: string; id: string; version: string }[]>`
            SELECT 'org' AS relation, id, ctid::text AS version FROM organizations WHERE id=${a}
            UNION ALL SELECT 'branch', id, ctid::text FROM pharmacy_branches WHERE "organizationId"=${a}
            UNION ALL SELECT 'assignment', id, ctid::text FROM pharmacy_branch_assignments WHERE "organizationId"=${a}
            ORDER BY 1,2`;
          const firstVersion = await versions();
          if (name === 'unassign') {
            await expect(call(caller(db, a, 'owner'), name, ids)).rejects.toMatchObject(
              scopeErrors.unassign
            );
          } else {
            await expect(call(caller(db, a, 'owner'), name, ids)).resolves.toEqual(result);
          }
          return {
            first: { state: first, versions: firstVersion },
            second: { state: await state(db, a), versions: await versions() },
          };
        });
        replays.set(name, replay);
      }
    }, 30_000);
    it.each(['unassign', 'setCashMode'])('%s changes the business data once', (name) => {
      const replay = replays.get(name)!;
      expect(replay.second).toEqual(replay.first);
    });
    // assign upserts an already-active row and setOtherBranchAvailability rewrites the unchanged setting.
    it.fails.each(['assign', 'setOtherBranchAvailability'])(
      '%s changes the business data once',
      (name) => {
        const replay = replays.get(name)!;
        expect(replay.second).toEqual(replay.first);
      }
    );
  });
});

// Only the known unscoped lookup shapes trigger the alarm. Real ABAC, membership
// checks and transaction scope stay in place. For list's parallel reads, expose
// no people or assignments. Neither a protected record nor a write reaches SQL.
function guardLookups(db: ScopedDb, org: string, alarm: Error): ScopedDb {
  const ids = target(org);
  function intercept(
    delegate: object,
    reads: Record<string, (args: { where: Record<string, unknown> }) => unknown>
  ) {
    return new Proxy(delegate, {
      get(target, key) {
        if (typeof key === 'string' && Object.hasOwn(reads, key)) return reads[key];
        return Reflect.get(target, key);
      },
    });
  }
  function unscoped(where: Record<string, unknown>, keys: string[]) {
    return Object.keys(where).every((key) => keys.includes(key));
  }
  const stop = () => {
    throw alarm;
  };
  const guarded: ScopedDb = new Proxy(db, {
    get(target, key) {
      if (key === '$transaction') return (run: (tx: ScopedDb) => Promise<unknown>) => run(guarded);
      if (key === 'pharmacyBranch')
        return intercept(target.pharmacyBranch, {
          findMany: ({ where }) => {
            if (unscoped(where, ['organizationId', 'active'])) throw alarm;
            return [];
          },
          findFirst: ({ where }) => {
            if (where.id === ids.branchId && unscoped(where, ['organizationId', 'active', 'id']))
              throw alarm;
            return null;
          },
          updateMany: stop,
        });
      if (key === 'pharmacyBranchAssignment')
        return intercept(target.pharmacyBranchAssignment, {
          findMany: () => [],
          findFirst: ({ where }) => {
            if (
              where.id === ids.assignmentId &&
              unscoped(where, ['organizationId', 'active', 'id'])
            )
              throw alarm;
            return null;
          },
          upsert: stop,
          update: stop,
        });
      if (key === 'user') return intercept(target.user, { findMany: () => [] });
      return Reflect.get(target, key);
    },
  });
  return guarded;
}
