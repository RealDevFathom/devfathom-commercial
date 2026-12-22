import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { PAKISTAN_TAX_PROFILE_CATALOG } from '@/lib/restaurant/pakistan-tax-profiles';

import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';

const ownerUrl = process.env.M8_TEST_OWNER_DATABASE_URL;
const runtimeUrl = process.env.M8_TEST_RUNTIME_DATABASE_URL;
const organizationId = randomUUID();
const userId = randomUUID();
const branchId = randomUUID();
const secondBranchId = randomUUID();
const owner = new pg.Client({ connectionString: ownerUrl });

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/lib/abac', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/abac')>()),
  can: vi.fn(async (_subject, action) => action !== 'restaurant:configure'),
}));
vi.mock('@/server/audit', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/server/audit')>();
  // Exercise the durable domain event, independent of asynchronous request logging.
  return {
    ...actual,
    recordTrpcAudit: (args: Parameters<typeof actual.recordTrpcAudit>[0]) =>
      args.ctx.audit?.db ? actual.recordTrpcAudit(args) : undefined,
  };
});

const ictRestaurant = PAKISTAN_TAX_PROFILE_CATALOG.find(
  (profile) => profile.name === 'ICT restaurant'
);
if (!ictRestaurant) throw new Error('ICT restaurant preset is required for this fixture.');

const preset = {
  branchId,
  profileId: ictRestaurant.id,
  effectiveFrom: '2040-07-01',
  accountantConfirmation: true,
  approvalReference: 'Fixture review',
  eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
  idempotencyKey: randomUUID(),
};

const custom = {
  branchId,
  profileName: 'Fixture custom profile',
  jurisdictionCode: 'PK-SD' as const,
  effectiveFrom: '2050-07-01',
  priceMode: 'INCLUSIVE' as const,
  rates: ['CASH', 'CARD', 'OTHER'].map((paymentCategory) => ({
    paymentCategory,
    rate: '0.10',
  })),
  approvalReference: 'Fixture memo',
  accountantConfirmation: true as const,
  replaceOpenProfile: true,
  idempotencyKey: randomUUID(),
};

type ScopedDb = import('@/lib/tenancy/scoped-db').ScopedDb;
let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let router: typeof import('./restaurant-tax').restaurantTaxRouter;
function caller(db: ScopedDb, actorId: string = userId) {
  return router.createCaller({
    db,
    entitlements: {
      organizationId,
      enabledModules: ['restaurant-core'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: actorId,
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId,
      },
    },
    organization: { id: organizationId },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

describe.runIf(ownerUrl && runtimeUrl)('N20 restaurant tax publication', () => {
  beforeAll(async () => {
    for (const url of [ownerUrl!, runtimeUrl!]) assertDisposableRlsDatabase(url);
    expect(new URL(ownerUrl!).username).not.toBe(new URL(runtimeUrl!).username);
    process.env.DATABASE_URL = runtimeUrl;
    await owner.connect();
    const roleSql =
      "SELECT rolsuper, rolbypassrls, current_setting('server_version_num')::integer / 10000 AS major FROM pg_roles WHERE rolname=current_user";
    const restricted = { rolsuper: false, rolbypassrls: false, major: 16 };
    expect((await owner.query(roleSql)).rows).toEqual([restricted]);
    ({ withTenantDb } = await import('@/lib/tenancy/scoped-db'));
    ({ restaurantTaxRouter: router } = await import('./restaurant-tax'));
    await withTenantDb(organizationId, async (db) => {
      expect(await db.$queryRawUnsafe(roleSql)).toEqual([restricted]);
    });
    await owner.query("SET app.is_platform_admin = 'true'");
    await owner.query(
      `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt")
      VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',now(),now())`,
      [organizationId]
    );
    await withTenantDb(organizationId, async (db) => {
      await db.organizationDepartment.create({ data: { key: 'LEADERSHIP', name: 'Leadership' } });
      await db.user.create({
        data: {
          id: userId,
          name: 'Fixture reviewer',
          email: userId + '@example.invalid',
          department: 'LEADERSHIP',
          title: 'Reviewer',
        },
      });
      await db.restaurantBranch.createMany({
        data: [branchId, secondBranchId].map((id) => ({ id, name: id, timezone: 'UTC' })),
      });
      await db.restaurantBranchAssignment.create({ data: { branchId, userId } });
    });
  });
  afterAll(async () => {
    await owner.end();
  });

  it('attributes an admitted publication exactly once across matching retries', async () => {
    const publish = () => withTenantDb(organizationId, (db) => caller(db).activate(preset));
    const profile = await publish();
    expect((await publish()).id).toBe(profile.id);
    await withTenantDb(organizationId, async (db) => {
      expect(
        await db.auditLog.count({
          where: {
            actorId: userId,
            targetId: profile.id,
            action: 'restaurantTax.profileActivated',
          },
        })
      ).toBe(1);
    });
  });

  it('demands branch admission before returning even a matching retry', async () => {
    const profile = await withTenantDb(organizationId, (db) => caller(db).activate(preset));
    await withTenantDb(organizationId, async (db) => {
      await db.restaurantBranchAssignment.deleteMany({ where: { branchId, userId } });
      await expect(caller(db).activate(preset)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller(db).publishCustom(custom)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller(db).scheduleEnd({
          branchId,
          profileVersionId: profile.id,
          effectiveTo: '2042-07-01',
        })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(caller(db).configuration({ branchId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await db.restaurantBranchAssignment.create({ data: { branchId, userId } });
      expect(await db.restaurantTaxProfileVersion.count({ where: { id: profile.id } })).toBe(1);
    });
  });

  it('reads only the selected admitted branch and omits expired profiles', async () => {
    await withTenantDb(organizationId, async (db) => {
      const published = await caller(db).activate(preset);
      await db.restaurantTaxProfileVersion.create({
        data: {
          branchId,
          versionNumber: 9,
          status: 'PUBLISHED',
          effectiveFrom: new Date('2000-01-01'),
          effectiveTo: new Date('2001-01-01'),
          approvedAt: new Date('1999-01-01'),
          publishedAt: new Date('1999-01-01'),
          approvalReference: 'Fixture archive',
        },
      });
      const data = await caller(db).configuration({ branchId });
      expect(data.branches.map((row) => row.id)).toEqual([branchId]);
      expect(data.activeProfiles.map((row) => row.id)).toEqual([published.id]);
      await db.restaurantBranchAssignment.create({ data: { branchId: secondBranchId, userId } });
      expect((await caller(db).configuration({ branchId: secondBranchId })).activeProfiles).toEqual(
        []
      );
    });
  });

  it('refuses a backdated publication before altering any effective interval', async () => {
    await withTenantDb(organizationId, async (db) => {
      const before = await db.restaurantTaxProfileVersion.findMany({ where: { branchId } });
      await expect(
        caller(db).activate({
          ...preset,
          effectiveFrom: '2025-07-01',
          replaceOpenProfile: true,
          idempotencyKey: randomUUID(),
        })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(await db.restaurantTaxProfileVersion.findMany({ where: { branchId } })).toEqual(
        before
      );
    });
  });

  it('ends only the reviewed version and preserves the successor and its rules on stale submission', async () => {
    await withTenantDb(organizationId, async (db) => {
      const reviewed = await caller(db).activate(preset);
      const successor = await caller(db).activate({
        ...preset,
        effectiveFrom: '2041-07-01',
        replaceOpenProfile: true,
        idempotencyKey: randomUUID(),
      });
      const command = { branchId, profileVersionId: reviewed.id, effectiveTo: '2042-07-01' };
      await expect(caller(db).scheduleEnd(command)).rejects.toMatchObject({ code: 'CONFLICT' });
      const open = await db.restaurantTaxProfileVersion.findUniqueOrThrow({
        where: { id: successor.id },
        include: { rules: true },
      });
      expect(open.effectiveTo).toBeNull();
      expect(open.rules.every((rule) => rule.effectiveTo === null)).toBe(true);
      const end = { ...command, profileVersionId: successor.id };
      for (let attempt = 0; attempt < 2; attempt++) {
        const ended = await caller(db).scheduleEnd(end);
        expect(ended.rules.map((rule) => rule.effectiveTo)).toEqual(
          Array(3).fill(new Date('2042-07-01Z'))
        );
      }
      expect(
        await db.auditLog.count({
          where: {
            targetId: successor.id,
            actorId: userId,
            action: 'restaurantTax.profileEndScheduled',
          },
        })
      ).toBe(1);
    });
  });

  it('rolls back custom publication and its attribution together', async () => {
    const idempotencyKey = randomUUID();
    let targetId = '';
    await expect(
      withTenantDb(organizationId, async (db) => {
        const result = await caller(db).publishCustom({ ...custom, idempotencyKey });
        targetId = result.id;
        expect(
          await db.auditLog.count({
            where: { targetId, actorId: userId, action: 'restaurantTax.profilePublished' },
          })
        ).toBe(1);
        throw new Error('Fixture rollback');
      })
    ).rejects.toThrow('Fixture rollback');
    await withTenantDb(organizationId, async (db) => {
      expect(
        await db.restaurantTaxProfileVersion.count({
          where: { activationIdempotencyKey: idempotencyKey },
        })
      ).toBe(0);
      expect(await db.auditLog.count({ where: { targetId } })).toBe(0);
    });
  });

  it('refuses today after branch-local midnight through both publication routes for a system owner', async () => {
    const { can } = await import('@/lib/abac');
    const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
    await vi.mocked(can).withImplementation(actual.can, async () => {
      await withTenantDb(organizationId, async (db) => {
        const role = await db.organizationRole.create({
          data: {
            name: 'Owner',
            key: 'owner',
            isSystem: true,
            permissions: { create: { capability: '*', effect: 'ALLOW' } },
          },
        });
        const actor = await db.user.create({
          data: {
            name: 'Fixture owner',
            email: randomUUID() + '@example.invalid',
            role: 'ADMIN',
            organizationRoleId: role.id,
            department: 'LEADERSHIP',
            title: 'Owner',
          },
        });
        const branch = await db.restaurantBranch.create({
          data: { name: 'Owner branch', timezone: 'Asia/Karachi' },
        });
        const api = caller(db, actor.id);
        vi.useFakeTimers({ toFake: ['Date'] });
        try {
          // 00:01 on July 2 at the branch, while the UTC date is still July 1.
          vi.setSystemTime(new Date('2035-07-01T19:01:00Z'));
          const command = {
            branchId: branch.id,
            effectiveFrom: '2035-07-02',
            idempotencyKey: randomUUID(),
          };
          const refusal = {
            code: 'BAD_REQUEST',
            message: expect.stringMatching(/tomorrow.*branch/i),
          };
          await expect(api.activate({ ...preset, ...command })).rejects.toMatchObject(refusal);
          await expect(api.publishCustom({ ...custom, ...command })).rejects.toMatchObject(refusal);
          expect(
            await db.restaurantTaxProfileVersion.count({ where: { branchId: branch.id } })
          ).toBe(0);
          await expect(
            api.activate({ ...preset, ...command, effectiveFrom: '2035-07-03' })
          ).resolves.toMatchObject({ effectiveFrom: new Date('2035-07-02T19:00:00Z') });
        } finally {
          vi.useRealTimers();
        }
      });
    });
  });

  it('initializes the first historical profile through the verified demo history seed', async () => {
    const { seedDemoRestaurantHistory } = await import('@/lib/demo/seed-history');
    const { buildDemoRestaurantSeed } = await import('@/lib/demo/seed-data');
    const seed = buildDemoRestaurantSeed(new Date('2024-04-01T12:00:00Z'));
    const demoOrg = randomUUID();
    seed.identity = { ...seed.identity, organizationId: demoOrg };
    const first = seed.branches[0]!;
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName",status,"deploymentMode","isDemo","createdAt","updatedAt")
      VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',true,now(),now())`,
      [demoOrg]
    );
    await withTenantDb(demoOrg, async (db) => {
      const branch = await db.restaurantBranch.create({
        data: { name: first.name, timezone: 'Asia/Karachi' },
      });
      const run = () =>
        seedDemoRestaurantHistory(
          db,
          seed,
          { branch: { [first.id]: branch.id } } as Parameters<typeof seedDemoRestaurantHistory>[2],
          {
            db,
            organization: { id: demoOrg, isDemo: true },
            entitlements: { limits: {} },
          } as Parameters<typeof seedDemoRestaurantHistory>[3],
          {
            managerStaffProfileId: 'fixture-manager',
            approverStaffProfileId: 'fixture-approver',
          } as Parameters<typeof seedDemoRestaurantHistory>[4]
        );
      // The isolated fixture ends at the next seed stage (menu publication).
      await expect(run()).rejects.toThrow('Missing published demo menu');
      await expect(run()).rejects.toThrow('Missing published demo menu');
      const profiles = await db.restaurantTaxProfileVersion.findMany({
        where: { branchId: branch.id },
        include: { rules: true },
      });
      expect(profiles).toHaveLength(1);
      const effectiveFrom = new Date(seed.historicalBusinessDates[0] + 'T00:00:00+05:00');
      expect(profiles[0]).toMatchObject({
        organizationId: demoOrg,
        versionNumber: 1,
        effectiveFrom,
        status: 'PUBLISHED',
        eligibilityEvidence: { kind: 'DEMO_SYNTHETIC' },
      });
      expect(profiles[0]!.rules.map((rule) => rule.effectiveFrom)).toEqual(
        Array(3).fill(effectiveFrom)
      );
      seed.identity = { ...seed.identity, seatNumber: seed.identity.seatNumber + 1 };
      await expect(run()).rejects.toThrow('Synthetic demo tax profile publication is occupied');
      expect(await db.restaurantTaxProfileVersion.count({ where: { branchId: branch.id } })).toBe(
        1
      );
    });
  });
});
