// @vitest-environment node
/**
 * X11a — a retried customer order or refill subscription must not duplicate anything.
 * Runs against a migrated PostgreSQL as the restricted runtime role (NOSUPERUSER,
 * NOBYPASSRLS) with the real `withTenantDb` transactions.
 *
 * Requires M8_TEST_RUNTIME_DATABASE_URL or TEST_DATABASE_URL; skipped otherwise.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG = `org_x11a_${suffix}`;
const BRANCH = `branch_x11a_${suffix}`;
const OTHER_BRANCH = `branch_x11a_other_${suffix}`;
const OWNER = `user_x11a_owner_${suffix}`;
const CUSTOMER_USER = `user_x11a_customer_${suffix}`;
const DAY = 86_400_000;

type Deps = {
  scoped: typeof import('@/lib/tenancy/scoped-db');
  ordering: typeof import('@/lib/pharmacy/customer-ordering');
  refills: typeof import('@/lib/pharmacy/refill-subscriptions');
};
let deps: Deps;
let customerId = '';
let item: { medicineId: string; presentationId: string; packLevelId: string };
let otherItem: { medicineId: string; presentationId: string; packLevelId: string };
const staffScope = { organizationId: ORG, branchId: BRANCH, actorId: OWNER };
const customerScope = { organizationId: ORG, branchId: BRANCH, actorId: CUSTOMER_USER };

const inOrg = <T>(work: (db: ScopedDb) => Promise<T>, userId = OWNER) =>
  deps.scoped.withTenantDb(ORG, work, { userId });

const orderInput = (key: string | undefined, quantity = 2) => ({
  staff: false,
  fulfillment: 'COLLECT' as const,
  intendedPaymentMethod: 'CASH' as const,
  clientRequestKey: key,
  lines: [{ ...item, saleUnit: 'PACK' as const, quantity }],
});

const place = (input: ReturnType<typeof orderInput>) =>
  inOrg((db) => deps.ordering.placeCustomerOrder(db, customerScope, input), CUSTOMER_USER);

async function counts() {
  // Orders are visible to their customer; stock holds to the branch staff.
  const orders = await inOrg(async (db) => {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${BRANCH}, true)`;
    return db.pharmacyCustomerOrder.count({ where: { organizationId: ORG } });
  }, CUSTOMER_USER);
  return inOrg(async (db) => {
    await db.$queryRaw`SELECT set_config('app.current_branch_id', ${BRANCH}, true)`;
    return {
      orders,
      holds: await db.pharmacyRestockReservation.count({
        where: { organizationId: ORG, branchId: BRANCH, status: 'RESERVED' },
      }),
    };
  });
}

const subscribe = (overrides: Record<string, unknown> = {}, scope = staffScope) =>
  inOrg((db) =>
    deps.refills.createRefillSubscription(db, scope, {
      customerId,
      ...item,
      packsPerCycle: 1,
      cycleDays: 30,
      reminderLeadDays: 3,
      fulfillment: 'COLLECT',
      paymentMode: 'PREPAY',
      firstDueAt: new Date(Date.now() + 60 * DAY),
      ...overrides,
    } as never)
  );

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scoped, ordering, refills, ledger, roleGuard, fixtures] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/pharmacy/customer-ordering'),
    import('@/lib/pharmacy/refill-subscriptions'),
    import('@/lib/pharmacy/stock-ledger'),
    import('@/lib/testing/rls-role-guard'),
    import('@/lib/test-support/departments'),
  ]);
  deps = { scoped, ordering, refills };
  await roleGuard.assertRlsEnforcingRole(scoped.withPlatformDb);
  await scoped.withPlatformDb(async (db) => {
    await db.organization.create({
      data: {
        id: ORG,
        slug: ORG,
        legalName: ORG,
        displayName: ORG,
        status: 'ACTIVE',
        vertical: 'PHARMACY',
        timezone: 'Asia/Karachi',
      },
    });
  });
  await inOrg(async (db) => {
    await fixtures.seedDepartments(db as never, [ORG], ['PHARMACY']);
    for (const id of [OWNER, CUSTOMER_USER]) {
      await db.user.create({
        data: {
          id,
          organizationId: ORG,
          name: id,
          email: `${id}@example.invalid`,
          department: 'PHARMACY',
          title: 'Tester',
          status: 'ACTIVE',
        },
      });
    }
    for (const id of [BRANCH, OTHER_BRANCH]) {
      await db.pharmacyBranch.create({
        data: {
          id,
          organizationId: ORG,
          code: id,
          name: id,
          addressLine: '1 Test Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
    }
    const patient = await db.pharmacyPatient.create({
      data: { organizationId: ORG, displayName: 'Retry customer' },
    });
    const customer = await db.pharmacyCustomer.create({
      data: {
        organizationId: ORG,
        patientId: patient.id,
        displayName: 'Retry customer',
        userId: CUSTOMER_USER,
      },
    });
    customerId = customer.id;
    const location = await db.pharmacyStockLocation.create({
      data: {
        organizationId: ORG,
        branchId: BRANCH,
        code: `MAIN-${suffix}`,
        name: 'Main store',
        kind: 'STORE',
      },
    });
    const expiresAt = new Date('2029-12-31T00:00:00.000Z');
    const made: (typeof item)[] = [];
    for (const n of [1, 2]) {
      const medicine = await db.medicine.create({
        data: {
          organizationId: ORG,
          productName: `Paracetamol ${n} ${suffix}`,
          productFamily: 'PHARMACEUTICAL',
          otc: true,
          rx: false,
          saleable: true,
          presentations: { create: { organizationId: ORG, presentation: 'Tablet 500 mg' } },
        },
        include: { presentations: true },
      });
      const presentationId = medicine.presentations[0]!.id;
      const pack = await db.packLevel.create({
        data: {
          organizationId: ORG,
          presentationId,
          versionGroupId: `strip-${n}-${suffix}`,
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ORG,
          medicineId: medicine.id,
          batchNumber: `B${n}-${suffix}`,
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      await ledger.receiveLot(db, staffScope, {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: 'Distributor Ltd',
        supplierInvoiceRef: `INV-${n}-${suffix}`,
        unitCostMinor: 100,
        printedMrpMinor: 200,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 100_000,
        idempotencyKey: `receipt-${n}-${suffix}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      made.push({ medicineId: medicine.id, presentationId, packLevelId: pack.id });
    }
    item = made[0]!;
    otherItem = made[1]!;
  });
}, 120_000);

afterAll(async () => {
  if (!TEST_DATABASE_URL || !customerId) return;
  await inOrg(async (db) => {
    const subs = await db.pharmacyRefillSubscription.findMany({
      where: { organizationId: ORG, branchId: BRANCH, status: { not: 'CANCELLED' } },
    });
    for (const sub of subs) await deps.refills.cancelRefillSubscription(db, staffScope, sub.id);
  });
});

describeIfDatabase('X11a retry safety — PostgreSQL, runtime role', () => {
  it('returns the first order for a repeated request key and holds no more stock', async () => {
    const first = await place(orderInput('key-sequential'));
    const afterFirst = await counts();
    const again = await place(orderInput('key-sequential'));
    expect(again!.id).toBe(first!.id);
    expect(await counts()).toEqual(afterFirst);
  });

  it('refuses the same key with a different payload and creates nothing', async () => {
    await place(orderInput('key-conflict', 1));
    const before = await counts();
    await expect(place(orderInput('key-conflict', 3))).rejects.toMatchObject({
      reason: 'REQUEST_KEY_CONFLICT',
    });
    expect(await counts()).toEqual(before);
  });

  it('two concurrent identical requests create one order and one hold set', async () => {
    const before = await counts();
    const [a, b] = await Promise.all([
      place(orderInput('key-concurrent')),
      place(orderInput('key-concurrent')),
    ]);
    expect(a!.id).toBe(b!.id);
    const after = await counts();
    expect(after.orders).toBe(before.orders + 1);
    expect(after.holds).toBe(before.holds + 1);
  });

  it('a different key is a different order', async () => {
    const one = await place(orderInput('key-one'));
    const two = await place(orderInput('key-two'));
    expect(one!.id).not.toBe(two!.id);
  });

  it('returns the existing active subscription for the same customer, item, pack and branch', async () => {
    const first = await subscribe();
    const again = await subscribe();
    expect(again.id).toBe(first.id);
    const [a, b] = await Promise.all([subscribe({ ...otherItem }), subscribe({ ...otherItem })]);
    expect(a.id).toBe(b.id);
    expect(a.id).not.toBe(first.id);
    const active = await inOrg(async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id', ${BRANCH}, true)`;
      return db.pharmacyRefillSubscription.count({
        where: { organizationId: ORG, customerId, status: 'ACTIVE' },
      });
    });
    expect(active).toBe(2);
  });

  it('allows a new subscription once the earlier one is cancelled', async () => {
    const first = await subscribe({ ...otherItem, packsPerCycle: 2 });
    await inOrg((db) => deps.refills.cancelRefillSubscription(db, staffScope, first.id));
    const next = await subscribe({ ...otherItem, packsPerCycle: 2 });
    expect(next.id).not.toBe(first.id);
  });
});
