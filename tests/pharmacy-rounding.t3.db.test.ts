import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { assertDisposableRlsDatabase } from './disposable-rls-database';
import { cleanupOrganizations, leftoverRows } from './pharmacy-sop-auto-schedule-fixtures';
import type { TRPCContext } from '@/server/trpc';

const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const suUrl = process.env.PHARMACY_DB_TEST_SUPERUSER_URL;
if (runtimeUrl) process.env.DATABASE_URL = runtimeUrl;

vi.mock('@/server/audit', async (load) => ({
  ...(await load<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

describe.runIf(ownerUrl && runtimeUrl && suUrl)('printed MRP on a 100-tablet box', () => {
  const org = 't3_' + randomUUID();

  // The catalogue, lot and audit tables refuse deletes by design, so the run's own rows are
  // removed with the runner's superuser (the same helper the other pharmacy suites use).
  afterAll(async () => {
    const su = new pg.Client({ connectionString: suUrl });
    await su.connect();
    try {
      await cleanupOrganizations(su, [org]);
      expect(await leftoverRows(su, [org])).toBe(0);
    } finally {
      await su.end();
    }
  });

  it('refuses a zero tablet price before queueing and stores the approved one-paisa increment', async () => {
    assertDisposableRlsDatabase(ownerUrl!);
    assertDisposableRlsDatabase(runtimeUrl!);
    const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { pharmacyMedicineRouter } = await import('@/server/routers/pharmacy-medicine');
    const editor = org + '_editor';
    const reviewer = org + '_reviewer';
    const flags = 'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname=current_user';
    const restricted = [{ rolsuper: false, rolbypassrls: false }];
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    try {
      expect((await owner.query(flags)).rows).toEqual(restricted);
      await owner.query("SELECT set_config('app.is_platform_admin','true',false)");
      await owner.query(
        `INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","createdAt","updatedAt","requireApprovalAuthenticator")
         VALUES ($1,$1,$1,$1,'ACTIVE','SHARED',now(),now(),false)`,
        [org]
      );
      await owner.query(
        `INSERT INTO organization_departments (id,"organizationId",key,name,"updatedAt") VALUES ($1,$2,'Pharmacy','Pharmacy',now())`,
        [randomUUID(), org]
      );
      for (const who of [editor, reviewer]) {
        await owner.query(
          `INSERT INTO users (id,"organizationId",name,email,department,title,role,"updatedAt")
          VALUES ($1,$2,$1,$1,'Pharmacy','Staff','ADMIN',now())`,
          [who, org]
        );
      }
      await owner.query(
        `INSERT INTO user_permission_overrides (id,"organizationId","userId",capability,effect,reason,"updatedAt")
        VALUES ($1,$2,$3,'pharmacy:catalogue-review','ALLOW','Fixture',now())`,
        [randomUUID(), org, reviewer]
      );
      const db = createTenantDb(org, editor);
      expect(await db.$queryRawUnsafe(flags)).toEqual(restricted);
      const medicine = await db.medicine.create({
        data: { productName: 'Fixture tablets', productFamily: 'PHARMACEUTICAL' },
      });
      const presentation = await db.presentation.create({
        data: { medicineId: medicine.id, presentation: 'Box of 100', dosageForm: 'Tablet' },
      });
      const pack = await db.packLevel.create({
        data: {
          presentationId: presentation.id,
          versionGroupId: 'box',
          version: 1,
          level: 'BOX',
          unitsPerParent: 100,
          effectiveFrom: new Date('2020-01-01'),
        },
      });
      const caller = (who: string) =>
        pharmacyMedicineRouter.createCaller({
          db: createTenantDb(org, who),
          entitlements: {
            organizationId: org,
            enabledModules: ['pharmacy-core'],
            activeSeats: 2,
            seatLimit: 10,
            modules: [],
            limits: {},
          },
          session: {
            expires: 'later',
            user: { id: who, role: 'ADMIN', status: 'ACTIVE', organizationId: org },
          },
          organization: null,
          support: null,
          requestMeta: { ip: null, userAgent: null },
          audit: { detail: {} },
        } as unknown as TRPCContext);
      const input = {
        packLevelId: pack.id,
        batchReference: 'fixture-batch',
        printedMrpMinor: 5000,
      };
      await expect(
        caller(editor).recordPrintedMrp({ ...input, roundingIncrementMinor: 100 })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/tablet/i) });
      expect(await db.pharmacyCatalogueEdit.count()).toBe(0);
      expect(await db.medicinePackMrp.count()).toBe(0);
      const edit = await caller(editor).recordPrintedMrp({ ...input, roundingIncrementMinor: 1 });
      await caller(reviewer).decideCatalogueEdit({ editId: edit.id, decision: 'APPROVE' });
      expect(await db.medicinePackMrp.findMany()).toMatchObject([
        { ...input, roundingIncrementMinor: 1 },
      ]);

      // A receipt can arrive while a proposal awaits review. Its frozen pack
      // size and printed price are the inputs the bill will actually use.
      const batchReference = 'pending-receipt';
      const pending = await caller(editor).recordPrintedMrp({
        ...input,
        batchReference,
        roundingIncrementMinor: 50,
      });
      const branch = await db.pharmacyBranch.create({
        data: {
          code: 'T3',
          name: 'Fixture branch',
          addressLine: 'Fixture street',
          city: 'Fixture city',
          provinceCode: 'PB',
        },
      });
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          medicineId: medicine.id,
          batchNumber: batchReference,
        },
      });
      await db.pharmacyInventoryLot.create({
        data: {
          packLevelId: pack.id,
          branchId: branch.id,
          manufacturingBatchId: batch.id,
          unitsPerPack: 200,
          printedMrpMinor: 5000,
          unitCostMinor: 1,
          supplierName: 'Fixture supplier',
          supplierInvoiceRef: 'T3',
          receivedAt: new Date(),
        },
      });
      await expect(
        caller(reviewer).decideCatalogueEdit({ editId: pending.id, decision: 'APPROVE' })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringMatching(/tablet/i) });
      expect(await db.medicinePackMrp.count({ where: { batchReference } })).toBe(0);
      expect(
        await db.pharmacyCatalogueEdit.findUniqueOrThrow({ where: { id: pending.id } })
      ).toMatchObject({ status: 'PENDING' });

      // A rule saved before the new guard can still be queried.
      const legacyRule = await db.medicinePackMrp.create({
        data: { ...input, batchReference: 'legacy-fixture', roundingIncrementMinor: 100 },
      });
      await expect(
        caller(editor).deriveLooseUnitPrice({ mrpId: legacyRule.id, canonicalUnitsInPack: 100 })
      ).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message:
          'The price for one sale unit would be zero. Check the printed MRP and rounding increment.',
      });
    } finally {
      await owner.end();
    }
  });
});
