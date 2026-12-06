// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PrismaClient, type Prisma } from '@/generated/prisma/client';
import {
  PHARMACIST_CHECK_DISCLAIMER,
  pharmacistCheckDisclaimerRecord,
} from '@/lib/pharmacy/pharmacist-check';
import { PHARMACIST_CHECK_SETTING } from '@/lib/pharmacy/pharmacist-check-policy';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';
import { createTenantDb, withPlatformDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import { pharmacyPharmacistCheckRouter } from '@/server/routers/pharmacy-pharmacist-check';
import { router, type TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const app = router({ pharmacyPharmacistCheck: pharmacyPharmacistCheckRouter });
const PIN = '2468';
const turnOff = {
  enabled: false,
  expectedVersion: 0,
  pin: PIN,
  disclaimer: { accepted: true, version: PHARMACIST_CHECK_DISCLAIMER.version },
};
const turnOn = { enabled: true, expectedVersion: 1, pin: PIN };
const ownerOnly = {
  code: 'FORBIDDEN',
  message: 'Only the pharmacy owner can change the pharmacist check at each sale.',
};
const defaultPolicy = {
  enabled: true,
  version: 0,
  source: 'DEFAULT',
  updatedAt: null,
  updatedByName: null,
};

let prisma: PrismaClient;
let credentialHash: string;
let fixtureTx: Prisma.TransactionClient | undefined;

// The only substituted production boundary is the root transaction lifecycle.
// Keep production tenant GUCs, Prisma queries, authorization, PIN verification
// and audit writes. Savepoints let both the policy and its append-only history
// roll back after each case without disabling any database guards.
vi.mock('@/lib/db', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/db')>()),
  db: {
    async $transaction<T>(run: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> {
      if (!fixtureTx) throw new Error('D19 transaction was not started');
      const tx = fixtureTx;
      await tx.$executeRawUnsafe('SAVEPOINT d19_request');
      try {
        return await run(tx);
      } catch (error) {
        await tx.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d19_request');
        throw error;
      } finally {
        await tx.$executeRawUnsafe('RELEASE SAVEPOINT d19_request');
      }
    },
  },
}));

async function restrictedRole(url: string) {
  assertDisposableRlsDatabase(url);
  const client = new pg.Client({ connectionString: url });
  await client.connect();
  try {
    const { rows } = await client.query<{
      name: string;
      database: string;
      version: number;
      superuser: boolean;
      bypassrls: boolean;
      databaseOwner: boolean;
    }>(`
      SELECT r.rolname AS name, d.datname AS database,
             current_setting('server_version_num')::int AS version,
             r.rolsuper AS superuser, r.rolbypassrls AS bypassrls,
             r.oid = d.datdba AS "databaseOwner"
      FROM pg_roles r CROSS JOIN pg_database d
      WHERE r.rolname = current_user AND d.datname = current_database()
    `);
    expect(rows).toHaveLength(1);
    const role = rows[0]!;
    expect(role).toMatchObject({ superuser: false, bypassrls: false });
    expect(Math.floor(role.version / 10_000)).toBe(16);
    return role;
  } finally {
    await client.end();
  }
}

function tenant(id: string) {
  return {
    id,
    owner: { id: `${id}_owner`, name: `Synthetic owner ${id}`, role: 'ADMIN' },
    branchAStaff: { id: `${id}_staff_a`, name: 'Synthetic staff A', role: 'EMPLOYEE' },
    branchBStaff: { id: `${id}_staff_b`, name: 'Synthetic staff B', role: 'EMPLOYEE' },
    branchA: `${id}_a`,
    branchB: `${id}_b`,
  } as const;
}
type Tenant = ReturnType<typeof tenant>;
type Actor = Tenant['owner' | 'branchAStaff' | 'branchBStaff'];

async function seed(org: Tenant) {
  await withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: org.id,
        slug: org.id,
        legalName: org.id,
        displayName: org.id,
        status: 'ACTIVE',
        vertical: 'PHARMACY',
        requireApprovalAuthenticator: false,
      },
    })
  );
  await withTenantDb(org.id, async (db) => {
    const { id: roleId } = await db.organizationRole.create({
      data: { organizationId: org.id, key: 'owner', name: 'Owner', isSystem: true },
    });
    await db.organizationDepartment.create({
      data: { organizationId: org.id, key: 'PHARMACY', name: 'Pharmacy' },
    });
    for (const actor of [org.owner, org.branchAStaff, org.branchBStaff]) {
      await db.user.create({
        data: {
          ...actor,
          organizationId: org.id,
          organizationRoleId: actor === org.owner ? roleId : undefined,
          email: `${actor.id}@example.test`,
          department: 'PHARMACY',
          title: 'Synthetic staff',
        },
      });
    }
    for (const branch of [org.branchA, org.branchB]) {
      await db.pharmacyBranch.create({
        data: {
          id: branch,
          organizationId: org.id,
          code: branch === org.branchA ? 'A' : 'B',
          name: 'Synthetic branch',
          addressLine: 'Synthetic address',
          city: 'Synthetic city',
          provinceCode: 'PB',
        },
      });
    }
    await db.pharmacyBranchAssignment.createMany({
      data: [
        { organizationId: org.id, branchId: org.branchA, userId: org.owner.id },
        { organizationId: org.id, branchId: org.branchA, userId: org.branchAStaff.id },
        { organizationId: org.id, branchId: org.branchB, userId: org.branchBStaff.id },
      ],
    });
    const profile = await db.restaurantStaffProfile.create({
      data: {
        organizationId: org.id,
        userId: org.owner.id,
        displayName: org.owner.name,
        status: 'ACTIVE',
      },
    });
    await db.restaurantOperatorCredential.create({
      data: {
        organizationId: org.id,
        staffProfileId: profile.id,
        type: 'PIN',
        credentialHash,
      },
    });
  });
}

function caller(
  workspace: Tenant,
  actor: Actor | null = workspace.owner,
  options: { home?: Tenant; support?: 'identity' | 'flag' } = {}
) {
  const home = options.home ?? workspace;
  const expires = new Date(Date.now() + 60_000);
  const db = createTenantDb(workspace.id, actor?.id);
  const context: TRPCContext = {
    db,
    session: actor
      ? {
          expires: expires.toISOString(),
          user: {
            ...actor,
            email: `${actor.id}@example.test`,
            organizationId: home.id,
            organizationSlug: home.id,
            organizationStatus: 'ACTIVE',
            status: 'ACTIVE',
            department: 'PHARMACY',
            title: 'Synthetic staff',
            isSupportSession: options.support === 'flag',
          },
        }
      : null,
    organization: null,
    support:
      options.support === 'identity' && actor
        ? {
            organizationId: home.id,
            supportSessionId: `${home.id}_support`,
            tenantUserId: actor.id,
            tenantUserRole: actor.role,
            platformUserId: `${home.id}_operator`,
            expiresAt: expires,
            reason: 'Synthetic support session',
          }
        : null,
    entitlements: {
      organizationId: workspace.id,
      enabledModules: ['pharmacy-core'],
      activeSeats: 3,
      seatLimit: 10,
      modules: [],
      limits: {},
    },
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db: actor ? createTenantDb(home.id, actor.id) : undefined },
  };
  return app.createCaller(context).pharmacyPharmacistCheck;
}

async function policyData(org: Tenant) {
  const db = createTenantDb(org.id, org.owner.id);
  const row = await db.pharmacyOwnerPolicy.findUnique({ where: { organizationId: org.id } });
  const history = await db.$queryRaw<Array<Record<string, unknown>>>`
    SELECT * FROM pharmacy_owner_policy_audit
    WHERE "organizationId" = ${org.id}
    ORDER BY id
  `;
  return { row, history };
}

async function fixture(run: (stored: Tenant, empty: Tenant) => Promise<void>) {
  const rollback = new Error('D19 fixture rollback');
  const prefix = `d19_${randomUUID().replaceAll('-', '')}`;
  try {
    await prisma.$transaction(
      async (tx) => {
        fixtureTx = tx;
        const stored = tenant(`${prefix}_stored`);
        const empty = tenant(`${prefix}_empty`);
        await seed(stored);
        await seed(empty);
        // A non-default setting and actor provide positive controls without
        // relying on another case or invoking the mutation under test to seed.
        await withTenantDb(
          stored.id,
          async (db) => {
            await db.pharmacyOwnerPolicy.create({
              data: {
                organizationId: stored.id,
                pharmacistCheckEnabled: false,
                pharmacistCheckAcknowledgement: pharmacistCheckDisclaimerRecord(),
                updatedByUserId: stored.owner.id,
              },
            });
          },
          { userId: stored.owner.id }
        );
        await run(stored, empty);
        throw rollback;
      },
      { timeout: 20_000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  } finally {
    fixtureTx = undefined;
  }
}

describe.skipIf(!runtimeUrl)(
  'D19 pharmacist check through the restricted PostgreSQL caller',
  () => {
    beforeAll(async () => {
      if (!runtimeUrl || !ownerUrl) {
        throw new Error('D19 requires both TEST_DATABASE_URL and PHARMACY_TEST_OWNER_DATABASE_URL');
      }
      const [runtime, owner] = await Promise.all([
        restrictedRole(runtimeUrl),
        restrictedRole(ownerUrl),
      ]);
      expect(runtime.database).toBe(owner.database);
      expect(owner.databaseOwner).toBe(true);
      expect(runtime.databaseOwner).toBe(false);
      expect(runtime.name).not.toBe(owner.name);
      prisma = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl }) });
      credentialHash = await hashOperatorCredential('PIN', PIN);
    });

    afterAll(async () => {
      await prisma?.$disconnect();
    });

    it('policy returns only the calling tenant policy, with no foreign actor or version', () =>
      fixture(async (stored, empty) => {
        const before = [await policyData(stored), await policyData(empty)];
        await expect(caller(stored).policy()).resolves.toMatchObject({
          policy: {
            enabled: false,
            version: 1,
            source: 'STORED',
            updatedByName: stored.owner.name,
          },
          canManage: true,
        });
        await expect(caller(empty).policy()).resolves.toEqual({
          policy: defaultPolicy,
          canManage: true,
          disclaimerVersion: PHARMACIST_CHECK_DISCLAIMER.version,
        });
        expect([await policyData(stored), await policyData(empty)]).toEqual(before);
      }));

    it('history returns no foreign entries to an owner with an empty local history', () =>
      fixture(async (stored, empty) => {
        const before = [await policyData(stored), await policyData(empty)];
        await expect(caller(stored).history()).resolves.toMatchObject([
          { policyVersion: 1, actorUserId: stored.owner.id, actorName: stored.owner.name },
        ]);
        await expect(caller(empty).history()).resolves.toEqual([]);
        expect([await policyData(stored), await policyData(empty)]).toEqual(before);
      }));

    it('setPolicy by another tenant owner cannot return or change the stored tenant policy', () =>
      fixture(async (stored, empty) => {
        const before = [await policyData(stored), await policyData(empty)];
        // ON would be a change in the stored tenant, but is a no-op in the calling tenant.
        await expect(caller(empty).setPolicy(turnOn)).resolves.toEqual({
          changed: false,
          policy: defaultPolicy,
        });
        expect([await policyData(stored), await policyData(empty)]).toEqual(before);
      }));

    it.each([
      ['policy', (c: ReturnType<typeof caller>) => c.policy()],
      ['history', (c: ReturnType<typeof caller>) => c.history()],
      ['setPolicy', (c: ReturnType<typeof caller>) => c.setPolicy(turnOn)],
    ] as const)(
      '%s refuses a mismatched session tenant without disclosing stored state',
      (_name, invoke) =>
        fixture(async (stored, empty) => {
          const before = [await policyData(stored), await policyData(empty)];
          await expect(invoke(caller(stored, empty.owner, { home: empty }))).rejects.toMatchObject({
            code: 'UNAUTHORIZED',
            message: 'No tenant actor on this request.',
          });
          await expect(invoke(caller(empty, stored.owner, { home: stored }))).rejects.toMatchObject(
            {
              code: 'UNAUTHORIZED',
              message: 'No tenant actor on this request.',
            }
          );
          expect([await policyData(stored), await policyData(empty)]).toEqual(before);
        })
    );

    it('policy exposes only the organization setting to staff assigned to different branches', () =>
      fixture(async (stored) => {
        const db = createTenantDb(stored.id, stored.branchBStaff.id);
        await expect(
          db.pharmacyBranchAssignment.findMany({
            where: { userId: stored.branchBStaff.id, active: true },
            select: { branchId: true },
          })
        ).resolves.toEqual([{ branchId: stored.branchB }]);

        const view = await caller(stored, stored.branchAStaff).policy();
        expect(view).toEqual({
          policy: {
            enabled: false,
            version: 1,
            source: 'STORED',
            updatedAt: expect.any(Date),
            updatedByName: stored.owner.name,
          },
          canManage: false,
          disclaimerVersion: PHARMACIST_CHECK_DISCLAIMER.version,
        });
        await expect(caller(stored, stored.branchBStaff).policy()).resolves.toEqual(view);
      }));

    it('policy requires its named right, an active signed-in member', () =>
      fixture(async (stored) => {
        await expect(caller(stored, null).policy()).rejects.toMatchObject({
          code: 'UNAUTHORIZED',
          message: 'You must be logged in to access this resource',
        });
      }));

    it('history refuses staff without the owner right, even on the owner’s branch', () =>
      fixture(async (stored, empty) => {
        const before = [await policyData(stored), await policyData(empty)];
        for (const org of [stored, empty]) {
          for (const staff of [org.branchAStaff, org.branchBStaff]) {
            await expect(caller(org, staff).history()).rejects.toMatchObject(ownerOnly);
          }
        }
        expect([await policyData(stored), await policyData(empty)]).toEqual(before);
      }));

    it('setPolicy refuses staff without the owner right, even on the owner’s branch', () =>
      fixture(async (stored, empty) => {
        const before = [await policyData(stored), await policyData(empty)];
        for (const org of [stored, empty]) {
          for (const staff of [org.branchAStaff, org.branchBStaff]) {
            await expect(caller(org, staff).setPolicy(turnOn)).rejects.toMatchObject(ownerOnly);
          }
        }
        expect([await policyData(stored), await policyData(empty)]).toEqual(before);
      }));

    it.each(['identity', 'flag'] as const)(
      'setPolicy refuses a support owner with only the %s',
      (support) =>
        fixture(async (stored, empty) => {
          const before = [await policyData(stored), await policyData(empty)];
          for (const org of [stored, empty]) {
            await expect(
              caller(org, org.owner, { support }).setPolicy(turnOn)
            ).rejects.toMatchObject(ownerOnly);
          }
          expect([await policyData(stored), await policyData(empty)]).toEqual(before);
        })
    );

    it('repeating the identical setPolicy request changes the setting and its history once', () =>
      fixture(async (stored, empty) => {
        const otherBefore = await policyData(stored);
        expect(await policyData(empty)).toEqual({ row: null, history: [] });

        await expect(caller(empty).setPolicy(turnOff)).resolves.toMatchObject({
          changed: true,
          policy: { enabled: false, version: 1, source: 'STORED' },
        });
        const once = await policyData(empty);
        expect(once.row).toMatchObject({
          pharmacistCheckEnabled: false,
          pharmacistCheckPolicyVersion: 1,
          updatedByUserId: empty.owner.id,
        });
        expect(
          once.history.filter((row) => row.setting === PHARMACIST_CHECK_SETTING)
        ).toMatchObject([
          {
            oldValue: true,
            newValue: false,
            policyVersion: 1,
            actorUserId: empty.owner.id,
            acknowledgement: pharmacistCheckDisclaimerRecord(),
          },
        ]);

        await expect(caller(empty).setPolicy(turnOff)).resolves.toMatchObject({
          changed: false,
          policy: { enabled: false, version: 1, source: 'STORED' },
        });
        expect(await policyData(empty)).toEqual(once);
        expect(await policyData(stored)).toEqual(otherBefore);
      }));
  }
);
