/**
 * The near-expiry board counts calendar days on the organisation's clock, the same rule the
 * counter and the stock signals use (near-expiry-alerts.ts), against migrated PostgreSQL.
 *
 * - a batch expiring today (0 days) is in every window; one that expired on an earlier date is in none;
 * - the window edge falls on the calendar day, not after 24 elapsed hours;
 * - the same instants land in different buckets in different organisation zones;
 * - every batch lands exactly where the shared helper says it should.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');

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
  const id = `org_nec_${label}_${suffix}`;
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
  const branchId = `branch_nec_${label}_${suffix}`;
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
      productName: `NEC ${tag(label)}`,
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
  o: { expiresAt: Date; units: number; unitCostMinor: number; label: string; branchId?: string }
) {
  const batch = await db.pharmacyManufacturingBatch.create({
    data: {
      organizationId: f.organizationId,
      medicineId: f.medicineId,
      batchNumber: `B-${tag(o.label)}`,
      expiresAt: o.expiresAt,
      expiryPrecision: 'DAY',
    },
  });
  await deps.ledger.receiveLot(
    db,
    { organizationId: f.organizationId, branchId: o.branchId ?? f.branchId, actorId: 'user_nec' },
    {
      manufacturingBatchId: batch.id,
      packLevelId: f.packLevelId,
      stockLocationId: f.locationId,
      unitsPerPack: 10,
      supplierName: 'Distributor Ltd',
      supplierInvoiceRef: `INV-${tag(o.label)}`,
      unitCostMinor: o.unitCostMinor,
      printedMrpMinor: o.unitCostMinor + 1,
      receivedExpiresAt: o.expiresAt,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: o.units,
      idempotencyKey: `receipt-${tag(o.label)}`,
      receivedAt: new Date('2026-02-01T00:00:00.000Z'),
    }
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

const at = (iso: string) => new Date(iso);

/** Which of the four windows hold a batch, read off the board's cumulative buckets. */
function windowsHolding(board: Array<{ bucketDays: number; units: number }>, units: number) {
  return board.filter((row) => row.units >= units).map((row) => row.bucketDays);
}

describeIfDatabase('near-expiry board counts calendar days', () => {
  it('puts a batch expiring today in every window, at any time of day', async () => {
    const org = await tenant('today');
    // Late evening: the expiry instant (00:00 UTC) is almost a whole day behind.
    const NOW = at('2026-09-02T22:00:00.000Z');
    const board = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'today');
      await stock(db, f, {
        expiresAt: at('2026-09-02T00:00:00.000Z'),
        units: 3,
        unitCostMinor: 100,
        label: 'today',
      });
      return deps.operations.nearExpiryBoard(db, f, NOW, 'UTC');
    });
    expect(board.map((row) => row.units)).toEqual([3, 3, 3, 3]);
  });

  it('leaves out a batch that expired on an earlier date', async () => {
    const org = await tenant('past');
    const board = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'past');
      await stock(db, f, {
        expiresAt: at('2026-09-01T23:59:00.000Z'),
        units: 4,
        unitCostMinor: 100,
        label: 'past',
      });
      return deps.operations.nearExpiryBoard(db, f, at('2026-09-02T00:01:00.000Z'), 'UTC');
    });
    expect(board.map((row) => row.units)).toEqual([0, 0, 0, 0]);
  });

  it('puts the window edge on the calendar day, not on 24 elapsed hours', async () => {
    const org = await tenant('edge');
    const NOW = at('2026-09-02T22:00:00.000Z');
    const board = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'edge');
      // 30 calendar days away, although only 29 days 2 hours of clock time remain.
      await stock(db, f, {
        expiresAt: at('2026-10-02T00:00:00.000Z'),
        units: 5,
        unitCostMinor: 100,
        label: 'day30',
      });
      // 31 calendar days away.
      await stock(db, f, {
        expiresAt: at('2026-10-03T00:00:00.000Z'),
        units: 7,
        unitCostMinor: 100,
        label: 'day31',
      });
      return deps.operations.nearExpiryBoard(db, f, NOW, 'UTC');
    });
    expect(board.map((row) => row.units)).toEqual([5, 12, 12, 12]);
  });

  it("counts on the organisation's zone: the same batch is expired in Karachi and near expiry in UTC", async () => {
    const org = await tenant('zone');
    // 01:00 on 3 Sep in Karachi, still 2 Sep in UTC. The batch's date reads 2 Sep in both.
    const NOW = at('2026-09-02T20:00:00.000Z');
    const { utc, karachi } = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'zone');
      await stock(db, f, {
        expiresAt: at('2026-09-02T00:00:00.000Z'),
        units: 6,
        unitCostMinor: 100,
        label: 'zone',
      });
      return {
        utc: await deps.operations.nearExpiryBoard(db, f, NOW, 'UTC'),
        karachi: await deps.operations.nearExpiryBoard(db, f, NOW, 'Asia/Karachi'),
      };
    });
    expect(utc.map((row) => row.units)).toEqual([6, 6, 6, 6]);
    expect(karachi.map((row) => row.units)).toEqual([0, 0, 0, 0]);
  });

  it('agrees with the shared helper for every batch, in two zones', async () => {
    const { isNearExpiry } = await import('./near-expiry-alerts');
    const org = await tenant('agree');
    const NOW = at('2026-09-02T20:00:00.000Z');
    const expiries = [
      '2026-09-01T23:59:00.000Z',
      '2026-09-02T00:00:00.000Z',
      '2026-09-02T23:59:00.000Z',
      '2026-10-02T00:00:00.000Z',
      '2026-10-02T23:00:00.000Z',
      '2026-11-01T00:00:00.000Z',
      '2026-12-01T00:00:00.000Z',
      '2027-03-01T00:00:00.000Z',
      '2027-03-02T00:00:00.000Z',
    ];
    for (const zone of ['UTC', 'Asia/Karachi']) {
      for (const [index, iso] of expiries.entries()) {
        const board = await deps.withTenantDb(org, async (db) => {
          const f = await fixture(db, org, `agree${zone === 'UTC' ? 'u' : 'k'}${index}`);
          await stock(db, f, {
            expiresAt: at(iso),
            units: 1,
            unitCostMinor: 100,
            label: `agree${index}`,
          });
          return deps.operations.nearExpiryBoard(db, f, NOW, zone);
        });
        const expected = [30, 60, 90, 180].filter((days) => isNearExpiry(at(iso), NOW, zone, days));
        expect(windowsHolding(board, 1), `${iso} in ${zone}`).toEqual(expected);
      }
    }
  });
});
