/**
 * The near-expiry board counts calendar days on the organisation's clock, the same rule the
 * counter and the stock signals use (near-expiry-alerts.ts), against migrated PostgreSQL.
 *
 * Expiries are the values production stores (`expiryInstant`: the exclusive boundary, the next
 * Karachi midnight after the printed date) and each case is checked against the sale-block rule.
 *
 * - a lot printed to expire today (0 days) is in every window while it can still be sold; one that
 *   is expired and sale-blocked (printed yesterday, or the boundary has passed) is in none;
 * - the window edge falls on the calendar day, not after 24 elapsed hours;
 * - the same instants land in different buckets in different organisation zones;
 * - every batch lands exactly where the shared helper says it should, in three zones.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { expiryInstant } from './stock-ledger';
import { hasKnownExpiryPassed } from './unrecorded-batch';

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
/** What production stores for a pack printed to expire on `printed`. */
const stored = (printed: string) => expiryInstant(at(`${printed}T00:00:00.000Z`), 'DAY');

async function boardFor(
  label: string,
  expiresAt: Date,
  now: Date,
  zone: string,
  units = 3
): Promise<number[]> {
  const org = await tenant(label);
  const board = await deps.withTenantDb(org, async (db) => {
    const f = await fixture(db, org, label);
    await stock(db, f, { expiresAt, units, unitCostMinor: 100, label });
    return deps.operations.nearExpiryBoard(db, f, now, zone);
  });
  return board.map((row) => row.units);
}

describeIfDatabase('near-expiry board counts calendar days', () => {
  it('puts a lot printed to expire today in every window while it can still be sold', async () => {
    const expiry = stored('2026-09-02'); // 2026-09-02T19:00Z
    for (const [index, iso] of [
      '2026-09-01T19:00:00.000Z', // 00:00 on 2 Sep in Karachi
      '2026-09-02T07:00:00.000Z',
      '2026-09-02T18:59:59.000Z',
    ].entries()) {
      expect(hasKnownExpiryPassed(expiry, at(iso))).toBe(false);
      expect(await boardFor(`today${index}`, expiry, at(iso), 'Asia/Karachi'), iso).toEqual([
        3, 3, 3, 3,
      ]);
    }
  });

  it('leaves out a lot that is expired and sale-blocked, all day', async () => {
    const printedYesterday = stored('2026-09-01');
    for (const [index, iso] of [
      '2026-09-01T19:00:00.000Z',
      '2026-09-02T07:00:00.000Z',
      '2026-09-02T18:59:00.000Z',
    ].entries()) {
      expect(hasKnownExpiryPassed(printedYesterday, at(iso))).toBe(true);
      expect(
        await boardFor(`past${index}`, printedYesterday, at(iso), 'Asia/Karachi', 4),
        iso
      ).toEqual([0, 0, 0, 0]);
    }
    // The boundary itself: printed today, and the moment it can no longer be sold.
    const boundary = at('2026-09-02T19:00:00.000Z');
    expect(hasKnownExpiryPassed(stored('2026-09-02'), boundary)).toBe(true);
    expect(await boardFor('boundary', stored('2026-09-02'), boundary, 'Asia/Karachi', 4)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('puts the window edge on the calendar day, not on 24 elapsed hours', async () => {
    const org = await tenant('edge');
    const NOW = at('2026-09-02T17:00:00.000Z'); // 22:00 on 2 Sep in Karachi
    const board = await deps.withTenantDb(org, async (db) => {
      const f = await fixture(db, org, 'edge');
      // Printed 2 Oct: its last sellable day is 30 calendar days away, although only 29 days
      // 2 hours of clock time remain before the boundary.
      await stock(db, f, {
        expiresAt: stored('2026-10-02'),
        units: 5,
        unitCostMinor: 100,
        label: 'day30',
      });
      // Printed 3 Oct: 31 calendar days away.
      await stock(db, f, {
        expiresAt: stored('2026-10-03'),
        units: 7,
        unitCostMinor: 100,
        label: 'day31',
      });
      return deps.operations.nearExpiryBoard(db, f, NOW, 'Asia/Karachi');
    });
    expect(board.map((row) => row.units)).toEqual([5, 12, 12, 12]);
  });

  it("counts on the organisation's zone: the same lot is sellable in Los Angeles and blocked in Karachi", async () => {
    // 2026-09-02T20:00Z is 01:00 on 3 Sep in Karachi and 13:00 on 2 Sep in Los Angeles.
    const NOW = at('2026-09-02T20:00:00.000Z');
    const expiry = stored('2026-09-03'); // boundary 2026-09-03T19:00Z, still ahead of NOW
    expect(hasKnownExpiryPassed(expiry, NOW)).toBe(false);
    // Karachi: last sellable day is 3 Sep, today. Los Angeles: it is a day ahead of 2 Sep.
    expect(await boardFor('zk', expiry, NOW, 'Asia/Karachi', 6)).toEqual([6, 6, 6, 6]);
    expect(await boardFor('zl', expiry, NOW, 'America/Los_Angeles', 6)).toEqual([6, 6, 6, 6]);
    // A lot printed to expire on 2 Sep is already blocked at NOW, whatever zone the board uses.
    const blocked = stored('2026-09-02');
    expect(hasKnownExpiryPassed(blocked, NOW)).toBe(true);
    for (const [index, zone] of ['Asia/Karachi', 'America/Los_Angeles', 'Asia/Kolkata'].entries()) {
      expect(await boardFor(`zb${index}`, blocked, NOW, zone, 6), zone).toEqual([0, 0, 0, 0]);
    }
  });

  it('agrees with the shared helper and the sale-block rule for every lot, in three zones', async () => {
    const { isNearExpiry } = await import('./near-expiry-alerts');
    const printedDates = [
      '2026-08-31',
      '2026-09-01',
      '2026-09-02',
      '2026-09-03',
      '2026-10-02',
      '2026-11-01',
      '2026-12-01',
      '2026-12-02',
      '2027-03-01',
      '2027-03-02',
    ];
    const times = [
      '2026-09-02T00:30:00.000Z',
      '2026-09-02T12:00:00.000Z',
      '2026-09-02T18:59:00.000Z',
      '2026-09-02T19:30:00.000Z',
      '2026-09-02T23:50:00.000Z',
    ];
    let label = 0;
    for (const [zoneIndex, zone] of [
      'Asia/Karachi',
      'America/Los_Angeles',
      'Asia/Kolkata',
    ].entries()) {
      const org = await tenant(`agree${zoneIndex}`);
      for (const iso of times) {
        const now = at(iso);
        const board = await deps.withTenantDb(org, async (db) => {
          const f = await fixture(db, org, `agree${(label += 1)}`);
          for (const [index, printed] of printedDates.entries()) {
            await stock(db, f, {
              expiresAt: stored(printed),
              units: 1 << index,
              unitCostMinor: 100,
              label: `agree${label}-${index}`,
            });
          }
          return deps.operations.nearExpiryBoard(db, f, now, zone);
        });
        for (const [index, printed] of printedDates.entries()) {
          const expiry = stored(printed);
          const expected = [30, 60, 90, 180].filter((days) =>
            isNearExpiry(expiry, now, zone, days)
          );
          // Read this lot's own units off each cumulative bucket (units are distinct powers of 2).
          const actual = board
            .filter((row) => (row.units & (1 << index)) !== 0)
            .map((row) => row.bucketDays);
          expect(actual, `${printed} at ${iso} in ${zone}`).toEqual(expected);
          if (hasKnownExpiryPassed(expiry, now)) expect(actual).toEqual([]);
        }
      }
    }
  });
});
