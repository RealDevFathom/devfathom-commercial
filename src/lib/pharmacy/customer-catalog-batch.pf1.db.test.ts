// @vitest-environment node
/**
 * PF1: the storefront page's availability is computed in a bounded number of queries, and
 * is identical to the per-product rule checkout uses. An order refuses what the catalogue
 * hides. BOX1 > STRIP10 > UNIT10; a strip lot frozen at 100 units is mis-sized.
 *
 * Runs as the restricted runtime role with the real `withTenantDb` transactions; skipped
 * without TEST_DATABASE_URL.
 */
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  listStorefrontCatalog,
  placeCustomerOrder,
  reservableOrderPacks,
  reservableOrderPacksBatch,
} from '@/lib/pharmacy/customer-ordering';
import { receiveLot } from '@/lib/pharmacy/stock-ledger';
import { seedDepartments } from '@/lib/test-support/departments';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
const test = it.skipIf(!TEST_DATABASE_URL);
const org = 'pf1_' + randomUUID().slice(0, 8);
const customerUser = org + '_customer';
const scope = { organizationId: org, branchId: org + '_branch', actorId: customerUser };
const otherBranch = { ...scope, branchId: org + '_branch2' };
const tag = 'pf1' + randomUUID().slice(0, 6);
const tenant = <T>(fn: (db: ScopedDb) => Promise<T>, sc: { branchId: string } = scope) =>
  withTenantDb(
    org,
    async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${sc.branchId}, true)`;
      return fn(db);
    },
    { timeout: 120000, userId: customerUser }
  );
const locations = new Map<string, string>();
const ruleSetIds: string[] = [];

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: org,
        slug: org,
        legalName: org,
        displayName: org,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        timezone: 'Asia/Karachi',
      },
    })
  );
  await withTenantDb(org, async (db) => {
    await seedDepartments(db as never, [org], ['PHARMACY']);
    await db.user.create({
      data: {
        id: customerUser,
        organizationId: org,
        name: customerUser,
        email: `${customerUser}@example.invalid`,
        department: 'PHARMACY',
        title: 'Tester',
        status: 'ACTIVE',
      },
    });
  });
  for (const branchId of [scope.branchId, otherBranch.branchId]) {
    const id = await tenant(
      async (db) => {
        await db.pharmacyBranch.create({
          data: {
            id: branchId,
            organizationId: org,
            code: branchId,
            name: 'QA',
            addressLine: 'QA',
            city: 'QA',
            provinceCode: 'PB',
          },
        });
        return (
          await db.pharmacyStockLocation.create({
            data: {
              organizationId: org,
              branchId,
              code: randomUUID(),
              name: 'Stock',
              kind: 'STORE',
            },
          })
        ).id;
      },
      { branchId }
    );
    locations.set(branchId, id);
  }
  ruleSetIds.push(await seedPharmacyRegulatoryProfile(withPlatformDb, tenant, scope.branchId));
  await tenant(async (db) => {
    const patient = await db.pharmacyPatient.create({
      data: { organizationId: org, displayName: 'PF1 customer' },
    });
    await db.pharmacyCustomer.create({
      data: {
        organizationId: org,
        patientId: patient.id,
        displayName: 'PF1 customer',
        userId: customerUser,
      },
    });
  });
}, 180_000);
afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  await retirePharmacyRegulatoryRules(withPlatformDb, ruleSetIds);
});

type LotSpec = {
  level?: 'BOX' | 'STRIP';
  unitsPerPack: number;
  quantityUnits: number;
  expiresAt?: string;
  state?: 'RECALLED' | 'QUARANTINED';
  branch?: typeof scope;
};

/** BOX1 > STRIP10 > UNIT10 with the lots received in the order given. */
async function medicineWith(db: ScopedDb, name: string, lots: LotSpec[]) {
  const medicine = await db.medicine.create({
    data: {
      organizationId: org,
      productName: name,
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      otc: true,
      presentations: { create: { organizationId: org, presentation: 'Tablet' } },
    },
    include: { presentations: true },
  });
  const presentation = medicine.presentations[0]!;
  const make = (level: string, unitsPerParent: number, parentPackLevelId: string | null) =>
    db.packLevel.create({
      data: {
        organizationId: org,
        presentationId: presentation.id,
        versionGroupId: randomUUID(),
        version: 1,
        level,
        unitsPerParent,
        parentPackLevelId,
        effectiveFrom: new Date('2020-01-01'),
      },
    });
  const box = await make('BOX', 1, null);
  const strip = await make('STRIP', 10, box.id);
  await make('UNIT', 10, strip.id);
  const received = [];
  for (const spec of lots) {
    const lotScope = spec.branch ?? scope;
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${lotScope.branchId}, true)`;
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: medicine.id,
        batchNumber: randomUUID(),
        expiresAt: new Date(spec.expiresAt ?? '2031-01-01'),
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await receiveLot(db, lotScope, {
      manufacturingBatchId: batch.id,
      packLevelId: spec.level === 'BOX' ? box.id : strip.id,
      stockLocationId: locations.get(lotScope.branchId)!,
      unitsPerPack: spec.unitsPerPack,
      supplierName: 'QA',
      supplierInvoiceRef: randomUUID(),
      unitCostMinor: 1,
      printedMrpMinor: 10_000,
      receivedExpiresAt: batch.expiresAt as Date,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: spec.quantityUnits,
      idempotencyKey: randomUUID(),
      receivedAt: new Date('2020-01-01'),
    });
    if (spec.state)
      await db.pharmacyManufacturingBatch.update({
        where: { id: batch.id },
        data: { state: spec.state, stateReason: 'Synthetic', stateChangedAt: new Date() },
      });
    received.push(lot);
  }
  await db.$queryRaw`SELECT set_config('app.current_branch_id', ${scope.branchId}, true)`;
  return { medicine, presentation, strip, box, lots: received };
}

/** Counts every query a unit of work sends through the scoped client. */
function counting(db: ScopedDb) {
  const counter = { queries: 0 };
  const wrap = (target: object, countOwn: boolean): object =>
    new Proxy(target, {
      get(object, key, receiver) {
        const value = Reflect.get(object, key, receiver);
        if (typeof value === 'function')
          return (...args: unknown[]) => {
            if (countOwn || String(key).startsWith('$')) counter.queries += 1;
            return value.apply(object, args);
          };
        if (value && typeof value === 'object' && typeof key === 'string' && !key.startsWith('$'))
          return wrap(value, true);
        return value;
      },
    });
  return { db: wrap(db, false) as ScopedDb, counter };
}

test('PF1-B1: batch availability equals the per-product rule across mixed lots', async () => {
  const names = {
    plain: `${tag} eq plain`,
    misSized: `${tag} eq missized`,
    partBox: `${tag} eq partbox`,
    mixed: `${tag} eq mixed`,
    blocked: `${tag} eq blocked`,
    recalledFirst: `${tag} eq recalled-first`,
    expired: `${tag} eq expired`,
    reserved: `${tag} eq reserved`,
    elsewhere: `${tag} eq elsewhere`,
    nostock: `${tag} eq nostock`,
  };
  const made = await tenant(async (db) => {
    const m = {
      plain: await medicineWith(db, names.plain, [{ unitsPerPack: 10, quantityUnits: 50 }]),
      misSized: await medicineWith(db, names.misSized, [{ unitsPerPack: 100, quantityUnits: 100 }]),
      // A lone lot frozen at 100 is its own line's size: whole packs of 100 may be ordered.
      partBox: await medicineWith(db, names.partBox, [
        { level: 'BOX', unitsPerPack: 30, quantityUnits: 25, expiresAt: '2030-01-01' },
        { level: 'BOX', unitsPerPack: 10, quantityUnits: 100, expiresAt: '2031-01-01' },
      ]),
      // The first lot (size 30) sets the line size; the size-10 box lot cannot give a pack of 30.
      mixed: await medicineWith(db, names.mixed, [
        { level: 'BOX', unitsPerPack: 30, quantityUnits: 25, expiresAt: '2030-01-01' },
        { level: 'BOX', unitsPerPack: 10, quantityUnits: 100, expiresAt: '2031-01-01' },
        { level: 'BOX', unitsPerPack: 30, quantityUnits: 150, expiresAt: '2032-01-01' },
      ]),
      blocked: await medicineWith(db, names.blocked, [
        { unitsPerPack: 10, quantityUnits: 40, state: 'QUARANTINED' },
        { unitsPerPack: 10, quantityUnits: 30, expiresAt: '2032-01-01' },
      ]),
      recalledFirst: await medicineWith(db, names.recalledFirst, [
        { unitsPerPack: 10, quantityUnits: 40, state: 'RECALLED', expiresAt: '2030-01-01' },
      ]),
      expired: await medicineWith(db, names.expired, [
        { unitsPerPack: 10, quantityUnits: 20, expiresAt: '2030-01-01' },
        { unitsPerPack: 10, quantityUnits: 20, expiresAt: '2031-01-01' },
      ]),
      reserved: await medicineWith(db, names.reserved, [{ unitsPerPack: 10, quantityUnits: 60 }]),
      elsewhere: await medicineWith(db, names.elsewhere, [
        { unitsPerPack: 10, quantityUnits: 50, branch: otherBranch },
        { unitsPerPack: 10, quantityUnits: 20 },
      ]),
      nostock: await medicineWith(db, names.nostock, []),
    };
    // A real reservation (restock reservation rows) lowers what the next order could take.
    await placeCustomerOrder(db, scope, {
      staff: false,
      fulfillment: 'COLLECT',
      intendedPaymentMethod: 'CASH',
      lines: [
        {
          medicineId: m.reserved.medicine.id,
          presentationId: m.reserved.presentation.id,
          packLevelId: m.reserved.strip.id,
          saleUnit: 'PACK',
          quantity: 2,
        },
      ],
    });
    return m;
  });

  const pairs = Object.values(made).map((entry) => ({
    medicineId: entry.medicine.id,
    packLevelId: entry.strip.id,
  }));
  const boxPairs = Object.values(made).map((entry) => ({
    medicineId: entry.medicine.id,
    packLevelId: entry.box.id,
  }));
  for (const branch of [scope, otherBranch]) {
    const all = [...pairs, ...boxPairs];
    const batch = await tenant((db) => reservableOrderPacksBatch(db, branch, all), branch);
    for (const pair of all) {
      const single = await tenant(
        (db) => reservableOrderPacks(db, branch, pair.medicineId, pair.packLevelId),
        branch
      );
      expect(batch.get(`${pair.medicineId}:${pair.packLevelId}`)).toEqual(single);
    }
  }
  // Guard against a vacuous comparison: the fixture really exercises the rules.
  const here = await tenant((db) => reservableOrderPacksBatch(db, scope, [...pairs, ...boxPairs]));
  const at = (entry: (typeof made)[keyof typeof made], level: 'strip' | 'box') =>
    here.get(`${entry.medicine.id}:${entry[level].id}`)!;
  expect(at(made.plain, 'strip')).toEqual({ units: 50, packs: 5 });
  expect(at(made.misSized, 'strip')).toEqual({ units: 100, packs: 1 });
  // A part box of 25 at size 30, and a box lot frozen at 10 that cannot give a pack of 30.
  expect(at(made.partBox, 'box').packs).toBe(0);
  expect(at(made.mixed, 'box')).toEqual({ units: 150, packs: 5 });
  expect(at(made.blocked, 'strip')).toEqual({ units: 30, packs: 3 });
  expect(at(made.recalledFirst, 'strip').packs).toBe(0);
  expect(at(made.reserved, 'strip')).toEqual({ units: 40, packs: 4 });
  expect(at(made.elsewhere, 'strip')).toEqual({ units: 20, packs: 2 });
  expect(at(made.nostock, 'strip')).toEqual({ units: 0, packs: 0 });

  // The page itself: what it lists is what the per-product rule says.
  const listed = await tenant((db) => listStorefrontCatalog(db, scope, `${tag} eq`));
  expect(listed.length).toBeGreaterThanOrEqual(5);
  for (const row of listed) {
    const single = await tenant((db) =>
      reservableOrderPacks(db, scope, row.medicineId, row.packLevelId)
    );
    expect({ units: row.availableUnits, packs: row.availablePacks }).toEqual(single);
  }
}, 180_000);

test('PF1-B2: a 100-product page costs a bounded number of queries', async () => {
  const prefix = `${tag} bulk`;
  await tenant(async (db) => {
    for (let index = 0; index < 100; index += 1)
      await medicineWith(db, `${prefix} ${String(index).padStart(3, '0')}`, [
        { unitsPerPack: 10, quantityUnits: 50 },
      ]);
  });
  const measure = (search: string) =>
    tenant(async (db) => {
      const { db: counted, counter } = counting(db);
      const rows = await listStorefrontCatalog(counted, scope, search);
      return { rows, queries: counter.queries };
    });
  const small = await measure(`${prefix} 000`);
  const page = await measure(prefix);
  expect(small.rows).toHaveLength(1);
  expect(page.rows).toHaveLength(100);
  expect(page.queries).toBeLessThanOrEqual(10);
  // The cost does not grow with the page.
  expect(page.queries).toBe(small.queries);
  // Before: one `reservableOrderPacks` per row, each its own queries.
  const before = await tenant(async (db) => {
    const { db: counted, counter } = counting(db);
    for (const row of page.rows)
      await reservableOrderPacks(counted, scope, row.medicineId, row.packLevelId);
    return counter.queries;
  });
  process.stderr.write(
    `PF1 query counts: page of 100 now ${page.queries}; per-product loop alone ${before}`
  );
  expect(before).toBeGreaterThan(page.queries * 10);
}, 300_000);

test('PF1-C: an order refuses what the catalogue hides, and writes nothing', async () => {
  const hidden = await tenant(async (db) => ({
    misSized: await medicineWith(db, `${tag} hide missized`, [
      { level: 'BOX', unitsPerPack: 30, quantityUnits: 25, expiresAt: '2030-01-01' },
      { level: 'BOX', unitsPerPack: 10, quantityUnits: 100, expiresAt: '2031-01-01' },
    ]),
    blocked: await medicineWith(db, `${tag} hide blocked`, [
      { unitsPerPack: 10, quantityUnits: 50, state: 'QUARANTINED' },
    ]),
  }));
  const catalogue = await tenant((db) => listStorefrontCatalog(db, scope, `${tag} hide`));
  for (const entry of Object.values(hidden)) {
    const visible = catalogue.find((row) => row.medicineId === entry.medicine.id);
    expect(!visible || visible.availablePacks === 0).toBe(true);
    const outcome = await tenant(async (db) => {
      const reservationsBefore = await db.pharmacyRestockReservation.count({
        where: { organizationId: org, inventoryLotId: { in: entry.lots.map((lot) => lot.id) } },
      });
      const movementsBefore = await db.pharmacyStockMovement.count({
        where: { organizationId: org, inventoryLotId: { in: entry.lots.map((lot) => lot.id) } },
      });
      let error: unknown;
      try {
        await placeCustomerOrder(db, scope, {
          staff: false,
          fulfillment: 'COLLECT',
          intendedPaymentMethod: 'CASH',
          lines: [
            {
              medicineId: entry.medicine.id,
              presentationId: entry.presentation.id,
              packLevelId: entry.lots[0]!.packLevelId!,
              saleUnit: 'PACK',
              quantity: 1,
            },
          ],
        });
      } catch (caught) {
        error = caught;
      }
      return {
        error,
        reservations:
          (await db.pharmacyRestockReservation.count({
            where: { organizationId: org, inventoryLotId: { in: entry.lots.map((lot) => lot.id) } },
          })) - reservationsBefore,
        movements:
          (await db.pharmacyStockMovement.count({
            where: { organizationId: org, inventoryLotId: { in: entry.lots.map((lot) => lot.id) } },
          })) - movementsBefore,
      };
    });
    expect(outcome.error).toMatchObject({ reason: 'INSUFFICIENT_STOCK' });
    expect(outcome.reservations).toBe(0);
    expect(outcome.movements).toBe(0);
  }
}, 180_000);
