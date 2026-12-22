// @vitest-environment node
/**
 * PF1: the storefront page's availability is computed in a bounded number of queries, and
 * is identical to the per-product rule checkout uses. An order refuses what the catalogue
 * hides. BOX1 > STRIP10 > UNIT10; a strip lot frozen at 100 units is mis-sized.
 *
 * Runs as the restricted runtime role with the real `withTenantDb` transactions; skipped
 * without TEST_DATABASE_URL.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { withPlatformDb, withTenantDb, type ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  listStorefrontCatalog,
  PharmacyCustomerOrderError,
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
// Another organisation holding stock of the same product name: it must never be counted.
const rival = 'pf1r_' + randomUUID().slice(0, 8);
const rivalUser = rival + '_user';
const rivalScope = { organizationId: rival, branchId: rival + '_branch', actorId: rivalUser };
const rivalTenant = <T>(fn: (db: ScopedDb) => Promise<T>) =>
  withTenantDb(
    rival,
    async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${rivalScope.branchId}, true)`;
      return fn(db);
    },
    { timeout: 120000, userId: rivalUser }
  );
const who = {
  org,
  scope,
  locations,
  devices: new Map<string, string>(),
};
const rivalWho = {
  org: rival,
  scope: rivalScope,
  locations: new Map<string, string>(),
  devices: new Map<string, string>(),
};
type Who = typeof who;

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
  await withPlatformDb((db) =>
    db.organization.create({
      data: {
        id: rival,
        slug: rival,
        legalName: rival,
        displayName: rival,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        timezone: 'Asia/Karachi',
      },
    })
  );
  await withTenantDb(rival, async (db) => {
    await seedDepartments(db as never, [rival], ['PHARMACY']);
    await db.user.create({
      data: {
        id: rivalUser,
        organizationId: rival,
        name: rivalUser,
        email: `${rivalUser}@example.invalid`,
        department: 'PHARMACY',
        title: 'Tester',
        status: 'ACTIVE',
      },
    });
  });
  rivalWho.locations.set(
    rivalScope.branchId,
    await rivalTenant(async (db) => {
      await db.pharmacyBranch.create({
        data: {
          id: rivalScope.branchId,
          organizationId: rival,
          code: rivalScope.branchId,
          name: 'QA',
          addressLine: 'QA',
          city: 'QA',
          provinceCode: 'PB',
        },
      });
      return (
        await db.pharmacyStockLocation.create({
          data: {
            organizationId: rival,
            branchId: rivalScope.branchId,
            code: randomUUID(),
            name: 'Stock',
            kind: 'STORE',
          },
        })
      ).id;
    })
  );
  ruleSetIds.push(
    await seedPharmacyRegulatoryProfile(withPlatformDb, rivalTenant, rivalScope.branchId)
  );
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
  printedMrpMinor?: number;
  receivedAt?: string;
  /** Reject this entire receipt into QUARANTINE while leaving the batch ACTIVE. */
  quarantineReceipt?: boolean;
  /** `null`: an undated, untracked lot (no batch number, no expiry). */
  expiresAt?: string | null;
  state?: 'RECALLED' | 'QUARANTINED';
  branch?: typeof scope;
  /** Units a supplier claim holds on this lot (INV-09). */
  claimUnits?: number;
  /** Units set aside for an offline counter (OFF-03). */
  quotaUnits?: number;
};

/** BOX1 > STRIP10 > UNIT10 with the lots received in the order given. */
async function medicineWith(db: ScopedDb, name: string, lots: LotSpec[], ctx: Who = who) {
  const { org, scope, locations } = ctx;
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
    const undated = spec.expiresAt === null;
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: org,
        medicineId: medicine.id,
        batchNumber: undated ? null : randomUUID(),
        expiresAt: undated ? null : new Date(spec.expiresAt ?? '2031-01-01'),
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
      printedMrpMinor: spec.printedMrpMinor ?? 10_000,
      receivedExpiresAt: undated ? null : (batch.expiresAt as Date),
      receivedExpiryPrecision: undated ? null : 'DAY',
      untracked: undated,
      quantityUnits: spec.quarantineReceipt ? 0 : spec.quantityUnits,
      quarantine: spec.quarantineReceipt
        ? {
            units: spec.quantityUnits,
            stockLocationId: locations.get(lotScope.branchId)!,
            idempotencyKey: randomUUID(),
            reason: 'Synthetic delivery refused at receipt',
          }
        : undefined,
      idempotencyKey: randomUUID(),
      receivedAt: new Date(spec.receivedAt ?? '2020-01-01'),
    });
    if (spec.state)
      await db.pharmacyManufacturingBatch.update({
        where: { id: batch.id },
        data: { state: spec.state, stateReason: 'Synthetic', stateChangedAt: new Date() },
      });
    if (spec.claimUnits)
      await db.pharmacySupplierClaim.create({
        data: {
          organizationId: org,
          branchId: lotScope.branchId,
          inventoryLotId: lot.id,
          reservedUnits: spec.claimUnits,
          returnBy: new Date('2032-01-01'),
          createdById: lotScope.actorId,
        },
      });
    if (spec.quotaUnits) {
      let deviceId = ctx.devices.get(lotScope.branchId);
      if (!deviceId) {
        deviceId = (
          await db.pharmacyRegisteredDevice.create({
            data: {
              organizationId: org,
              branchId: lotScope.branchId,
              name: 'Synthetic till',
              deviceSecretHash: randomBytes(32).toString('hex'),
              enrolledByActorId: lotScope.actorId,
            },
          })
        ).id;
        ctx.devices.set(lotScope.branchId, deviceId);
      }
      await db.pharmacyDeviceLotQuota.create({
        data: {
          organizationId: org,
          branchId: lotScope.branchId,
          deviceId,
          inventoryLotId: lot.id,
          stockLocationId: locations.get(lotScope.branchId)!,
          quotaUnits: spec.quotaUnits,
          grantedByActorId: lotScope.actorId,
          grantedAt: new Date('2020-01-02'),
        },
      });
    }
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
    undated: `${tag} eq undated`,
    held: `${tag} eq held`,
    claimed: `${tag} eq claimed`,
    reserved: `${tag} eq reserved`,
    elsewhere: `${tag} eq elsewhere`,
    nostock: `${tag} eq nostock`,
  };
  // Another organisation holds a lot of the very same product name; it is never counted.
  const rivalMade = await rivalTenant((db) =>
    medicineWith(db, names.plain, [{ unitsPerPack: 10, quantityUnits: 500 }], rivalWho)
  );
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
      // A lot past its date (the first, which would set the line size) and a live one.
      expired: await medicineWith(db, names.expired, [
        { unitsPerPack: 10, quantityUnits: 20, expiresAt: '2020-06-01' },
        { unitsPerPack: 10, quantityUnits: 20, expiresAt: '2031-01-01' },
      ]),
      // An undated, untracked lot is never treated as expired.
      undated: await medicineWith(db, names.undated, [
        { unitsPerPack: 10, quantityUnits: 30, expiresAt: null },
        { unitsPerPack: 10, quantityUnits: 20, expiresAt: '2031-01-01' },
      ]),
      // An offline-counter quota is held back only while offline cash selling is in force.
      held: await medicineWith(db, names.held, [
        { unitsPerPack: 10, quantityUnits: 50, quotaUnits: 30 },
      ]),
      claimed: await medicineWith(db, names.claimed, [
        { unitsPerPack: 10, quantityUnits: 50, claimUnits: 20 },
        { unitsPerPack: 10, quantityUnits: 10, expiresAt: '2032-01-01' },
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
  const rivalPairs = [
    { medicineId: rivalMade.medicine.id, packLevelId: rivalMade.strip.id },
    { medicineId: rivalMade.medicine.id, packLevelId: rivalMade.box.id },
  ];
  for (const branch of [scope, otherBranch]) {
    const all = [...pairs, ...boxPairs, ...rivalPairs];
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
  const here = await tenant((db) =>
    reservableOrderPacksBatch(db, scope, [...pairs, ...boxPairs, ...rivalPairs])
  );
  // The other organisation's 500 units are invisible, by id and by name.
  for (const pair of rivalPairs)
    expect(here.get(`${pair.medicineId}:${pair.packLevelId}`)).toEqual({ units: 0, packs: 0 });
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
  // The past-dated lot never counts, whichever lot is first; the live one does.
  expect(at(made.expired, 'strip')).toEqual({ units: 20, packs: 2 });
  // An undated lot is sellable (an unknown expiry is not an expired one).
  expect(at(made.undated, 'strip')).toEqual({ units: 50, packs: 5 });
  // Offline set-asides are ignored while offline cash selling is not in force.
  expect(at(made.held, 'strip')).toEqual({ units: 50, packs: 5 });
  // A supplier claim holds its units back from the page.
  expect(at(made.claimed, 'strip')).toEqual({ units: 40, packs: 4 });

  // The page itself: what it lists is what the per-product rule says.
  const listed = await tenant((db) => listStorefrontCatalog(db, scope, `${tag} eq`));
  expect(listed.length).toBeGreaterThanOrEqual(5);
  const plainRows = listed.filter((row) => row.medicineId === made.plain.medicine.id);
  expect(plainRows.every((row) => row.availableUnits <= 50)).toBe(true);
  expect(listed.some((row) => row.medicineId === rivalMade.medicine.id)).toBe(false);
  for (const row of listed) {
    const single = await tenant((db) =>
      reservableOrderPacks(db, scope, row.medicineId, row.packLevelId)
    );
    expect({ units: row.availableUnits, packs: row.availablePacks }).toEqual(single);
  }
}, 180_000);

const earlierLots: { label: string; overrides: Partial<LotSpec> }[] = [
  { label: 'expired batch', overrides: { expiresAt: '2020-06-01' } },
  { label: 'recalled batch', overrides: { state: 'RECALLED' } },
  { label: 'quarantined batch', overrides: { state: 'QUARANTINED' } },
  { label: 'quarantine disposition', overrides: { quarantineReceipt: true } },
  { label: 'future receipt', overrides: { receivedAt: '2090-01-01' } },
  // Even when size and availability agree, checkout must never price from the expired lot.
  { label: 'same size expired', overrides: { expiresAt: '2020-06-01', unitsPerPack: 10 } },
];

test.each(earlierLots)(
  'PF1-FEFO: $label cannot set the storefront or order pack size and price',
  async ({ label, overrides }) => {
    const name = `${tag} fefo ${label}`;
    await tenant(async (db) => {
      const { medicine, presentation, strip, lots } = await medicineWith(db, name, [
        {
          unitsPerPack: 30,
          quantityUnits: 90,
          printedMrpMinor: 2_345,
          expiresAt: '2091-01-01',
          ...overrides,
        },
        { unitsPerPack: 10, quantityUnits: 40, printedMrpMinor: 4_125, expiresAt: '2092-01-01' },
        // A later lot can fill an incorrectly sized order. Choosing it would silently
        // reserve 60 units at the blocked lot's price instead of 20 at the safe price.
        { unitsPerPack: 30, quantityUnits: 60, printedMrpMinor: 9_125, expiresAt: '2093-01-01' },
      ]);
      const pair = { medicineId: medicine.id, packLevelId: strip.id };
      const expected = { units: 40, packs: 4 };
      const catalog = await listStorefrontCatalog(db, scope, name);
      expect.soft(catalog).toMatchObject([
        {
          ...pair,
          presentationId: presentation.id,
          productName: name,
          unitsPerPack: 10,
          availableUnits: expected.units,
          availablePacks: expected.packs,
          printedMrpMinor: 4_125,
          unitPriceMinor: 4_125,
        },
      ]);
      expect.soft(await reservableOrderPacks(db, scope, medicine.id, strip.id)).toEqual(expected);
      const batch = await reservableOrderPacksBatch(db, scope, [pair]);
      expect.soft(batch.get(`${medicine.id}:${strip.id}`)).toEqual(expected);

      const order = await placeCustomerOrder(db, scope, {
        staff: false,
        fulfillment: 'COLLECT',
        intendedPaymentMethod: 'CASH',
        lines: [{ ...pair, presentationId: presentation.id, saleUnit: 'PACK', quantity: 2 }],
      });
      expect.soft(order?.lines).toMatchObject([
        {
          ...pair,
          saleUnit: 'PACK',
          quantity: 2,
          canonicalUnitsPerSaleUnit: 10,
          canonicalUnits: 20,
          unitPriceMinor: 4_125,
          lineTotalMinor: 8_250,
        },
      ]);
      const reservations = await db.pharmacyRestockReservation.findMany({
        where: {
          organizationId: org,
          branchId: scope.branchId,
          interest: { orderLineId: order!.lines[0]!.id },
        },
        select: { inventoryLotId: true, reservedUnits: true, status: true },
      });
      expect
        .soft(reservations)
        .toEqual([{ inventoryLotId: lots[1]!.id, reservedUnits: 20, status: 'RESERVED' }]);
    });
  },
  180_000
);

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

test('PF1: a reservation between storefront reads changes the quote with the pack count', async () => {
  const name = `${tag} interleaved`;
  const { medicine, presentation, strip } = await tenant((db) =>
    medicineWith(db, name, [
      { unitsPerPack: 30, quantityUnits: 90, printedMrpMinor: 2_345, expiresAt: '2091-01-01' },
      { unitsPerPack: 10, quantityUnits: 40, printedMrpMinor: 4_125, expiresAt: '2092-01-01' },
    ])
  );
  const pair = { medicineId: medicine.id, packLevelId: strip.id };
  const listDuringOrder = (quantity: number, size: number, price: number) =>
    tenant(async (db) => {
      let committed = false;
      const reader = new Proxy(db, {
        get(target, key, receiver) {
          if (key !== '$queryRaw') return Reflect.get(target, key, receiver);
          return async (...args: Parameters<ScopedDb['$queryRaw']>) => {
            const rows = await target.$queryRaw<unknown>(...args);
            // Identify the page by its result, independent of SQL spelling or setup queries.
            // Commit on a separate connection before releasing the page to the batch reader.
            if (
              !committed &&
              Array.isArray(rows) &&
              rows.some(
                (row: unknown) =>
                  row !== null &&
                  typeof row === 'object' &&
                  'productName' in row &&
                  row.productName === name
              )
            ) {
              const order = await tenant((writer) =>
                placeCustomerOrder(writer, scope, {
                  staff: false,
                  fulfillment: 'COLLECT',
                  intendedPaymentMethod: 'CASH',
                  lines: [{ ...pair, presentationId: presentation.id, saleUnit: 'PACK', quantity }],
                })
              );
              expect(order?.lines).toMatchObject([
                {
                  ...pair,
                  quantity,
                  canonicalUnitsPerSaleUnit: size,
                  canonicalUnits: quantity * size,
                  unitPriceMinor: price,
                  lineTotalMinor: quantity * price,
                },
              ]);
              committed = true;
            }
            return rows;
          };
        },
      });
      const page = await listStorefrontCatalog(reader, scope, name);
      expect(committed).toBe(true);
      return page;
    });

  const page = await listDuringOrder(3, 30, 2_345);
  const remaining = await tenant((db) => reservableOrderPacks(db, scope, medicine.id, strip.id));
  expect(remaining).toEqual({ units: 40, packs: 4 });
  expect(page).toMatchObject([
    {
      ...pair,
      availableUnits: remaining.units,
      availablePacks: remaining.packs,
      unitsPerPack: 10,
      printedMrpMinor: 4_125,
      unitPriceMinor: 4_125,
    },
  ]);

  // The next order takes every quoted pack while a second page is in flight.
  const quote = page[0]!;
  const empty = await listDuringOrder(
    quote.availablePacks,
    quote.unitsPerPack,
    quote.unitPriceMinor
  );
  expect(empty).toMatchObject([{ ...pair, availableUnits: 0, availablePacks: 0 }]);
}, 180_000);

test.each([
  { change: 'pack size', unitsPerPack: 30, unitPriceMinor: 2_345 },
  { change: 'price', unitsPerPack: 10, unitPriceMinor: 4_125 },
])(
  'PF1: a reservation changing only the $change rolls back checkout until the quote is refreshed',
  async ({ change, unitsPerPack, unitPriceMinor }) => {
    const prefix = `${tag} checkout ${change}`;
    const first = await tenant(async (db) => {
      const stable = await medicineWith(db, `${prefix} A`, [
        { unitsPerPack: 10, quantityUnits: 10 },
      ]);
      await medicineWith(db, `${prefix} B`, [
        { unitsPerPack: 10, quantityUnits: 10, printedMrpMinor: 2_345, expiresAt: '2091-01-01' },
        {
          unitsPerPack,
          quantityUnits: unitsPerPack,
          printedMrpMinor: unitPriceMinor,
          expiresAt: '2092-01-01',
        },
      ]);
      return stable;
    });
    const basket = async () => {
      const rows = await tenant((db) => listStorefrontCatalog(db, scope, prefix));
      return rows.map((row) => ({
        medicineId: row.medicineId,
        presentationId: row.presentationId,
        packLevelId: row.packLevelId,
        saleUnit: 'PACK' as const,
        quantity: 1,
        quotedPack: { unitsPerPack: row.unitsPerPack, unitPriceMinor: row.unitPriceMinor },
      }));
    };
    const place = (lines: Awaited<ReturnType<typeof basket>>, clientRequestKey: string) =>
      tenant((db) =>
        placeCustomerOrder(db, scope, {
          staff: false,
          fulfillment: 'COLLECT',
          intendedPaymentMethod: 'CASH',
          clientRequestKey,
          lines,
        })
      );

    const stale = await basket();
    expect(stale[0]!.medicineId).toBe(first.medicine.id);
    expect(stale[1]!.quotedPack).toEqual({ unitsPerPack: 10, unitPriceMinor: 2_345 });
    // A separate checkout takes the first lot of B while the original basket is open.
    await place([stale[1]!], randomUUID());
    const key = randomUUID();
    const attempt = place(stale, key);
    await expect(attempt).rejects.toBeInstanceOf(PharmacyCustomerOrderError);
    await expect(attempt).rejects.toMatchObject({ reason: 'QUOTE_CHANGED' });
    await tenant(async (db) => {
      expect(
        await db.pharmacyCustomerOrder.count({
          where: { organizationId: org, clientRequestKey: key },
        })
      ).toBe(0);
      expect(
        await db.pharmacyRestockReservation.count({
          where: { organizationId: org, inventoryLotId: first.lots[0]!.id },
        })
      ).toBe(0);
    });

    const refreshed = await basket();
    expect(refreshed).toEqual([
      stale[0],
      { ...stale[1], quotedPack: { unitsPerPack, unitPriceMinor } },
    ]);
    const order = await place(refreshed, key);
    const changedLine = order!.lines.find((line) => line.medicineId === refreshed[1]!.medicineId);
    expect(changedLine).toMatchObject({ canonicalUnitsPerSaleUnit: unitsPerPack, unitPriceMinor });
    // Replay precedes stock checks, but the original quote cannot reuse the successful key.
    expect(await basket()).toEqual([]);
    expect((await place(refreshed, key))!.id).toBe(order!.id);
    await expect(place(stale, key)).rejects.toMatchObject({ reason: 'REQUEST_KEY_CONFLICT' });
  },
  180_000
);

test('PF1: a quoted order can span lots only at the quoted price', async () => {
  const name = `${tag} mixed prices`;
  await tenant((db) =>
    medicineWith(db, name, [
      { unitsPerPack: 10, quantityUnits: 10, printedMrpMinor: 2_345, expiresAt: '2091-01-01' },
      { unitsPerPack: 10, quantityUnits: 10, printedMrpMinor: 2_345, expiresAt: '2092-01-01' },
      { unitsPerPack: 10, quantityUnits: 10, printedMrpMinor: 4_125, expiresAt: '2093-01-01' },
    ])
  );
  const catalog = () => tenant((db) => listStorefrontCatalog(db, scope, name));
  const { medicineId, presentationId, packLevelId, unitsPerPack, unitPriceMinor } = (
    await catalog()
  )[0]!;
  const line = {
    medicineId,
    presentationId,
    packLevelId,
    quotedPack: { unitsPerPack, unitPriceMinor },
  };
  const place = (quantity: number) =>
    tenant((db) =>
      placeCustomerOrder(db, scope, {
        staff: false,
        fulfillment: 'COLLECT',
        intendedPaymentMethod: 'CASH',
        lines: [{ ...line, saleUnit: 'PACK', quantity }],
      })
    );

  await expect(place(3)).rejects.toMatchObject({ reason: 'QUOTE_QUANTITY_UNAVAILABLE' });
  const order = await place(2);
  expect(order?.lines).toMatchObject([
    { canonicalUnits: 20, unitPriceMinor: 2_345, lineTotalMinor: 4_690 },
  ]);
  expect(await catalog()).toMatchObject([{ availablePacks: 1, unitPriceMinor: 4_125 }]);
}, 180_000);
