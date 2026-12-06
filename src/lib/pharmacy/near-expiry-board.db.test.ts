/**
 * X13: the near-expiry board against migrated PostgreSQL with forced row security.
 *
 * - a value above int4 (2,147,483,647 paisa) is returned exactly, not an overflow error;
 * - the buckets equal the original four-window query on a fixture with all four buckets;
 * - another branch and another organisation never reach a bucket.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const NOW = new Date('2026-09-02T09:00:00.000Z');
const DAY_MS = 86_400_000;
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  ledger: typeof import('./stock-ledger');
  operations: typeof import('./inventory-operations');
};
let deps: Deps;
let unique = 0;
const tag = (label: string) => `${suffix}-${label}-${(unique += 1)}`;
const orgs: string[] = [];

type Fixture = {
  organizationId: string;
  branchId: string;
  packLevelId: string;
  medicineId: string;
  locationId: string;
};

async function tenant(label: string): Promise<string> {
  const id = `org_x13_${label}_${suffix}`;
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  await withPlatformDb((db) =>
    db.organization.create({
      data: { id, slug: id, legalName: id, displayName: id, status: 'ACTIVE' },
    })
  );
  orgs.push(id);
  return id;
}

async function fixture(db: ScopedDb, organizationId: string, label: string): Promise<Fixture> {
  const branchId = `branch_x13_${label}_${suffix}`;
  await db.pharmacyBranch.create({
    data: {
      id: branchId,
      organizationId,
      code: branchId,
      name: branchId,
      addressLine: '1 Test Road',
      city: 'Lahore',
      provinceCode: 'PB',
    },
  });
  const medicine = await db.medicine.create({
    data: {
      organizationId,
      productName: `X13 ${tag(label)}`,
      productFamily: 'PHARMACEUTICAL',
      presentations: { create: { organizationId, presentation: 'Tablet, 10 per strip' } },
    },
    include: { presentations: true },
  });
  const packLevel = await db.packLevel.create({
    data: {
      organizationId,
      presentationId: medicine.presentations[0]!.id,
      versionGroupId: `strip-${tag(label)}`,
      version: 1,
      level: 'STRIP',
      unitsPerParent: 10,
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { organizationId, branchId, code: `MAIN-${tag(label)}`, name: 'Main', kind: 'STORE' },
  });
  return {
    organizationId,
    branchId,
    packLevelId: packLevel.id,
    medicineId: medicine.id,
    locationId: location.id,
  };
}

async function stock(
  db: ScopedDb,
  f: Fixture,
  o: { days: number; units: number; unitCostMinor: number; label: string; branchId?: string }
) {
  const batch = await db.pharmacyManufacturingBatch.create({
    data: {
      organizationId: f.organizationId,
      medicineId: f.medicineId,
      batchNumber: `B-${tag(o.label)}`,
      expiresAt: inDays(o.days),
      expiryPrecision: 'DAY',
    },
  });
  await deps.ledger.receiveLot(
    db,
    { organizationId: f.organizationId, branchId: o.branchId ?? f.branchId, actorId: 'user_x13' },
    {
      manufacturingBatchId: batch.id,
      packLevelId: f.packLevelId,
      stockLocationId: f.locationId,
      unitsPerPack: 10,
      supplierName: 'Distributor Ltd',
      supplierInvoiceRef: `INV-${tag(o.label)}`,
      unitCostMinor: o.unitCostMinor,
      printedMrpMinor: o.unitCostMinor + 1,
      receivedExpiresAt: inDays(o.days),
      receivedExpiryPrecision: 'DAY',
      quantityUnits: o.units,
      idempotencyKey: `receipt-${tag(o.label)}`,
      receivedAt: new Date('2026-02-01T00:00:00.000Z'),
    }
  );
}

/** The query as it was before X13, kept verbatim for the equivalence case. */
function legacyBoard(db: ScopedDb, f: Pick<Fixture, 'organizationId' | 'branchId'>) {
  return db.$queryRaw<
    Array<{
      bucketDays: number;
      units: number;
      valueAtRiskMinor: number;
      withinSupplierReturnWindow: boolean;
    }>
  >(
    Prisma.sql`WITH windows(days) AS (VALUES (30),(60),(90),(180)) SELECT w.days AS "bucketDays",COALESCE(SUM(b."onHandUnits"),0)::int units,COALESCE(SUM(b."onHandUnits"*l."unitCostMinor"),0)::int AS "valueAtRiskMinor",COALESCE(bool_or(EXISTS(SELECT 1 FROM "pharmacy_supplier_claims" c WHERE c."organizationId"=l."organizationId" AND c."inventoryLotId"=l.id AND c.status='RESERVED' AND c."returnBy">=${NOW}::timestamp)),false) AS "withinSupplierReturnWindow" FROM windows w LEFT JOIN "pharmacy_manufacturing_batches" mb ON mb."organizationId"=${f.organizationId} AND mb."expiresAt">${NOW}::timestamp AND mb."expiresAt"<=(${NOW}::timestamp+make_interval(days=>w.days)) LEFT JOIN "pharmacy_inventory_lots" l ON l."manufacturingBatchId"=mb.id AND l."branchId"=${f.branchId} LEFT JOIN "pharmacy_stock_balances" b ON b."inventoryLotId"=l.id AND b.disposition='AVAILABLE' GROUP BY w.days ORDER BY w.days`
  );
}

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
}, 120_000);

afterAll(() => {
  orgs.length = 0;
});

describeIfDatabase('X13 near-expiry board', () => {
  it('returns a value above 2,147,483,647 paisa exactly', async () => {
    const org = await tenant('big');
    const board = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'big');
      // 30 units x Rs 1,200,000 = 3,600,000,000 paisa, beyond int4.
      await stock(db, f, { days: 20, units: 30, unitCostMinor: 120_000_000, label: 'big' });
      return deps.operations.nearExpiryBoard(db, f, NOW);
    });
    for (const row of board) {
      expect(row.valueAtRiskMinor).toBe(3_600_000_000);
      expect(row.units).toBe(30);
    }
    expect(board.map((row) => row.bucketDays)).toEqual([30, 60, 90, 180]);
  });

  it('equals the original query on a fixture with all four buckets', async () => {
    const org = await tenant('eq');
    const { board, legacy } = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'eq');
      await stock(db, f, { days: 10, units: 7, unitCostMinor: 1200, label: 'b30' });
      await stock(db, f, { days: 45, units: 11, unitCostMinor: 350, label: 'b60' });
      await stock(db, f, { days: 75, units: 13, unitCostMinor: 99, label: 'b90' });
      await stock(db, f, { days: 150, units: 17, unitCostMinor: 4000, label: 'b180' });
      await stock(db, f, { days: 400, units: 19, unitCostMinor: 500, label: 'outside' });
      return {
        board: await deps.operations.nearExpiryBoard(db, f, NOW),
        legacy: await legacyBoard(db, f),
      };
    });
    expect(board).toEqual(legacy);
    expect(board.map((row) => row.units)).toEqual([7, 18, 31, 48]);
    expect(board.map((row) => row.valueAtRiskMinor)).toEqual([
      8400,
      8400 + 3850,
      8400 + 3850 + 1287,
      8400 + 3850 + 1287 + 68000,
    ]);
  });

  it('excludes another branch and another organisation', async () => {
    const orgA = await tenant('scopeA');
    const orgB = await tenant('scopeB');
    const otherOrg = await deps.withTenantDb(orgB, async (db) => {
      const f = await fixture(db, orgB, 'scopeB');
      await stock(db, f, { days: 10, units: 100, unitCostMinor: 1000, label: 'orgB' });
      return f;
    });
    const board = await deps.withTenantDb(orgA, async (db) => {
      const f = await fixture(db, orgA, 'scopeA');
      const otherBranch = await fixture(db, orgA, 'scopeA2');
      await stock(db, f, { days: 10, units: 5, unitCostMinor: 100, label: 'mine' });
      await stock(db, otherBranch, { days: 10, units: 900, unitCostMinor: 100, label: 'branch2' });
      return deps.operations.nearExpiryBoard(db, f, NOW);
    });
    expect(board[0]).toMatchObject({ units: 5, valueAtRiskMinor: 500 });
    const asB = await deps.withTenantDb(orgB, (db) =>
      deps.operations.nearExpiryBoard(db, otherOrg, NOW)
    );
    expect(asB[0]).toMatchObject({ units: 100, valueAtRiskMinor: 100_000 });
  });
});
