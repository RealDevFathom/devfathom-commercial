import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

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

const preset = {
  branchId,
  profileId: 'PK-ICT-RESTAURANT',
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
function caller(db: ScopedDb) {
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
        id: userId,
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
});
