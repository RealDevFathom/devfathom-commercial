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
  picker: typeof import('./inventory-lot-picker');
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
  const [scopedDb, ledger, operations, page, picker, roleGuard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('./stock-ledger'),
    import('./inventory-operations'),
    import('./inventory-lot-page'),
    import('./inventory-lot-picker'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = { withTenantDb: scopedDb.withTenantDb, ledger, operations, page, picker };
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
    expect(totals).toEqual({
      sellableUnits: 150,
      expiredUnits: 50,
      heldUnits: 60,
      recalledUnits: 0,
    });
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
    expect(totals).toEqual({
      sellableUnits: 0,
      expiredUnits: 0,
      heldUnits: 0,
      recalledUnits: 0,
    });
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

describeIfDatabase('GTIN-filtered inventory page', () => {
  it('matches only active linked packs and pages each lot once across equivalent codes', async () => {
    const organizationId = await tenant('gtin');
    await deps.withTenantDb(organizationId, async (db) => {
      const site = await branch(db, organizationId, 'gtin', ['Alpha']);
      const { id, packLevelId } = site.medicines.Alpha!;
      const { presentationId } = await db.packLevel.findUniqueOrThrow({
        where: { id: packLevelId },
      });
      const sibling = await db.packLevel.create({
        data: {
          organizationId,
          presentationId,
          versionGroupId: tag('box'),
          version: 1,
          level: 'BOX',
          unitsPerParent: 10,
          effectiveFrom: NOW,
        },
      });
      site.medicines.Box = { id, packLevelId: sibling.id };
      const expired = await lot(db, site, 'Alpha', 10, 20);
      const fresh = await lot(db, site, 'Alpha', 100, 30);
      const box = await lot(db, site, 'Box', 110, 30);
      const barcode = { organizationId, presentationId, packLevelId };
      await db.medicineBarcode.createMany({
        data: [
          {
            ...barcode,
            type: 'MANUFACTURER',
            code: '036000291452',
            normalizedCode: '036000291452',
          },
          { ...barcode, type: 'GTIN', code: '96385074', normalizedCode: '96385074' },
          { ...barcode, type: 'GTIN', code: '00000096385074', normalizedCode: '00000096385074' },
          { ...barcode, type: 'INTERNAL', code: '12345670', normalizedCode: '12345670' },
          {
            ...barcode,
            type: 'GTIN',
            packLevelId: null,
            code: '4006381333931',
            normalizedCode: '4006381333931',
          },
          {
            ...barcode,
            type: 'GTIN',
            packLevelId: sibling.id,
            code: '10012345000017',
            normalizedCode: '10012345000017',
          },
        ],
      });
      const scope = { organizationId, branchId: site.branchId };
      const read = (
        search: string,
        input: Parameters<Deps['page']['readInventoryLotPage']>[2] = {}
      ) => deps.page.readInventoryLotPage(db, scope, { search, ...input }, READ_AT);
      const page = await read('000096385074', { page: 99, pageSize: 1 });
      expect(page).toMatchObject({ total: 2, page: 2, pageCount: 2, rows: [{ id: fresh }] });
      expect((await read('00036000291452')).rows.map((row) => row.id)).toEqual([expired, fresh]);
      expect(
        await read('96385074', { status: 'expired', locationId: site.locationId })
      ).toMatchObject({
        total: 1,
        rows: [{ id: expired }],
      });
      expect((await read('96385074', { locationId: 'elsewhere' })).total).toBe(0);
      expect((await read('12345670')).total).toBe(0);
      expect((await read('4006381333931')).total).toBe(0);
      expect(await read('10012345000017')).toMatchObject({ total: 1, rows: [{ id: box }] });
      await db.packLevel.update({ where: { id: sibling.id }, data: { effectiveTo: READ_AT } });
      expect((await read('10012345000017')).total).toBe(0);
    });
  });
});

describeIfDatabase('text-filtered inventory page', () => {
  it('keeps one ordered row per matching lot through filtering and page clamping', async () => {
    const org = await tenant('search');
    const otherOrg = await tenant('search_other');
    const literal = 'QA%_\\mix';
    type LotSpec = {
      key: string;
      medicine: string;
      batch?: string;
      supplier?: string;
      expiresAt?: Date | null;
      locations?: string[];
    };
    const idOf = (key: string) => `${suffix}-search-${key}`;
    async function seed(db: ScopedDb, site: Site, spec: LotSpec) {
      const id = idOf(spec.key);
      const { id: medicineId, packLevelId } = site.medicines[spec.medicine]!;
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: site.organizationId,
          medicineId,
          batchNumber: spec.batch ?? 'Regular batch',
          expiresAt: spec.expiresAt === undefined ? inDays(90) : spec.expiresAt,
        },
      });
      await db.pharmacyInventoryLot.create({
        data: {
          id,
          organizationId: site.organizationId,
          branchId: site.branchId,
          manufacturingBatchId: batch.id,
          packLevelId,
          supplierName: spec.supplier ?? 'Regular supplier',
          supplierInvoiceRef: id,
          unitsPerPack: 10,
          unitCostMinor: 100,
          printedMrpMinor: 200,
          createdAt: NOW,
        },
      });
      await db.pharmacyStockMovement.createMany({
        data: (spec.locations ?? [site.locationId]).map((stockLocationId) => ({
          organizationId: site.organizationId,
          branchId: site.branchId,
          inventoryLotId: id,
          stockLocationId,
          kind: 'RECEIPT',
          disposition: 'AVAILABLE',
          quantityUnits: 10,
          sealedPackDelta: 1,
          actorId: 'user_p2c',
          idempotencyKey: `${id}-${stockLocationId}`,
        })),
      });
    }
    const { main, annex, rack } = await deps.withTenantDb(org, async (db) => {
      const main = await branch(db, org, 'text_main', [
        `Alpha ${literal}`,
        'Bravo',
        'Charlie',
        'Delta',
        'Expired',
        'Without stock',
        'Zulu QAbXmix',
      ]);
      const annex = await branch(db, org, 'text_annex', [`Alpha ${literal}`]);
      const rack = await db.pharmacyStockLocation.create({
        data: {
          organizationId: org,
          branchId: main.branchId,
          code: 'SIDE',
          name: 'Side',
          kind: 'STORE',
        },
      });
      await db.medicine.update({
        where: { id: main.medicines.Bravo!.id },
        data: { brandName: literal },
      });
      await seed(db, main, { key: 'product', medicine: `Alpha ${literal}` });
      await seed(db, main, {
        key: 'brand',
        medicine: 'Bravo',
        locations: [main.locationId, rack.id],
      });
      await seed(db, main, { key: 'batch', medicine: 'Charlie', batch: literal, expiresAt: null });
      for (const key of ['supplier-b', 'supplier-a']) {
        await seed(db, main, { key, medicine: 'Delta', batch: key, supplier: literal });
      }
      await seed(db, main, {
        key: 'expired',
        medicine: 'Expired',
        supplier: literal,
        expiresAt: READ_AT,
      });
      await seed(db, main, {
        key: 'without-stock',
        medicine: 'Without stock',
        supplier: literal,
        locations: [],
      });
      await seed(db, main, { key: 'wildcard-decoy', medicine: 'Zulu QAbXmix' });
      await seed(db, annex, { key: 'annex', medicine: `Alpha ${literal}` });
      return { main, annex, rack };
    });
    const foreign = await deps.withTenantDb(otherOrg, async (db) => {
      const site = await branch(db, otherOrg, 'text_foreign', [`Alpha ${literal}`]);
      await seed(db, site, { key: 'foreign', medicine: `Alpha ${literal}` });
      return site;
    });
    const filtered = {
      status: 'sellable',
      search: literal.toLowerCase(),
      sort: 'medicine',
    } as const;
    await deps.withTenantDb(org, async (db) => {
      const read = (
        { organizationId, branchId }: Site,
        input: Parameters<Deps['page']['readInventoryLotPage']>[2] = {}
      ) =>
        deps.page.readInventoryLotPage(
          db,
          { organizationId, branchId },
          { ...filtered, ...input },
          READ_AT
        );
      const ids = (page: Awaited<ReturnType<typeof read>>) => page.rows.map((row) => row.id);
      for (const [requested, page, keys] of [
        [1, 1, ['product', 'brand']],
        [2, 2, ['batch', 'supplier-a']],
        [3, 3, ['supplier-b']],
        [401, 3, ['supplier-b']],
      ] as const) {
        const result = await read(main, { page: requested, pageSize: 2 });
        expect(result).toMatchObject({ total: 5, page, pageCount: 3, hasMore: page < 3 });
        expect(ids(result)).toEqual(keys.map(idOf));
      }
      const atRack = await read(main, { locationId: rack.id });
      expect(atRack.total).toBe(1);
      expect(ids(atRack)).toEqual([idOf('brand')]);
      expect(atRack.rows[0]!.balances).toHaveLength(2);
      expect(
        ids(await read(main, { locationId: rack.id, medicineId: main.medicines.Bravo!.id }))
      ).toEqual([idOf('brand')]);
      expect(ids(await read(main, { status: 'expired' }))).toEqual([idOf('expired')]);
      expect(ids(await read(annex))).toEqual([idOf('annex')]);
      expect(await read(foreign)).toMatchObject({ total: 0, rows: [] });
    });
  });
});

describeIfDatabase('P2c lot pickers reach any lot of a large branch', () => {
  const BULK = 130; // three pages of 50
  const DEEP = 117; // lot number on the third page in earliest-expiry order
  let org: string;
  let other: string;
  let site: Site;
  let otherSite: Site;
  let bulkLot: (n: number) => string;
  let otherOrgLot: string;
  let zeroStockBatch: string;

  const pad = (n: number) => String(n).padStart(4, '0');

  async function bulk(db: ScopedDb, target: Site, prefix: string, count: number) {
    const m = target.medicines.Bulk!;
    const batch = (n: number) => `${prefix}-batch-${pad(n)}`;
    await db.$executeRaw`
      INSERT INTO pharmacy_manufacturing_batches ("id", "organizationId", "medicineId", "batchNumber", "expiresAt", "updatedAt")
      SELECT ${prefix + '-batch-'} || lpad(n::text, 4, '0'), ${target.organizationId}, ${m.id},
        ${'BULK-' + suffix + '-'} || lpad(n::text, 4, '0'),
        TIMESTAMP '2099-01-01' + (n || ' days')::interval, now()
      FROM generate_series(1, ${count}) AS n`;
    await db.$executeRaw`
      INSERT INTO pharmacy_inventory_lots ("id", "organizationId", "branchId", "manufacturingBatchId", "packLevelId",
        "unitsPerPack", "supplierName", "supplierInvoiceRef", "unitCostMinor", "printedMrpMinor",
        "receivedAt", "createdAt", "updatedAt")
      SELECT ${prefix + '-lot-'} || lpad(n::text, 4, '0'), ${target.organizationId}, ${target.branchId},
        ${prefix + '-batch-'} || lpad(n::text, 4, '0'), ${m.packLevelId},
        10, 'Bulk supplier', 'INV-' || n, 100, 120, TIMESTAMP '2026-01-01', TIMESTAMP '2026-01-01', now()
      FROM generate_series(1, ${count}) AS n`;
    await db.pharmacyStockMovement.createMany({
      data: Array.from({ length: count }, (_, i) => i + 1)
        // The last lot holds no stock at all: a batch received and since sold or written off.
        .filter((n) => n !== count)
        .map((n) => ({
          organizationId: target.organizationId,
          branchId: target.branchId,
          inventoryLotId: `${prefix}-lot-${pad(n)}`,
          stockLocationId: target.locationId,
          kind: 'RECEIPT' as const,
          disposition: n % 3 === 0 ? ('QUARANTINE' as const) : ('AVAILABLE' as const),
          quantityUnits: 10 + n,
          sealedPackDelta: 1,
          looseUnitDelta: n,
          actorId: 'user_p2c',
          idempotencyKey: `${prefix}-receipt-${n}`,
        })),
    });
    return batch;
  }

  beforeAll(async () => {
    if (!TEST_DATABASE_URL) return;
    org = await tenant('pick');
    other = await tenant('pickother');
    await deps.withTenantDb(
      org,
      async (db) => {
        site = await branch(db, org, 'pk1', ['Bulk']);
        const sibling = await branch(db, org, 'pk2', ['Bulk']);
        const prefix = `pk1-${suffix}`;
        await bulk(db, site, prefix, BULK);
        bulkLot = (n) => `${prefix}-lot-${pad(n)}`;
        zeroStockBatch = `${prefix}-batch-${pad(BULK)}`;
        // The sibling branch of the same organisation holds a lot that matches the same search.
        await bulk(db, sibling, `pk2-${suffix}`, 3);
        otherSite = sibling;
      },
      { timeout: 120_000 }
    );
    await deps.withTenantDb(other, async (db) => {
      const foreign = await branch(db, other, 'pko', ['Bulk']);
      await bulk(db, foreign, `pko-${suffix}`, 3);
      otherOrgLot = `pko-${suffix}-lot-${pad(1)}`;
    });
  }, 240_000);

  const lookup = (
    kind: 'count' | 'writeOff' | 'transfer' | 'recall',
    term: string,
    target = site
  ) =>
    deps.withTenantDb(org, async (db) => {
      const result = await deps.page.readInventoryLotPage(
        db,
        { organizationId: target.organizationId, branchId: target.branchId },
        deps.picker.inventoryPickerQuery(kind, term),
        READ_AT
      );
      return {
        options: deps.picker.inventoryPickerOptions(kind, result.rows),
        total: result.total,
      };
    });
  const deepNumber = `BULK-${suffix}-${pad(DEEP)}`;

  it('shows a lot on the third page only by searching, never on the first', async () => {
    const first = await deps.withTenantDb(org, (db) =>
      deps.page.readInventoryLotPage(
        db,
        { organizationId: site.organizationId, branchId: site.branchId },
        { status: 'all' },
        READ_AT
      )
    );
    expect(first.total).toBe(BULK);
    expect(first.pageCount).toBe(3);
    expect(first.rows.map((row) => row.id)).not.toContain(bulkLot(DEEP));
    const found = await deps.withTenantDb(org, (db) =>
      deps.page.readInventoryLotPage(
        db,
        { organizationId: site.organizationId, branchId: site.branchId },
        { search: deepNumber, status: 'all' },
        READ_AT
      )
    );
    expect(found.rows.map((row) => row.id)).toEqual([bulkLot(DEEP)]);
  });

  it('reaches the deep lot through each picker lookup', async () => {
    // Every third lot (117 included) is held in quarantine; the others are available.
    const count = await lookup('count', deepNumber);
    expect(count.options).toEqual([]); // held, not available: not offered to count
    const available = `BULK-${suffix}-${pad(DEEP + 1)}`; // lot 118 is available
    expect((await lookup('count', available)).options.map((o) => o.value)).toEqual([
      `${bulkLot(DEEP + 1)}:${site.locationId}`,
    ]);
    expect((await lookup('transfer', available)).options.map((o) => o.value)).toEqual([
      `${bulkLot(DEEP + 1)}:${site.locationId}`,
    ]);
    expect((await lookup('writeOff', deepNumber)).options.map((o) => o.value)).toEqual([
      `${bulkLot(DEEP)}:${site.locationId}:QUARANTINE`,
    ]);
    expect((await lookup('writeOff', available)).options.map((o) => o.value)).toEqual([
      `${bulkLot(DEEP + 1)}:${site.locationId}:AVAILABLE`,
    ]);
    expect((await lookup('recall', deepNumber)).options.map((o) => o.value)).toEqual([
      `${`pk1-${suffix}`}-batch-${pad(DEEP)}`,
    ]);
  });

  it('offers at most 20 matches', async () => {
    for (const kind of ['count', 'writeOff', 'transfer', 'recall'] as const) {
      const result = await lookup(kind, 'Bulk');
      expect(result.options.length).toBeLessThanOrEqual(20);
      expect(result.options.length).toBeGreaterThan(0);
    }
  });

  it('offers a batch that holds no stock to a recall, and to no stock picker', async () => {
    const term = `BULK-${suffix}-${pad(BULK)}`;
    expect((await lookup('recall', term)).options.map((o) => o.value)).toEqual([zeroStockBatch]);
    for (const kind of ['count', 'writeOff', 'transfer'] as const)
      expect((await lookup(kind, term)).options).toEqual([]);
  });

  it('never returns a lot of another branch or organisation', async () => {
    for (const kind of ['count', 'writeOff', 'transfer', 'recall'] as const) {
      const everything = (await lookup(kind, 'BULK')).options.map((o) => o.value).join(' ');
      expect(everything).not.toContain(`pk2-${suffix}`);
      expect(everything).not.toContain(otherOrgLot);
    }
    // Asked for the sibling branch's lots under this branch's scope, nothing leaks the other way.
    const sibling = await lookup('recall', 'BULK', otherSite);
    expect(sibling.options.every((o) => o.value.startsWith(`pk2-${suffix}`))).toBe(true);
    expect(sibling.total).toBe(3);
    // Another organisation's branch is invisible to this organisation's session.
    const foreign = await deps.withTenantDb(org, (db) =>
      deps.page.readInventoryLotPage(
        db,
        { organizationId: other, branchId: `branch_p2c_pko_${suffix}` },
        deps.picker.inventoryPickerQuery('recall', ''),
        READ_AT
      )
    );
    expect(foreign.rows).toEqual([]);
  });
});

describeIfDatabase('QA pack 08 recalled stock in the unit totals', () => {
  it('counts units on a recalled batch as held, never as available', async () => {
    const org = await tenant('recalled');
    const totals = await deps.withTenantDb(org, async (db) => {
      const site = await branch(db, org, 'r1', ['Gamma', 'Delta']);
      await lot(db, site, 'Gamma', 200, 40);
      await lot(db, site, 'Delta', 200, 25);
      const recalled = await db.pharmacyManufacturingBatch.findFirstOrThrow({
        where: { organizationId: org, medicineId: site.medicines.Gamma!.id },
      });
      await db.pharmacyManufacturingBatch.update({
        where: { id: recalled.id },
        data: { state: 'RECALLED', stateReason: 'pack 08 test', stateChangedAt: new Date() },
      });
      return deps.page.readInventoryStockTotals(
        db,
        { organizationId: org, branchId: site.branchId },
        READ_AT
      );
    });
    expect(totals).toEqual({
      sellableUnits: 25,
      expiredUnits: 0,
      heldUnits: 40,
      recalledUnits: 40,
    });
  });
});
