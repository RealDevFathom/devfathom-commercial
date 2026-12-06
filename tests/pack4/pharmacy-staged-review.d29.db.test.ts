/** @vitest-environment node */
import { createHash, randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import type { Action } from '@/lib/abac';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { TRPCContext } from '@/server/trpc';

// Keep security middleware real. Audit persistence is outside the staging-state assertions
// and would otherwise leave append-only audit rows from this fixture's rolled-back requests.
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? process.env.OWNER_DATABASE_URL;
const prefix = `d29-${randomUUID()}`;
const orgA = `${prefix}-a`;
const orgB = `${prefix}-b`;
const branchA = `${orgA}-main`;
const unassigned = `${orgA}-secondary`;
const branchB = `${orgB}-main`;
const missingBranch = `${prefix}-missing`;
const departments = 'd29-fixtures';
const editorRights = [
  'admin:access',
  'pharmacy:catalogue-edit',
] as const satisfies readonly Action[];
const branchRefusal = {
  code: 'FORBIDDEN',
  message: 'This branch is outside your access. Ask the pharmacy owner to assign you to it.',
};
const permissionRefusal = {
  code: 'FORBIDDEN',
  message: 'You do not have permission for this action.',
};
const missingBatchRefusal = {
  code: 'NOT_FOUND',
  message: 'Source and batch not found in this workspace.',
};

function actor(
  organizationId: string,
  label: string,
  role: 'ADMIN' | 'EMPLOYEE',
  rights: readonly Action[],
  branchId: string
) {
  const id = `${prefix}-${label}`;
  return { organizationId, id, role, rights, branchId, email: `${id}@example.invalid` };
}
const editor = actor(orgA, 'editor', 'ADMIN', editorRights, branchA);
const otherBusiness = actor(orgB, 'other', 'ADMIN', editorRights, branchB);
const noAdmin = actor(orgA, 'no-admin', 'EMPLOYEE', ['pharmacy:catalogue-edit'], branchA);
const noCatalogue = actor(orgA, 'no-catalogue', 'ADMIN', ['admin:access'], branchA);
const actors = [editor, otherBusiness, noAdmin, noCatalogue];

let scoped: typeof import('@/lib/tenancy/scoped-db');
let owner: ScopedDb | undefined;
let router: (typeof import('@/server/routers/pharmacy-staged-review'))['pharmacyStagedReviewRouter'];
type Actor = typeof editor;
type Caller = ReturnType<typeof router.createCaller>['pharmacyMedicine'];

function caller(db: ScopedDb, who: Actor, support?: TRPCContext['support']): Caller {
  return router.createCaller({
    db,
    organization: null,
    entitlements: {
      organizationId: who.organizationId,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core'],
      modules: [],
      seatLimit: 10,
      activeSeats: 4,
      limits: {},
    },
    session: {
      expires: '2099-01-01T00:00:00Z',
      user: {
        id: who.id,
        name: 'Synthetic Actor',
        email: who.email,
        organizationId: who.organizationId,
        organizationSlug: who.organizationId,
        organizationStatus: 'ACTIVE',
        department: departments,
        title: 'Fixture',
        role: who.role,
        status: 'ACTIVE',
        ...(support && {
          isSupportSession: true,
          supportSessionId: support.supportSessionId,
          platformUserId: support.platformUserId,
        }),
      },
    },
    support: support ?? null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  }).pharmacyMedicine;
}

type RoleInfo = { name: string; superuser: boolean; bypass: boolean; version: number };
const roleQuery =
  'SELECT current_user AS name, rolsuper AS superuser, rolbypassrls AS bypass, current_setting($$server_version_num$$)::int AS version FROM pg_roles WHERE rolname = current_user';
function assertRestrictedRole(role: RoleInfo) {
  expect(role).toMatchObject({ superuser: false, bypass: false });
  expect(Math.floor(role.version / 10_000)).toBe(16);
}

async function seedMemberships(db: Prisma.TransactionClient) {
  await db.$queryRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
  for (const [organizationId, branches] of [
    [orgA, [branchA, unassigned]],
    [orgB, [branchB]],
  ] as const) {
    await db.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true)`;
    await db.organization.create({
      data: {
        id: organizationId,
        slug: organizationId,
        legalName: 'D29 Synthetic Business',
        displayName: 'D29 Synthetic Business',
        status: 'ACTIVE',
        vertical: 'PHARMACY',
      },
    });
    await db.organizationDepartment.create({
      data: { organizationId, key: departments, name: 'D29 Fixtures' },
    });
    for (const branchId of branches) {
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          code: branchId,
          name: `Synthetic ${branchId}`,
          addressLine: 'Fixture address',
          city: 'Fixture city',
          provinceCode: 'PB',
          organizationId,
        },
      });
    }
    for (const who of actors.filter((item) => item.organizationId === organizationId)) {
      await db.organizationRole.create({
        data: {
          id: who.id,
          organizationId,
          key: who.id,
          name: who.id,
          isSystem: false,
        },
      });
      await db.organizationRolePermission.createMany({
        data: who.rights.map((capability) => ({
          organizationId,
          organizationRoleId: who.id,
          capability,
          effect: 'ALLOW',
        })),
      });
      await db.user.create({
        data: {
          id: who.id,
          name: 'Synthetic Actor',
          email: who.email,
          role: who.role,
          status: 'ACTIVE',
          organizationId,
          organizationRoleId: who.id,
          department: departments,
          title: 'Fixture',
        },
      });
      await db.pharmacyBranchAssignment.create({
        data: {
          organizationId,
          userId: who.id,
          branchId: who.branchId,
        },
      });
    }
  }
}

// Each case rolls back its data, including staging evidence that is append-only by design.
async function withRollback(who: Actor, run: (db: ScopedDb) => Promise<void>) {
  const rollback = new Error('D29 fixture rollback');
  try {
    await scoped.withTenantDb(
      who.organizationId,
      async (db) => {
        await run(db);
        throw rollback;
      },
      { userId: who.id, skipDrain: true }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function fixture(db: ScopedDb) {
  const hash = createHash('sha256').update(prefix).digest('hex');
  const source = await db.pharmacyMigrationSource.create({
    data: { kind: 'EXCEL_CSV', fileName: 'd29-reference.csv', byteSize: 12, contentHash: hash },
  });
  const batch = await db.pharmacyMigrationBatch.create({
    data: {
      sourceId: source.id,
      label: 'D29 Reference',
      rowCount: 1,
      status: 'PROFILED',
      profiledAt: new Date(),
      profilerVersion: 'd29-fixture',
    },
  });
  const row = await db.pharmacyMigrationRow.create({
    data: {
      batchId: batch.id,
      sourceKey: `sha256:${hash}:row:2`,
      rowNumber: 2,
      targetModelKey: 'med.product',
      productName: 'D29 Fixture Product',
      rawPayload: { __source_sha256: hash, __source_row: '2' },
    },
  });
  return { sourceId: source.id, batchId: batch.id, rowId: row.id };
}
type Ref = Awaited<ReturnType<typeof fixture>>;
const absent: Ref = {
  sourceId: `${prefix}-no-source`,
  batchId: `${prefix}-no-batch`,
  rowId: `${prefix}-no-row`,
};

async function snapshot(db: ScopedDb) {
  const orderBy = { id: 'asc' } as const;
  return {
    sources: await db.pharmacyMigrationSource.findMany({ orderBy }),
    batches: await db.pharmacyMigrationBatch.findMany({ orderBy }),
    rows: await db.pharmacyMigrationRow.findMany({ orderBy }),
    exceptions: await db.pharmacyMigrationException.findMany({ orderBy }),
    links: await db.pharmacyStagedMedicineLink.findMany({ orderBy }),
    medicines: await db.medicine.findMany({ orderBy }),
  };
}

function upload(branchId: string) {
  return {
    branchId,
    fileName: 'd29-upload.csv',
    content: Buffer.from(`Product,Pack,Qty\nD29 Synthetic Tablet ${prefix},30,29`).toString(
      'base64'
    ),
  };
}
function stage(branchId: string) {
  return {
    ...upload(branchId),
    mapping: { product: 0, pack: 1, quantity: 2 },
    quantityUnit: 'UNITS' as const,
  };
}

const calls = {
  stagingUpload: (api: Caller, branchId: string) => api.stagingUpload(upload(branchId)),
  stageBatch: (api: Caller, branchId: string) => api.stageBatch(stage(branchId)),
  stagedBranches: (api: Caller) => api.stagedBranches(),
  stagedBatches: (api: Caller, branchId: string) => api.stagedBatches({ branchId }),
  stagedRows: (api: Caller, branchId: string, { sourceId, batchId }: Ref) =>
    api.stagedRows({ branchId, sourceId, batchId }),
  stagedDetail: (api: Caller, branchId: string, ref: Ref) => api.stagedDetail({ branchId, ...ref }),
} satisfies Record<keyof Caller, (api: Caller, branchId: string, ref: Ref) => Promise<unknown>>;
const names = Object.keys(calls) as (keyof typeof calls)[];
const mutations = ['stagingUpload', 'stageBatch'] as const;
const validatesBranchFirst = ['stagingUpload', 'stageBatch', 'stagedBatches'] as const;

// The support actor reaches the real caller with real ABAC lookups, but no resolver can
// read or write domain data. This checks the missing early guard without exercising it.
function withoutResolverData(db: ScopedDb): ScopedDb {
  return new Proxy(db, {
    get(target, key) {
      if (key === 'user') return { findUnique: target.user.findUnique };
      throw new Error('D29 stopped before support actor could access staging data');
    },
  });
}

describe.skipIf(!runtimeUrl)('D29 staged review on PostgreSQL under the runtime role', () => {
  beforeAll(async () => {
    if (!ownerUrl) throw new Error('Set PHARMACY_TEST_OWNER_DATABASE_URL (or OWNER_DATABASE_URL).');
    process.env.DATABASE_URL = runtimeUrl;
    const [{ PrismaClient }, { PrismaPg }, scopedModule, routerModule] = await Promise.all([
      import('@/generated/prisma/client'),
      import('@prisma/adapter-pg'),
      import('@/lib/tenancy/scoped-db'),
      import('@/server/routers/pharmacy-staged-review'),
    ]);
    scoped = scopedModule;
    router = routerModule.pharmacyStagedReviewRouter;
    owner = new PrismaClient({ adapter: new PrismaPg({ connectionString: ownerUrl }) });
    const [ownerRole] = await owner.$queryRawUnsafe<RoleInfo[]>(roleQuery);
    const [runtimeRole] = await scoped.withTenantDb(orgA, (db) =>
      db.$queryRawUnsafe<RoleInfo[]>(roleQuery)
    );
    assertRestrictedRole(ownerRole);
    assertRestrictedRole(runtimeRole);
    expect(runtimeRole.name).not.toBe(ownerRole.name);
    await owner.$transaction(seedMemberships);
  }, 60_000);

  afterAll(async () => {
    if (!owner) return;
    try {
      await owner.$transaction(async (db) => {
        await db.$queryRaw`SELECT set_config('app.is_platform_admin', 'true', true)`;
        for (const organizationId of [orgA, orgB]) {
          await db.$queryRaw`SELECT set_config('app.current_organization_id', ${organizationId}, true)`;
          await db.pharmacyBranchAssignment.deleteMany({ where: { organizationId } });
          await db.pharmacyBranch.deleteMany({ where: { organizationId } });
          await db.user.deleteMany({ where: { organizationId } });
          await db.organizationRolePermission.deleteMany({ where: { organizationId } });
          await db.organizationRole.deleteMany({ where: { organizationId } });
          await db.organizationDepartment.deleteMany({ where: { organizationId } });
          await db.organization.deleteMany({ where: { id: organizationId } });
        }
      });
    } finally {
      await owner.$disconnect();
    }
  });

  it('lets an assigned editor list and read the seeded source, batch and product', async () => {
    await withRollback(editor, async (db) => {
      const ref = await fixture(db);
      const api = caller(db, editor);
      await expect(api.stagedBatches({ branchId: branchA })).resolves.toMatchObject({
        total: 1,
        batches: [{ id: ref.batchId, sourceId: ref.sourceId }],
      });
      await expect(calls.stagedRows(api, branchA, ref)).resolves.toMatchObject({
        total: 1,
        rows: [{ id: ref.rowId }],
      });
      await expect(calls.stagedDetail(api, branchA, ref)).resolves.toMatchObject({
        id: ref.rowId,
        sourceId: ref.sourceId,
        batchId: ref.batchId,
      });
    });
  });

  it.each(names)(
    '%s exposes no other-business records or changes either business',
    async (name) => {
      await withRollback(otherBusiness, async (db) => {
        // Seed under A and switch back to B on the same connection so the foreign row
        // exists for this transaction, yet immutable evidence never needs deleting.
        const foreign = (run: (tx: ScopedDb) => Promise<unknown>) =>
          scoped.withOrganizationDefaults(db, orgA, run);
        const ref = await scoped.withOrganizationDefaults(db, orgA, fixture);
        const beforeA = await foreign(snapshot);
        const beforeB = await snapshot(db);
        const api = caller(db, otherBusiness);

        if (name === 'stagedBranches') {
          await expect(api.stagedBranches()).resolves.toEqual([
            { id: branchB, name: `Synthetic ${branchB}` },
          ]);
        } else if (name === 'stagedRows' || name === 'stagedDetail') {
          await expect(calls[name](api, branchB, ref)).rejects.toMatchObject(missingBatchRefusal);
          await expect(calls[name](api, branchB, absent)).rejects.toMatchObject(
            missingBatchRefusal
          );
        } else {
          // This brand-new foreign tenant's own valid branch exposes no staged batches.
          if (name === 'stagedBatches') {
            await expect(api.stagedBatches({ branchId: branchB })).resolves.toEqual({
              batches: [],
              total: 0,
            });
          }
          await expect(calls[name](api, branchA)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        }
        expect(await snapshot(db)).toEqual(beforeB);
        expect(await foreign(snapshot)).toEqual(beforeA);
      });
    }
  );

  it.each(names)(
    '%s refuses an unassigned branch or lists only assigned branches',
    async (name) => {
      await withRollback(editor, async (db) => {
        const ref = await fixture(db);
        const before = await snapshot(db);
        const api = caller(db, editor);

        if (name === 'stagedBranches') {
          await expect(api.stagedBranches()).resolves.toEqual([
            { id: branchA, name: `Synthetic ${branchA}` },
          ]);
        } else {
          await expect(calls[name](api, unassigned, ref)).rejects.toMatchObject(branchRefusal);
          if (name === 'stagedRows' || name === 'stagedDetail') {
            await expect(calls[name](api, missingBranch, absent)).rejects.toMatchObject(
              branchRefusal
            );
          }
        }
        expect(await snapshot(db)).toEqual(before);
      });
    }
  );

  it.each(names)('%s refuses an assigned member without admin:access', async (name) => {
    await withRollback(noAdmin, async (db) => {
      const ref = await fixture(db);
      const before = await snapshot(db);
      await expect(calls[name](caller(db, noAdmin), branchA, ref)).rejects.toMatchObject(
        permissionRefusal
      );
      expect(await snapshot(db)).toEqual(before);
    });
  });

  it.each(mutations)(
    '%s refuses an assigned administrator without pharmacy:catalogue-edit',
    async (name) => {
      await withRollback(noCatalogue, async (db) => {
        const before = await snapshot(db);
        const api = caller(db, noCatalogue);
        await expect(api.stagedBranches()).resolves.toHaveLength(1);
        await expect(calls[name](api, branchA)).rejects.toMatchObject(permissionRefusal);
        expect(await snapshot(db)).toEqual(before);
      });
    }
  );

  // Defect: these procedures validate branch existence before admission and return a different refusal.
  it.fails.each(validatesBranchFirst)(
    '%s uses the same admission refusal for a missing branch',
    async (name) => {
      await withRollback(editor, async (db) => {
        await expect(calls[name](caller(db, editor), missingBranch)).rejects.toMatchObject(
          branchRefusal
        );
      });
    }
  );

  // Defect: neither mutation opts into the support-session refusal middleware.
  it.fails.each(mutations)(
    '%s refuses support before accessing staged-review data',
    async (name) => {
      await withRollback(editor, async (db) => {
        const support = {
          supportSessionId: `${prefix}-support`,
          platformUserId: `${prefix}-operator`,
          organizationId: orgA,
          tenantUserId: editor.id,
          tenantUserRole: 'ADMIN' as const,
          expiresAt: new Date(Date.now() + 60_000),
          reason: 'D29 synthetic support session',
        };
        await expect(
          calls[name](caller(withoutResolverData(db), editor, support), branchA)
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: SUPPORT_SESSION_REFUSED_MESSAGE,
        });
      });
    }
  );

  it('stagingUpload previews the same file twice without saving staging state', async () => {
    await withRollback(editor, async (db) => {
      const api = caller(db, editor);
      const before = await snapshot(db);
      const first = await api.stagingUpload(upload(branchA));
      expect(first).toMatchObject({ headers: ['Product', 'Pack', 'Qty'], rowCount: 1 });
      expect(await api.stagingUpload(upload(branchA))).toEqual(first);
      expect(await snapshot(db)).toEqual(before);
    });
  });

  it('stageBatch replays the same file and mapping without creating or updating staging data twice', async () => {
    await withRollback(editor, async (db) => {
      const api = caller(db, editor);
      const input = stage(branchA);
      const first = await api.stageBatch(input);
      expect(first).toMatchObject({ rowCount: 1, replayed: false });
      const saved = await snapshot(db);
      expect(saved.sources.map(({ id }) => id)).toEqual([first.sourceId]);
      expect(saved.batches.map(({ id }) => id)).toEqual([first.batchId]);
      expect(saved.rows.map(({ batchId, productName }) => ({ batchId, productName }))).toEqual([
        { batchId: first.batchId, productName: `D29 Synthetic Tablet ${prefix}` },
      ]);
      expect(saved.exceptions).toHaveLength(first.exceptionCount);
      expect(saved.links).toEqual([]);
      expect(saved.medicines).toEqual([]);
      const second = await api.stageBatch(input);
      expect(second).toEqual({ ...first, replayed: true });
      expect(await snapshot(db)).toEqual(saved);
    });
  });
});
