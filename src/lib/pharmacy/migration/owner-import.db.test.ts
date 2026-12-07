// @vitest-environment node
/**
 * P05a / P10: the owner opening-stock import on real PostgreSQL with forced row level security.
 *
 * Needs a fully migrated, disposable loopback database:
 * - TEST_DATABASE_URL: a LOGIN NOSUPERUSER NOBYPASSRLS runtime role (every import call runs here);
 * - PHARMACY_TEST_OWNER_DATABASE_URL: the NOSUPERUSER NOBYPASSRLS owner role that seeds the
 *   tenant, its people and roles.
 * Without both URLs the suite is skipped. Every row is synthetic.
 */
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import type { TRPCContext } from '@/server/trpc';
import type { OwnerImportInput } from './owner-import-input';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const suite = runtimeUrl && ownerUrl ? describe : describe.skip;
// The router's tenant client opens its own connections on DATABASE_URL: the runtime role.
if (runtimeUrl && ownerUrl) process.env.DATABASE_URL = runtimeUrl;
vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const id = (label: string) => `oi_${label}_${suffix}`;
const org = id('org');
const people = {
  /** The owner by the one owner rule: role ADMIN with all-capability access (`*`), plus the Owner / Operator template. */
  owner: id('owner'),
  /** OW5: an ADMIN with only the Owner / Operator template and no `*`: not the owner, assigned nowhere. */
  proprietorTemplateAdmin: id('proprietor_template_admin'),
  /** A custom role granting administration, assigned to branch A only. */
  delegatedEmployee: id('delegated_employee'),
  /** The same custom role on an ADMIN account, assigned to branch A only. */
  delegatedAdmin: id('delegated_admin'),
  unassignedAdmin: id('unassigned_admin'),
  /** OW3: the same custom role on an account holding the personal all-branches grant. */
  branchHolder: id('branch_holder'),
  /** OW3: an ADMIN the conversion gave the grant (no creator), not yet kept by the owner. */
  convertedAdmin: id('converted_admin'),
  /** OW3: the same, after the owner pressed "Keep access". */
  keptAdmin: id('kept_admin'),
};
const branchA = id('branch_a');
const branchB = id('branch_b');
const location = {
  storeA: id('store_a'),
  storeB: id('store_b'),
  quarantineA: id('quarantine_a'),
  transitA: id('transit_a'),
};
const medicine = {
  plain: id('med_plain'),
  controlled: id('med_controlled'),
  expired: id('med_expired'),
};
const pack = {
  plain: id('pack_plain'),
  controlled: id('pack_controlled'),
  expired: id('pack_expired'),
};
const mapping = {
  sourceRef: 0,
  pack: 1,
  batch: 2,
  expiry: 3,
  mrp: 4,
  cost: 5,
  expected: 6,
  counted: 7,
};

function file(
  rows: string[],
  branchId = branchA,
  stockLocationId = location.storeA
): OwnerImportInput {
  const csv = `Source,Pack,Batch,Expiry,MRP,Cost,Expected,Counted\n${rows.join('\n')}`;
  return {
    fileName: 'opening.csv',
    content: Buffer.from(csv).toString('base64'),
    branchId,
    stockLocationId,
    mapping,
  };
}

suite('P05a / P10 owner opening import on PostgreSQL', () => {
  let owner: pg.Client;
  let db: PrismaClient;
  let importer: typeof import('./owner-import');
  let routers: {
    ownerImport: typeof import('@/server/routers/pharmacy-owner-import').pharmacyOwnerImportRouter;
    medicine: typeof import('@/server/routers/pharmacy-medicine').pharmacyMedicineRouter;
    stagedReview: typeof import('@/server/routers/pharmacy-staged-review').pharmacyStagedReviewRouter;
    router: typeof import('@/server/trpc').router;
    createTenantDb: typeof import('@/lib/tenancy/scoped-db').createTenantDb;
  };
  const tenant = <T>(run: (tx: ScopedDb) => Promise<T>) =>
    db.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${org}, true),
          set_config('app.is_platform_admin', 'false', true)`;
        return run(tx as ScopedDb);
      },
      { timeout: 30_000 }
    );
  const scope = (branchId = branchA) => ({ organizationId: org, branchId, actorId: people.owner });
  const preview = (input: OwnerImportInput) =>
    tenant((tx) => importer.previewOwnerImport(tx, scope(input.branchId), input));
  const commit = (input: OwnerImportInput) =>
    tenant(async (tx) => {
      const dryRun = await importer.previewOwnerImport(tx, scope(input.branchId), input);
      expect(dryRun.canCommit).toBe(true);
      return importer.commitOwnerImport(tx, scope(input.branchId), {
        ...input,
        previewHash: dryRun.previewHash,
      });
    });
  const errorsOf = async (input: OwnerImportInput) =>
    (await preview(input)).lines.flatMap((line) => line.errors).join(' ');
  const context = (userId: string, role: 'ADMIN' | 'EMPLOYEE') =>
    ({
      db: routers.createTenantDb(org, userId),
      entitlements: {
        organizationId: org,
        vertical: 'PHARMACY',
        enabledModules: ['pharmacy-core', 'pharmacy-inventory'],
        activeSeats: 1,
        seatLimit: 10,
        modules: [],
        limits: {},
      },
      session: {
        expires: 'later',
        user: { id: userId, organizationId: org, role, status: 'ACTIVE' },
      },
      organization: null,
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    }) as unknown as TRPCContext;
  const caller = (userId: string, role: 'ADMIN' | 'EMPLOYEE') =>
    routers.router({ pharmacyOwnerImport: routers.ownerImport }).createCaller(context(userId, role))
      .pharmacyOwnerImport;
  const stagedBranches = async (userId: string, role: 'ADMIN' | 'EMPLOYEE') =>
    (
      await routers.stagedReview
        .createCaller(context(userId, role))
        .pharmacyMedicine.stagedBranches()
    ).map((branch) => branch.id);

  beforeAll(async () => {
    for (const url of [runtimeUrl!, ownerUrl!])
      if (!['localhost', '127.0.0.1', '::1', '[::1]'].includes(new URL(url).hostname))
        throw new Error('Refusing to run owner import probes against a non-local database.');
    owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    db = new PrismaClient({ adapter: new PrismaPg({ connectionString: runtimeUrl }) });
    importer = await import('./owner-import');
    routers = {
      ownerImport: (await import('@/server/routers/pharmacy-owner-import'))
        .pharmacyOwnerImportRouter,
      medicine: (await import('@/server/routers/pharmacy-medicine')).pharmacyMedicineRouter,
      stagedReview: (await import('@/server/routers/pharmacy-staged-review'))
        .pharmacyStagedReviewRouter,
      router: (await import('@/server/trpc')).router,
      createTenantDb: (await import('@/lib/tenancy/scoped-db')).createTenantDb,
    };
    await owner.query(`SELECT set_config('app.is_platform_admin', 'true', false)`);
    await owner.query(`SELECT set_config('app.current_organization_id', $1, false)`, [org]);
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "updatedAt")
       VALUES ($1, $1, 'Synthetic Pharmacy', 'Synthetic Pharmacy', 'PHARMACY', 'ACTIVE', now())`,
      [org]
    );
    await owner.query(
      `INSERT INTO organization_departments (id, "organizationId", key, name, "updatedAt")
       VALUES ($1, $2, 'Pharmacy', 'Pharmacy', now())`,
      [id('department'), org]
    );
    await owner.query(
      `INSERT INTO organization_roles (id, "organizationId", key, name, "isSystem", "updatedAt")
       VALUES ($1, $3, 'owner-operator', 'Owner / Operator', true, now()), ($2, $3, 'store-admin', 'Store admin', false, now())`,
      [id('role_owner'), id('role_delegated'), org]
    );
    const proprietor = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === 'owner-operator')!;
    for (const [roleId, capabilities] of [
      [id('role_owner'), proprietor.capabilities],
      [id('role_delegated'), ['admin:access', 'pharmacy:inventory', 'pharmacy:catalogue-edit']],
    ] as const)
      for (const capability of capabilities)
        await owner.query(
          `INSERT INTO organization_role_permissions (id, "organizationId", "organizationRoleId", capability, effect)
           VALUES ($1, $2, $3, $4, 'ALLOW')`,
          [randomUUID(), org, roleId, capability]
        );
    const users: Array<[string, string, string]> = [
      [people.owner, id('role_owner'), 'ADMIN'],
      [people.proprietorTemplateAdmin, id('role_owner'), 'ADMIN'],
      [people.delegatedEmployee, id('role_delegated'), 'EMPLOYEE'],
      [people.delegatedAdmin, id('role_delegated'), 'ADMIN'],
      [people.unassignedAdmin, id('role_delegated'), 'ADMIN'],
      [people.branchHolder, id('role_delegated'), 'EMPLOYEE'],
      [people.convertedAdmin, id('role_delegated'), 'ADMIN'],
      [people.keptAdmin, id('role_delegated'), 'ADMIN'],
    ];
    for (const [userId, roleId, role] of users)
      await owner.query(
        `INSERT INTO users (id, "organizationId", "organizationRoleId", name, email, department, title, role, status, "updatedAt")
         VALUES ($1, $2, $3, 'Synthetic person', $4, 'Pharmacy', 'Staff', $5, 'ACTIVE', now())`,
        [userId, org, roleId, `${userId}@owner-import.test`, role]
      );
    await owner.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1, $2, $3, '*', 'ALLOW', 'Owner fixture: all-capability access', now())`,
      [randomUUID(), org, people.owner]
    );
    await owner.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "updatedAt")
       VALUES ($1, $2, $3, 'pharmacy:all-branches', 'ALLOW', 'OW3 personal all-branches grant', now())`,
      [randomUUID(), org, people.branchHolder]
    );
    // The conversion's grant (no creator, its reason text), and the same grant after "Keep access".
    await owner.query(
      `INSERT INTO user_permission_overrides (id, "organizationId", "userId", capability, effect, reason, "createdById", "updatedAt")
       VALUES ($1, $2, $3, 'pharmacy:all-branches', 'ALLOW', 'Converted from administrator branch exception on 2026-12-07; owner to review', NULL, now()),
              ($4, $2, $5, 'pharmacy:all-branches', 'ALLOW', 'Kept by the owner after the administrator conversion review', $6, now())`,
      [randomUUID(), org, people.convertedAdmin, randomUUID(), people.keptAdmin, people.owner]
    );
    await tenant(async (tx) => {
      for (const branchId of [branchA, branchB])
        await tx.pharmacyBranch.create({
          data: {
            id: branchId,
            organizationId: org,
            code: branchId,
            name: branchId === branchA ? 'Branch A' : 'Branch B',
            addressLine: '1 Test Road',
            city: 'Lahore',
            provinceCode: 'PB',
          },
        });
      const locations: Array<[string, string, 'STORE' | 'QUARANTINE' | 'TRANSIT']> = [
        [location.storeA, branchA, 'STORE'],
        [location.storeB, branchB, 'STORE'],
        [location.quarantineA, branchA, 'QUARANTINE'],
        [location.transitA, branchA, 'TRANSIT'],
      ];
      for (const [locationId, branchId, kind] of locations)
        await tx.pharmacyStockLocation.create({
          data: {
            id: locationId,
            organizationId: org,
            branchId,
            code: locationId,
            name: kind,
            kind,
          },
        });
      for (const userId of [people.delegatedEmployee, people.delegatedAdmin])
        await tx.pharmacyBranchAssignment.create({
          data: { organizationId: org, branchId: branchA, userId },
        });
      for (const key of ['plain', 'controlled', 'expired'] as const) {
        await tx.medicine.create({
          data: {
            id: medicine[key],
            organizationId: org,
            productName: `Synthetic ${key} 500mg`,
            productFamily: 'PHARMACEUTICAL',
            saleable: true,
            controlled: key === 'controlled',
            presentations: {
              create: {
                id: id(`pres_${key}`),
                organizationId: org,
                presentation: 'Tablet, 10 per strip',
              },
            },
          },
        });
        await tx.packLevel.create({
          data: {
            id: pack[key],
            organizationId: org,
            presentationId: id(`pres_${key}`),
            versionGroupId: id(`strip_${key}`),
            version: 1,
            level: 'STRIP',
            unitsPerParent: 10,
            effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
          },
        });
      }
      // A batch whose recorded expiry has already passed.
      await tx.pharmacyManufacturingBatch.create({
        data: {
          organizationId: org,
          medicineId: medicine.expired,
          batchNumber: 'OLD-1',
          expiresAt: new Date('2025-01-31T19:00:00.000Z'),
          expiryPrecision: 'DAY',
        },
      });
    });
  });

  afterAll(async () => {
    await db?.$disconnect();
    await owner?.end();
  });

  it('runs as a restricted role', async () => {
    const [role] = await tenant(
      (tx) => tx.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
        SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    );
    expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  });

  describe('P05a branch access', () => {
    const row = `B-SRC-1,${pack.plain},LOT-B,2099-06,25.00,1.25,10,10`;

    it.each([
      ['an employee', people.delegatedEmployee, 'EMPLOYEE'],
      ['an ADMIN account', people.delegatedAdmin, 'ADMIN'],
    ] as const)(
      'refuses a delegated administrator (%s) assigned to branch A at branch B',
      async (_label, userId, role) => {
        const delegated = caller(userId, role);
        expect(await stagedBranches(userId, role)).toEqual([branchA]);
        const options = await delegated.options();
        expect(options.branches.map((branch) => branch.id)).toEqual([branchA]);
        expect(options.locations.map((entry) => entry.id)).toEqual([location.storeA]);
        const atB = file([row], branchB, location.storeB);
        await expect(delegated.preview(atB)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          delegated.commit({ ...atB, previewHash: 'a'.repeat(64), confirmed: true })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        // Their own branch still works.
        const atA = file([`A-SRC-${role},${pack.plain},LOT-A,2099-06,25.00,1.25,10,10`]);
        expect((await delegated.preview(atA)).canCommit).toBe(true);
      }
    );

    it.each(['stagedRows', 'stagedDetail'] as const)(
      'refuses %s at an active branch outside the delegated admin assignment',
      async (read) => {
        const staged = routers.stagedReview.createCaller(
          context(people.delegatedAdmin, 'ADMIN')
        ).pharmacyMedicine;
        const input = { branchId: branchB, sourceId: id('source'), batchId: id('batch') };
        const result =
          read === 'stagedRows'
            ? staged.stagedRows(input)
            : staged.stagedDetail({ ...input, rowId: id('row') });
        await expect(result).rejects.toMatchObject({
          code: 'NOT_FOUND',
          message: 'Branch not found.',
        });
      }
    );

    const upload = {
      branchId: branchB,
      fileName: 'synthetic-catalogue.csv',
      content: Buffer.from(
        'Product name,Units per pack,Reorder level\nSynthetic Staged Tablet,10,3'
      ).toString('base64'),
    };
    const stage = { ...upload, mapping: { product: 0, pack: 1 } };
    const branchRefusal = { code: 'NOT_FOUND', message: 'Branch not found.' };
    const creationBranchRefusal = {
      code: 'FORBIDDEN',
      message: expect.stringContaining('outside your access'),
    };

    it.each(['stagingUpload', 'stageBatch'] as const)(
      'refuses staged write %s at branch B before saving a source',
      async (write) => {
        const staged = routers.stagedReview.createCaller(
          context(people.delegatedAdmin, 'ADMIN')
        ).pharmacyMedicine;
        await expect(
          write === 'stagingUpload' ? staged.stagingUpload(upload) : staged.stageBatch(stage)
        ).rejects.toMatchObject(branchRefusal);
        expect(
          await tenant((tx) =>
            tx.pharmacyMigrationSource.count({ where: { fileName: upload.fileName } })
          )
        ).toBe(0);
      }
    );

    it('refuses the creation run approved for branch B before creating any medicine or safety stock', async () => {
      const staged = routers.stagedReview.createCaller(
        context(people.owner, 'ADMIN')
      ).pharmacyMedicine;
      const { batchId } = await staged.stageBatch({ ...stage, fileName: 'approved-catalogue.csv' });
      const medicineCaller = (userId: string) =>
        routers
          .router({ pharmacyMedicine: routers.medicine })
          .createCaller(context(userId, 'ADMIN')).pharmacyMedicine;
      // OW3: the request names branch B because its requester reaches every branch (the personal
      // grant); the person who runs it later is assigned to branch A only and is refused.
      const request = await medicineCaller(people.branchHolder).createStagedMedicines({
        batchId,
        branchId: branchB,
      });
      const api = medicineCaller(people.delegatedAdmin);
      expect(request).toMatchObject({
        status: 'PENDING',
        changes: { json: { reorderBranchId: branchB } },
      });
      await medicineCaller(people.owner).decideCatalogueEdit({
        editId: (request as { id: string }).id,
        decision: 'APPROVE',
      });
      await expect(api.runStagedMedicineCreation({ batchId })).rejects.toMatchObject(
        creationBranchRefusal
      );
      await tenant(async (tx) => {
        expect(
          await tx.medicine.count({
            where: { organizationId: org, productName: 'Synthetic Staged Tablet' },
          })
        ).toBe(0);
        expect(await tx.pharmacyStagedMedicineLink.count({ where: { batchId } })).toBe(0);
        expect(await tx.pharmacySafetyStock.count({ where: { branchId: branchB } })).toBe(0);
      });
    });

    it('refuses an unassigned custom administrator at branch B', async () => {
      const delegated = caller(people.unassignedAdmin, 'ADMIN');
      expect((await delegated.options()).branches).toEqual([]);
      await expect(delegated.preview(file([row], branchB, location.storeB))).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('outside your access'),
      });
    });

    describe('OW3: a conversion grant counts here only once the owner keeps it', () => {
      const groupCAdmitted = (userId: string) =>
        tenant(async (tx) => {
          const { counterBranchAssignmentDenial } = await import('../counter-capability');
          return counterBranchAssignmentDenial(
            tx,
            { id: userId, role: 'ADMIN', organizationId: org } as never,
            org,
            branchB
          );
        });

      it('converted and unacknowledged: refused in medicine setup and import at an unassigned branch, admitted at the counter', async () => {
        expect(await stagedBranches(people.convertedAdmin, 'ADMIN')).toEqual([]);
        expect((await caller(people.convertedAdmin, 'ADMIN').options()).branches).toEqual([]);
        await expect(
          caller(people.convertedAdmin, 'ADMIN').preview(file([row], branchB, location.storeB))
        ).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: expect.stringContaining('waiting for the owner to confirm it'),
        });
        expect(await groupCAdmitted(people.convertedAdmin)).toBeNull();
      });

      it('converted then kept: admitted in both', async () => {
        expect((await stagedBranches(people.keptAdmin, 'ADMIN')).sort()).toEqual(
          [branchA, branchB].sort()
        );
        expect(
          (await caller(people.keptAdmin, 'ADMIN').preview(file([row], branchB, location.storeB)))
            .canCommit
        ).toBe(true);
        expect(await groupCAdmitted(people.keptAdmin)).toBeNull();
      });

      it('given by the owner personally: admitted in both', async () => {
        expect((await stagedBranches(people.branchHolder, 'EMPLOYEE')).sort()).toEqual(
          [branchA, branchB].sort()
        );
        expect(await groupCAdmitted(people.branchHolder)).toBeNull();
      });
    });

    it('refuses an ADMIN who only holds the Owner / Operator template at a branch they are not assigned to', async () => {
      // OW5: the template is an operational bundle, not ownership.
      expect(await stagedBranches(people.proprietorTemplateAdmin, 'ADMIN')).toEqual([]);
      expect((await caller(people.proprietorTemplateAdmin, 'ADMIN').options()).branches).toEqual(
        []
      );
      await expect(
        caller(people.proprietorTemplateAdmin, 'ADMIN').preview(
          file([row], branchB, location.storeB)
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: expect.stringContaining('outside your access'),
      });
    });

    it('admits the owner (role ADMIN with all-capability access) at every branch without an assignment', async () => {
      expect((await stagedBranches(people.owner, 'ADMIN')).sort()).toEqual(
        [branchA, branchB].sort()
      );
      const options = await caller(people.owner, 'ADMIN').options();
      expect(options.branches.map((branch) => branch.id).sort()).toEqual([branchA, branchB].sort());
      expect(
        (await caller(people.owner, 'ADMIN').preview(file([row], branchB, location.storeB)))
          .canCommit
      ).toBe(true);
    });
  });

  describe('P10 stock safety', () => {
    it('refuses a blank-expiry row that joins a batch whose recorded expiry has passed', async () => {
      const errors = await errorsOf(file([`EXP-1,${pack.expired},OLD-1,,25.00,1.25,10,10`]));
      expect(errors).toContain('expiry that has passed');
    });

    it.each([
      ['quarantine', location.quarantineA],
      ['transit', location.transitA],
    ])('refuses a %s location', async (_label, stockLocationId) => {
      await expect(
        preview(
          file([`LOC-1,${pack.plain},LOT-L,2099-06,25.00,1.25,10,10`], branchA, stockLocationId)
        )
      ).rejects.toThrow('cannot be imported into quarantine');
    });

    it.each(['STORE', 'RACK_BIN', 'FRIDGE', 'SAFE', 'QUARANTINE', 'TRANSIT', 'RETURNS'] as const)(
      'checks a %s location when drafting an opening line directly',
      async (kind) => {
        const { createOpeningSession, draftLine } = await import('./opening-stock');
        await tenant(async (tx) => {
          const locationId = id('draft_' + kind);
          await tx.pharmacyStockLocation.create({
            data: {
              id: locationId,
              organizationId: org,
              branchId: branchA,
              code: locationId,
              name: kind,
              kind,
            },
          });
          const session = await createOpeningSession(tx, scope(), { openingAt: new Date() });
          const draft = draftLine(tx, scope(), {
            sessionId: session.id,
            stockLocationId: locationId,
            sourceRef: id('draft'),
            manufacturingBatchId: null,
            batchNumber: null,
            expiryDate: null,
            expiryPrecision: null,
            printedMrpMinor: 2500,
            unitCostMinor: 125,
            packLevelId: pack.plain,
            unitsPerPack: 10,
            expectedUnits: 10,
            countedUnits: 10,
          });
          if (['QUARANTINE', 'TRANSIT', 'RETURNS'].includes(kind)) {
            await expect(draft).rejects.toMatchObject({ reason: 'LOCATION_NOT_SELLABLE' });
            expect(
              await tx.pharmacyOpeningStockLine.count({ where: { sessionId: session.id } })
            ).toBe(0);
          } else {
            await expect(draft).resolves.toMatchObject({ line: { stockLocationId: locationId } });
          }
        });
      }
    );

    it('refuses a controlled medicine and explains the witnessed support process', async () => {
      const errors = await errorsOf(
        file([`CD-1,${pack.controlled},CD-LOT,2099-06,25.00,1.25,10,10`])
      );
      expect(errors).toContain(
        'Controlled medicines cannot be added through this import. Ask DevFathom support to record the opening balance with a pharmacist as witness.'
      );
    });

    it('refuses a blank-batch row a later file imports again into the same branch', async () => {
      const row = `UNREC-1,${pack.plain},,,25.00,1.25,10,10`;
      const first = await commit(file([row]));
      expect(first.totalUnits).toBe(10);
      // A different file (another session) with the same stock and source reference.
      expect(
        await errorsOf(file([row, `OTHER-1,${pack.plain},LOT-X,2099-06,25.00,1.25,5,5`]))
      ).toContain('already brought this stock');
      // The same pack with no batch and no expiry under a renamed reference is the same stock.
      expect(await errorsOf(file([`UNREC-RENAMED,${pack.plain},,,25.00,1.25,10,10`]))).toContain(
        'already brought this stock'
      );
    });
  });
});
