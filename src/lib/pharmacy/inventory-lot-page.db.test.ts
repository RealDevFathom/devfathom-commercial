/**
 * P2c: the paged inventory lot reader against migrated PostgreSQL with forced row security,
 * under the runtime role.
 *
 * - each status, search, medicine, location and sort is applied in the database;
 * - totals are whole-branch aggregates;
 * - consecutive pages never overlap and never skip;
 * - another branch and another organisation are never reached.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const NOW = new Date('2026-09-02T09:00:00.000Z');
const DAY_MS = 86_400_000;
// The reader judges expiry at the instant it is given: a month on, the 10-day lot has expired.
const READ_AT = new Date(NOW.getTime() + 30 * DAY_MS);
const inDays = (days: number) => new Date(NOW.getTime() + days * DAY_MS);

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  ledger: typeof import('./stock-ledger');
  operations: typeof import('./inventory-operations');
  page: typeof import('./inventory-lot-page');
};
let deps: Deps;
let unique = 0;
const tag = (label: string) => `${suffix}-${label}-${(unique += 1)}`;

type Site = {
  organizationId: string;
  branchId: string;
  packLevelId: string;
  locationId: string;
  medicines: Record<string, { id: string; packLevelId: string }>;
};

async function tenant(label: string): Promise<string> {
  const id = `org_p2c_${label}_${suffix}`;
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  await withPlatformDb((db) =>
    db.organization.create({
      data: { id, slug: id, legalName: id, displayName: id, status: 'ACTIVE' },
    })
  );
  return id;
}

async function branch(db: ScopedDb, organizationId: string, label: string, names: string[]) {
  const branchId = `branch_p2c_${label}_${suffix}`;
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
  const location = await db.pharmacyStockLocation.create({
    data: { organizationId, branchId, code: `MAIN-${tag(label)}`, name: 'Main', kind: 'STORE' },
  });
  const medicines: Site['medicines'] = {};
  for (const name of names) {
    const medicine = await db.medicine.create({
      data: {
        organizationId,
        productName: name,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId, presentation: 'Tablet, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const pack = await db.packLevel.create({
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
    medicines[name] = { id: medicine.id, packLevelId: pack.id };
  }
  return { organizationId, branchId, locationId: location.id, medicines } as Omit<
    Site,
    'packLevelId'
  > as Site;
}

async function lot(db: ScopedDb, site: Site, medicine: string, days: number, units: number) {
  const m = site.medicines[medicine]!;
  const batch = await db.pharmacyManufacturingBatch.create({
    data: {
      organizationId: site.organizationId,
      medicineId: m.id,
      batchNumber: `B-${tag(medicine)}`,
      expiresAt: inDays(days),
      expiryPrecision: 'DAY',
    },
  });
  const received = await deps.ledger.receiveLot(
    db,
    { organizationId: site.organizationId, branchId: site.branchId, actorId: 'user_p2c' },
    {
      manufacturingBatchId: batch.id,
      packLevelId: m.packLevelId,
      stockLocationId: site.locationId,
      unitsPerPack: 10,
      supplierName: 'Distributor Ltd',
      supplierInvoiceRef: `INV-${tag(medicine)}`,
      unitCostMinor: 100,
      printedMrpMinor: 200,
      receivedExpiresAt: inDays(days),
      receivedExpiryPrecision: 'DAY',
      quantityUnits: units,
      idempotencyKey: `receipt-${tag(medicine)}`,
      receivedAt: new Date('2026-02-01T00:00:00.000Z'),
    }
  );
  return (received as { lot: { id: string } }).lot.id;
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scopedDb, ledger, operations, page, roleGuard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('./stock-ledger'),
    import('./inventory-operations'),
    import('./inventory-lot-page'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = { withTenantDb: scopedDb.withTenantDb, ledger, operations, page };
  await roleGuard.assertRlsEnforcingRole(scopedDb.withPlatformDb);
}, 120_000);

afterAll(() => undefined);

describeIfDatabase('P2c paged inventory lots', () => {
  let orgA: string;
  let orgB: string;
  let siteA: Site;
  let siteA2: Site;
  let siteB: Site;
  let lots: Record<'L1' | 'L2' | 'L3' | 'L4' | 'L5', string>;
  let otherBranchLot: string;
  let otherOrgLot: string;

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    orgA = await tenant('a');
    orgB = await tenant('b');
    await deps.withTenantDb(orgA, async (db) => {
      siteA = await branch(db, orgA, 'a1', ['Alpha', 'Beta']);
      siteA2 = await branch(db, orgA, 'a2', ['Alpha2']);
      const L1 = await lot(db, siteA, 'Alpha', 10, 50); // expired at READ_AT
      const L2 = await lot(db, siteA, 'Beta', 100, 70);
      const L3 = await lot(db, siteA, 'Alpha', 200, 90); // 30 units quarantined
      const L4 = await lot(db, siteA, 'Beta', 300, 40); // 20 units damaged
      const L5 = await lot(db, siteA, 'Alpha', 400, 10); // nothing left available after write-down
      const scope = { organizationId: orgA, branchId: siteA.branchId, actorId: 'user_p2c' };
      await deps.operations.quarantinePart(db, scope, {
        inventoryLotId: L3,
        stockLocationId: siteA.locationId,
        units: 30,
        reason: 'p2c quarantine',
        idempotencyKeyPrefix: `q-${suffix}`,
      });
      await deps.operations.quarantinePart(db, scope, {
        inventoryLotId: L4,
        stockLocationId: siteA.locationId,
        units: 20,
        damaged: true,
        reason: 'p2c damage',
        idempotencyKeyPrefix: `d-${suffix}`,
      });
      await deps.operations.quarantinePart(db, scope, {
        inventoryLotId: L5,
        stockLocationId: siteA.locationId,
        units: 10,
        reason: 'p2c all held',
        idempotencyKeyPrefix: `h-${suffix}`,
      });
      lots = { L1, L2, L3, L4, L5 };
      otherBranchLot = await lot(db, siteA2, 'Alpha2', 20, 5);
    });
    await deps.withTenantDb(orgB, async (db) => {
      siteB = await branch(db, orgB, 'b1', ['Alpha']);
      otherOrgLot = await lot(db, siteB, 'Alpha', 20, 5);
    });
  }, 180_000);

  const read = (
    org: string,
    site: Pick<Site, 'organizationId' | 'branchId'>,
    input: Parameters<Deps['page']['readInventoryLotPage']>[2] = {}
  ) =>
    deps.withTenantDb(org, (db) =>
      deps.page.readInventoryLotPage(
        db,
        { organizationId: site.organizationId, branchId: site.branchId },
        input,
        READ_AT
      )
    );
  const idsOf = async (input: Parameters<typeof read>[2]) =>
    (await read(orgA, siteA, input)).rows.map((row) => row.id);

  it('lists every lot of the branch, earliest expiry first, and no other branch', async () => {
    const page = await read(orgA, siteA);
    expect(page.rows.map((row) => row.id)).toEqual([lots.L1, lots.L2, lots.L3, lots.L4, lots.L5]);
    expect(page).toMatchObject({ total: 5, hasMore: false, page: 1, pageCount: 1, pageSize: 50 });
    expect(page.rows.map((row) => row.id)).not.toContain(otherBranchLot);
  });

  it('splits the stock by status in the database', async () => {
    expect(await idsOf({ status: 'sellable' })).toEqual([lots.L2, lots.L3, lots.L4]);
    expect(await idsOf({ status: 'expired' })).toEqual([lots.L1]);
    expect(await idsOf({ status: 'quarantined' })).toEqual([lots.L3, lots.L5]);
    expect(await idsOf({ status: 'damaged' })).toEqual([lots.L4]);
    expect(await idsOf({ status: 'held' })).toEqual([lots.L3, lots.L4, lots.L5]);
  });

  it('carries every balance of the lot, with its location', async () => {
    const [row] = (await read(orgA, siteA, { status: 'quarantined' })).rows;
    expect(row!.balances.map((b) => [b.disposition, b.onHandUnits]).sort()).toEqual([
      ['AVAILABLE', 60],
      ['QUARANTINE', 30],
    ]);
    expect(row!.balances[0]!.location.id).toBe(siteA.locationId);
  });

  it('searches the product name, narrows by medicine and location, and sorts', async () => {
    expect(await idsOf({ search: 'alpha' })).toEqual([lots.L1, lots.L3, lots.L5]);
    expect(await idsOf({ search: 'ALPHA', status: 'sellable' })).toEqual([lots.L3]);
    expect(await idsOf({ search: '%' })).toEqual([]);
    expect(await idsOf({ medicineId: siteA.medicines.Beta!.id })).toEqual([lots.L2, lots.L4]);
    expect(await idsOf({ locationId: siteA.locationId })).toHaveLength(5);
    expect(await idsOf({ locationId: 'no-such-location' })).toEqual([]);
    expect(await idsOf({ sort: 'medicine' })).toEqual([
      lots.L1,
      lots.L3,
      lots.L5,
      lots.L2,
      lots.L4,
    ]);
    expect(await idsOf({ sort: 'received' })).toEqual([
      lots.L5,
      lots.L4,
      lots.L3,
      lots.L2,
      lots.L1,
    ]);
  });

  it('totals the whole branch with aggregates, apart from the page size', async () => {
    const totals = await deps.withTenantDb(orgA, (db) =>
      deps.page.readInventoryStockTotals(
        db,
        { organizationId: orgA, branchId: siteA.branchId },
        READ_AT
      )
    );
    // Available: L2 70 + L3 60 + L4 20 = 150 sellable; L1 50 expired; held 30 + 20 + 10.
    expect(totals).toEqual({ sellableUnits: 150, expiredUnits: 50, heldUnits: 60 });
  });

  it('pages without overlap or gap and clamps a page past the end', async () => {
    const seen: string[] = [];
    for (const page of [1, 2, 3]) {
      const read1 = await read(orgA, siteA, { page, pageSize: 2 });
      expect(read1.rows).toHaveLength(page === 3 ? 1 : 2);
      expect(read1.hasMore).toBe(page < 3);
      expect(read1.total).toBe(5);
      seen.push(...read1.rows.map((row) => row.id));
    }
    expect(seen).toEqual(await idsOf({ pageSize: 100 }));
    const past = await read(orgA, siteA, { page: 99, pageSize: 2 });
    expect(past).toMatchObject({ page: 3, pageCount: 3, hasMore: false });
    expect(past.rows.map((row) => row.id)).toEqual([lots.L5]);
  });

  it('never returns more than the hard maximum', async () => {
    expect((await read(orgA, siteA, { pageSize: 100_000 })).pageSize).toBe(100);
  });

  it('finds nothing of another branch or another organisation', async () => {
    // Organisation A's session, asking for another organisation's branch.
    const crossOrg = await read(orgA, siteB);
    expect(crossOrg).toMatchObject({ rows: [], total: 0, hasMore: false });
    // Organisation B's session, asking for organisation A's branch.
    expect(await read(orgB, siteA)).toMatchObject({ rows: [], total: 0 });
    // Same organisation, the other branch only sees its own lot.
    expect((await read(orgA, siteA2)).rows.map((row) => row.id)).toEqual([otherBranchLot]);
    expect((await read(orgB, siteB)).rows.map((row) => row.id)).toEqual([otherOrgLot]);
    const totals = await deps.withTenantDb(orgA, (db) =>
      deps.page.readInventoryStockTotals(
        db,
        { organizationId: orgB, branchId: siteB.branchId },
        READ_AT
      )
    );
    expect(totals).toEqual({ sellableUnits: 0, expiredUnits: 0, heldUnits: 0 });
  });

  it('names the lot a draft receipt copies its pack from, only within the branch', async () => {
    const drafts = await deps.withTenantDb(orgA, (db) =>
      deps.page.readDraftLotsByMedicine(db, { organizationId: orgA, branchId: siteA.branchId }, [
        siteA.medicines.Alpha!.id,
        siteA.medicines.Beta!.id,
        siteA2.medicines.Alpha2!.id,
      ])
    );
    // Last available lot in earliest-expiry order, and none for the other branch's medicine.
    expect(drafts.get(siteA.medicines.Alpha!.id)?.id).toBe(lots.L3);
    expect(drafts.get(siteA.medicines.Beta!.id)?.id).toBe(lots.L4);
    expect(drafts.has(siteA2.medicines.Alpha2!.id)).toBe(false);
  });
});
