/**
 * G93: closing a recall locks the affected inventory lots, in id order, before it
 * reads their holdings and closes the notice. Needs a migrated PostgreSQL with
 * forced row security; skipped when no database URL is set.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG = `org_g93_${suffix}`;
const BRANCH = `branch_g93_${suffix}`;
const ACTOR = 'user_g93';
const NOW = new Date('2026-09-02T09:00:00.000Z');
const LATER = new Date('2027-10-01T00:00:00.000Z');

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  ledger: typeof import('./stock-ledger');
  operations: typeof import('./inventory-operations');
};
let deps: Deps;
let n = 0;
const tag = (label: string) => `${suffix}-${label}-${++n}`;
const inOrg = <T>(work: (db: ScopedDb) => Promise<T>) => deps.withTenantDb(ORG, work);
const scope = { organizationId: ORG, branchId: BRANCH, actorId: ACTOR };

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scopedDb, ledger, operations, roleGuard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('./stock-ledger'),
    import('./inventory-operations'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = { withTenantDb: scopedDb.withTenantDb, ledger, operations };
  await roleGuard.assertRlsEnforcingRole(scopedDb.withPlatformDb);
  await scopedDb.withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: ORG,
        slug: ORG,
        legalName: ORG,
        displayName: ORG,
        status: 'ACTIVE' as const,
      },
    })
  );
}, 120_000);

afterAll(() => undefined);

async function fixture() {
  return inOrg(async (db) => {
    await db.pharmacyBranch.createMany({
      data: [
        {
          id: BRANCH,
          organizationId: ORG,
          code: BRANCH,
          name: BRANCH,
          addressLine: '1 Test Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      ],
      skipDuplicates: true,
    });
    const medicine = await db.medicine.create({
      data: {
        organizationId: ORG,
        productName: `Paracetamol ${tag('m')}`,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId: ORG, presentation: 'Tablet, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId: ORG,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${tag('p')}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const location = await db.pharmacyStockLocation.create({
      data: { organizationId: ORG, branchId: BRANCH, code: tag('L'), name: 'Main', kind: 'STORE' },
    });
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: ORG,
        medicineId: medicine.id,
        batchNumber: tag('B'),
        expiresAt: LATER,
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await deps.ledger.receiveLot(db, scope, {
      manufacturingBatchId: batch.id,
      packLevelId: packLevel.id,
      stockLocationId: location.id,
      unitsPerPack: 10,
      supplierName: 'Distributor Ltd',
      supplierInvoiceRef: tag('INV'),
      unitCostMinor: 1200,
      printedMrpMinor: 2000,
      receivedExpiresAt: LATER,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 10,
      idempotencyKey: tag('receipt'),
      receivedAt: new Date('2026-02-01T00:00:00.000Z'),
    });
    return { medicineId: medicine.id, batchId: batch.id, lotId: lot.id };
  });
}

describeIfDatabase('G93 closeRecall locks the affected lots', () => {
  it('waits for a transaction holding an affected lot, then closes correctly', async () => {
    const f = await fixture();
    const notice = await inOrg(async (db) => {
      const created = await deps.operations.createRecall(db, scope, {
        batchId: f.batchId,
        reference: tag('recall'),
        reason: 'Manual notice',
      });
      await deps.operations.acknowledgeRecall(db, scope, created.id);
      return created;
    });

    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    let held!: () => void;
    const ready = new Promise<void>((resolve) => (held = resolve));
    // Stands in for a concurrent sale, transfer or adjustment that holds the lot row.
    const holder = inOrg(async (db) => {
      await db.$queryRaw`SELECT id FROM "pharmacy_inventory_lots" WHERE id = ${f.lotId} FOR NO KEY UPDATE`;
      held();
      await gate;
    });
    await Promise.race([ready, holder]);

    let pid!: (value: number) => void;
    const backend = new Promise<number>((resolve) => (pid = resolve));
    let closed = false;
    const closer = inOrg(async (db) => {
      const [row] = await db.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      pid(row!.pid);
      const result = await deps.operations.closeRecall(db, scope, notice.id);
      closed = true;
      return result;
    });
    const outcomes = Promise.allSettled([holder, closer]);
    try {
      const closerPid = await backend;
      await expect
        .poll(
          () =>
            inOrg(async (db) => {
              const [row] = await db.$queryRaw<Array<{ waiting: boolean }>>`
                SELECT EXISTS (SELECT 1 FROM pg_stat_activity
                  WHERE pid = ${closerPid} AND wait_event_type = 'Lock') AS waiting`;
              return row?.waiting;
            }),
          { timeout: 3000 }
        )
        .toBe(true);
      expect(closed).toBe(false);
    } finally {
      release();
      const results = await outcomes;
      for (const result of results) expect(result.status).toBe('fulfilled');
    }
    await inOrg(async (db) => {
      expect(
        await db.pharmacyRecallNotice.findFirstOrThrow({ where: { id: notice.id } })
      ).toMatchObject({ status: 'CLOSED' });
      expect(
        await db.pharmacyManufacturingBatch.findFirstOrThrow({ where: { id: f.batchId } })
      ).toMatchObject({ state: 'RECALLED', releasedAt: null });
    });
  }, 30_000);

  it('keeps a lot held by two recalls recalled when one of them is closed', async () => {
    const f = await fixture();
    const [closing, other] = await inOrg(async (db) => {
      const first = await deps.operations.createRecall(db, scope, {
        batchId: f.batchId,
        reference: tag('recall-batch'),
        reason: 'Batch notice',
      });
      const second = await deps.operations.createRecall(db, scope, {
        medicineId: f.medicineId,
        reference: tag('recall-medicine'),
        reason: 'Medicine notice',
      });
      await deps.operations.acknowledgeRecall(db, scope, first.id);
      return [first, second];
    });
    await inOrg((db) => deps.operations.closeRecall(db, scope, closing.id));
    await inOrg(async (db) => {
      expect(
        await db.pharmacyManufacturingBatch.findFirstOrThrow({ where: { id: f.batchId } })
      ).toMatchObject({ state: 'RECALLED' });
      expect(
        await db.pharmacyRecallNotice.findFirstOrThrow({ where: { id: other.id } })
      ).toMatchObject({ status: 'OPEN' });
      await expect(
        deps.ledger.allocateForSale(db, scope, {
          medicineId: f.medicineId,
          requiredUnits: 1,
          at: NOW,
          idempotencyKeyPrefix: tag('sale'),
        })
      ).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
    });
  });
});
