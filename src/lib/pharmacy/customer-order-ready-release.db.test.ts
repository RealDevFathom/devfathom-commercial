// @vitest-environment node
/**
 * A ready order past its original reservation deadline can still be collected, cancelled or
 * expired. Real PostgreSQL, restricted runtime role (NOSUPERUSER, NOBYPASSRLS), the real
 * `withTenantDb` transactions and the real transition guard trigger.
 *
 * Requires TEST_DATABASE_URL (runtime role) and PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL (only
 * to move an order's deadline into the past, which the guard forbids to every normal role).
 * Skipped otherwise.
 */
import { randomBytes } from 'node:crypto';

import { Client } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const RUNTIME_URL = process.env.TEST_DATABASE_URL;
const SUPERUSER_URL = process.env.PHARMACY_SOP_TEST_SUPERUSER_DATABASE_URL;
if (RUNTIME_URL) process.env.DATABASE_URL = RUNTIME_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = RUNTIME_URL && SUPERUSER_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG = `org_ready_rel_${suffix}`;
const ORG_B = `org_ready_rel_b_${suffix}`;
const BRANCH = `branch_ready_rel_${suffix}`;
const BRANCH_2 = `branch_ready_rel_2_${suffix}`;
const BRANCH_B = `branch_ready_rel_b_${suffix}`;
const STAFF = `user_ready_rel_staff_${suffix}`;
const STAFF_B = `user_ready_rel_staff_b_${suffix}`;
const CUSTOMER_USER = `user_ready_rel_customer_${suffix}`;

type Deps = {
  scoped: typeof import('@/lib/tenancy/scoped-db');
  ordering: typeof import('@/lib/pharmacy/customer-ordering');
};
let deps: Deps;
let item: { medicineId: string; presentationId: string; packLevelId: string };
const staffScope = { organizationId: ORG, branchId: BRANCH, actorId: STAFF };
const customerScope = { organizationId: ORG, branchId: BRANCH, actorId: CUSTOMER_USER };

const inOrg = <T>(work: (db: ScopedDb) => Promise<T>, userId = STAFF, orgId = ORG) =>
  deps.scoped.withTenantDb(orgId, work, { userId });

const transition = (
  action: 'accept' | 'pack' | 'ready' | 'cancel' | 'expire',
  orderId: string,
  scope = staffScope,
  orgId = ORG
) =>
  inOrg(
    (db) =>
      deps.ordering.transitionCustomerOrder(db, scope, {
        orderId,
        action,
        missingPrescriptionReason: action === 'accept' ? 'Non-prescription items only' : undefined,
      }),
    scope.actorId,
    orgId
  );

const checkout = (orderId: string, scope = staffScope, orgId = ORG) =>
  inOrg((db) => deps.ordering.startCustomerOrderCheckout(db, scope, orderId), scope.actorId, orgId);

async function placeOrder() {
  const order = await inOrg(
    (db) =>
      deps.ordering.placeCustomerOrder(db, customerScope, {
        staff: false,
        fulfillment: 'COLLECT',
        intendedPaymentMethod: 'CASH',
        lines: [{ ...item, saleUnit: 'PACK', quantity: 2 }],
      }),
    CUSTOMER_USER
  );
  return order!.id;
}

async function readyOrder() {
  const id = await placeOrder();
  for (const action of ['accept', 'pack', 'ready'] as const) await transition(action, id);
  return id;
}

/** Runs fixture SQL as the superuser with triggers off: the guard forbids these edits to every normal role. */
async function asSuperuser(sql: string, params: unknown[]) {
  const su = new Client({ connectionString: SUPERUSER_URL });
  await su.connect();
  try {
    await su.query('SET session_replication_role = replica');
    await su.query(sql, params);
  } finally {
    await su.end();
  }
}

/** Moves the order's original deadline into the past. */
const pastDeadline = (orderId: string) =>
  asSuperuser(
    `UPDATE pharmacy_customer_orders
     SET "createdAt" = (now() AT TIME ZONE 'UTC') - interval '5 hours',
         "reservationExpiresAt" = (now() AT TIME ZONE 'UTC') - interval '2 hours'
     WHERE id = $1`,
    [orderId]
  );

/** Puts a collect order on the road, as a delivery would be. */
const dispatchedOrder = (orderId: string) =>
  asSuperuser(
    `UPDATE pharmacy_customer_orders
     SET status = 'OUT_FOR_DELIVERY', fulfillment = 'DELIVER', "addressLine" = '1 Test Road',
         city = 'Lahore', "runnerUserId" = $2
     WHERE id = $1`,
    [orderId, STAFF]
  );

async function holds(orderId: string) {
  return inOrg(async (db) => {
    await deps.ordering.activateBranchScope(db, staffScope);
    const rows = await db.pharmacyRestockReservation.findMany({
      where: { organizationId: ORG, branchId: BRANCH, interest: { orderLine: { orderId } } },
      select: { status: true, reservedUnits: true },
    });
    return {
      reserved: rows.filter((r) => r.status === 'RESERVED').length,
      released: rows.filter((r) => r.status === 'RELEASED').length,
      total: rows.length,
    };
  });
}

async function statusOf(orderId: string) {
  return inOrg(async (db) => {
    await deps.ordering.activateBranchScope(db, staffScope);
    const row = await db.pharmacyCustomerOrder.findFirst({
      where: { id: orderId, organizationId: ORG },
      select: { status: true, counterSaleId: true },
    });
    return row;
  });
}

/** Runs one raw UPDATE as the runtime role, inside a tenant transaction. */
const rawUpdate = (orderId: string, set: string) =>
  inOrg(async (db) => {
    await deps.ordering.activateBranchScope(db, staffScope);
    return db.$executeRawUnsafe(
      `UPDATE pharmacy_customer_orders SET ${set} WHERE id = $1`,
      orderId
    );
  });

beforeAll(async () => {
  if (!RUNTIME_URL || !SUPERUSER_URL) return;
  const [scoped, ordering, ledger, roleGuard, fixtures] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/pharmacy/customer-ordering'),
    import('@/lib/pharmacy/stock-ledger'),
    import('@/lib/testing/rls-role-guard'),
    import('@/lib/test-support/departments'),
  ]);
  deps = { scoped, ordering };
  await roleGuard.assertRlsEnforcingRole(scoped.withPlatformDb);
  await scoped.withPlatformDb(async (db) => {
    for (const id of [ORG, ORG_B]) {
      await db.organization.create({
        data: {
          id,
          slug: id,
          legalName: id,
          displayName: id,
          status: 'ACTIVE',
          vertical: 'PHARMACY',
          timezone: 'Asia/Karachi',
        },
      });
    }
  });
  await inOrg(async (db) => {
    await fixtures.seedDepartments(db as never, [ORG], ['PHARMACY']);
    const role = await db.organizationRole.create({
      data: {
        organizationId: ORG,
        key: 'order-staff',
        name: 'Order staff',
        permissions: { create: { organizationId: ORG, capability: 'pharmacy:orders' } },
      },
    });
    for (const id of [STAFF, CUSTOMER_USER]) {
      await db.user.create({
        data: {
          id,
          organizationId: ORG,
          organizationRoleId: id === STAFF ? role.id : null,
          name: id,
          email: `${id}@example.invalid`,
          department: 'PHARMACY',
          title: 'Tester',
          status: 'ACTIVE',
        },
      });
    }
    for (const id of [BRANCH, BRANCH_2]) {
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
      data: { organizationId: ORG, displayName: 'Ready release customer' },
    });
    await db.pharmacyCustomer.create({
      data: {
        organizationId: ORG,
        patientId: patient.id,
        displayName: 'Ready release customer',
        userId: CUSTOMER_USER,
      },
    });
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
    const medicine = await db.medicine.create({
      data: {
        organizationId: ORG,
        productName: `Paracetamol ${suffix}`,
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
        versionGroupId: `strip-${suffix}`,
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
        batchNumber: `B-${suffix}`,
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
      supplierInvoiceRef: `INV-${suffix}`,
      unitCostMinor: 100,
      printedMrpMinor: 5000,
      receivedExpiresAt: expiresAt,
      receivedExpiryPrecision: 'DAY',
      quantityUnits: 100_000,
      idempotencyKey: `receipt-${suffix}`,
      receivedAt: new Date('2026-02-01T00:00:00.000Z'),
    });
    item = { medicineId: medicine.id, presentationId, packLevelId: pack.id };
  });
  // The counter sale needs the pharmacy cleared to trade; the platform approval does that.
  await asSuperuser(`UPDATE organizations SET "platformApprovedAt" = now() WHERE id = $1`, [ORG]);
  await inOrg(
    async (db) => {
      await fixtures.seedDepartments(db as never, [ORG_B], ['PHARMACY']);
      const roleB = await db.organizationRole.create({
        data: {
          organizationId: ORG_B,
          key: 'order-staff',
          name: 'Order staff',
          permissions: { create: { organizationId: ORG_B, capability: 'pharmacy:orders' } },
        },
      });
      await db.user.create({
        data: {
          id: STAFF_B,
          organizationId: ORG_B,
          organizationRoleId: roleB.id,
          name: STAFF_B,
          email: `${STAFF_B}@example.invalid`,
          department: 'PHARMACY',
          title: 'Tester',
          status: 'ACTIVE',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: BRANCH_B,
          organizationId: ORG_B,
          code: BRANCH_B,
          name: BRANCH_B,
          addressLine: '1 Test Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
    },
    STAFF_B,
    ORG_B
  );
}, 120_000);

describeIfDatabase('ready customer order past its original reservation deadline', () => {
  it('still refuses to mark an order ready once its deadline has passed', async () => {
    const id = await placeOrder();
    await transition('accept', id);
    await transition('pack', id);
    await pastDeadline(id);
    await expect(transition('ready', id)).rejects.toMatchObject({
      reason: 'RESERVATION_UNAVAILABLE',
    });
    expect((await statusOf(id))?.status).toBe('PACKING');
  });

  it('lets a ready order past its deadline go to a counter sale', async () => {
    const id = await readyOrder();
    await pastDeadline(id);
    const started = await checkout(id);
    expect(started.replayed).toBe(false);
    expect(started.saleId).toBeTruthy();
    expect(await statusOf(id)).toMatchObject({
      status: 'READY_FOR_COLLECTION',
      counterSaleId: started.saleId,
    });
    // Starting it again returns the same sale and takes nothing more.
    expect(await checkout(id)).toEqual({ saleId: started.saleId, replayed: true });
  });

  it('cancels a ready order past its deadline and releases its stock exactly once', async () => {
    const id = await readyOrder();
    await pastDeadline(id);
    const before = await holds(id);
    expect(before).toMatchObject({ reserved: 1, released: 0 });
    const cancelled = await transition('cancel', id);
    expect(cancelled?.status).toBe('CANCELLED');
    expect(await holds(id)).toEqual({ ...before, reserved: 0, released: before.total });
    await expect(transition('cancel', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    await expect(transition('expire', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    expect(await holds(id)).toEqual({ ...before, reserved: 0, released: before.total });
  });

  it('expires a ready order past its deadline and releases its stock exactly once', async () => {
    const id = await readyOrder();
    await pastDeadline(id);
    const before = await holds(id);
    const expired = await transition('expire', id);
    expect(expired?.status).toBe('EXPIRED');
    expect(await holds(id)).toEqual({ ...before, reserved: 0, released: before.total });
    await expect(transition('expire', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    await expect(transition('cancel', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    expect(await holds(id)).toEqual({ ...before, reserved: 0, released: before.total });
  });

  it('refuses to expire a ready order before its deadline, but cancels it', async () => {
    const early = await readyOrder();
    await expect(transition('expire', early)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    expect((await holds(early)).reserved).toBe(1);
    expect((await transition('cancel', early))?.status).toBe('CANCELLED');
  });

  it('refuses cancel and expire once a counter sale is linked', async () => {
    const id = await readyOrder();
    await pastDeadline(id);
    const { saleId } = await checkout(id);
    const before = await holds(id);
    await expect(transition('cancel', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    await expect(transition('expire', id)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    expect(await statusOf(id)).toMatchObject({
      status: 'READY_FOR_COLLECTION',
      counterSaleId: saleId,
    });
    expect(await holds(id)).toEqual(before);
  });

  describe('transition guard in the database', () => {
    it('refuses to cancel or expire a ready order with a linked sale, even by direct update', async () => {
      const id = await readyOrder();
      await checkout(id);
      for (const status of ['CANCELLED', 'EXPIRED']) {
        await expect(rawUpdate(id, `status = '${status}'`)).rejects.toThrow(
          /illegal customer order transition/
        );
      }
      // Unlinking the sale in the same update does not get around it.
      await expect(rawUpdate(id, `status = 'CANCELLED', "counterSaleId" = NULL`)).rejects.toThrow(
        /illegal customer order transition/
      );
      expect((await statusOf(id))?.status).toBe('READY_FOR_COLLECTION');
    });

    it('allows an unlinked ready order to be cancelled directly', async () => {
      const id = await readyOrder();
      expect(await rawUpdate(id, `status = 'CANCELLED', "cancelledAt" = now()`)).toBe(1);
    });

    it('still refuses every other illegal transition', async () => {
      const proposed = await placeOrder();
      await expect(rawUpdate(proposed, `status = 'READY_FOR_COLLECTION'`)).rejects.toThrow(
        /illegal customer order transition/
      );
      await expect(rawUpdate(proposed, `status = 'COMPLETED'`)).rejects.toThrow(
        /illegal customer order transition/
      );
      const ready = await readyOrder();
      for (const status of ['PROPOSED', 'ACCEPTED', 'PACKING', 'RETURNED']) {
        await expect(rawUpdate(ready, `status = '${status}'`)).rejects.toThrow(
          /illegal customer order transition/
        );
      }
      // The deadline stays part of the immutable proposal.
      await expect(
        rawUpdate(ready, `"reservationExpiresAt" = now() + interval '1 day'`)
      ).rejects.toThrow(/proposal payload is immutable/);
      // A dispatched order is still not releasable.
      await dispatchedOrder(ready);
      for (const status of ['CANCELLED', 'EXPIRED']) {
        await expect(rawUpdate(ready, `status = '${status}'`)).rejects.toThrow(
          /illegal customer order transition/
        );
      }
      await expect(transition('cancel', ready)).rejects.toMatchObject({ reason: 'INVALID_STATE' });
      // Terminal orders stay terminal.
      const done = await readyOrder();
      await transition('cancel', done);
      await expect(rawUpdate(done, `status = 'READY_FOR_COLLECTION'`)).rejects.toThrow(
        /already terminal/
      );
    });
  });

  describe('isolation', () => {
    it("another organisation cannot cancel, expire or check out this organisation's ready order", async () => {
      const id = await readyOrder();
      await pastDeadline(id);
      const other = { organizationId: ORG_B, branchId: BRANCH_B, actorId: STAFF_B };
      // Both under the other tenant's scope and under a forged scope that names this one.
      for (const [scope, orgId] of [
        [other, ORG_B],
        [{ ...staffScope, actorId: STAFF_B }, ORG_B],
      ] as const) {
        await expect(transition('cancel', id, scope, orgId)).rejects.toMatchObject({
          reason: 'ORDER_NOT_FOUND',
        });
        await expect(transition('expire', id, scope, orgId)).rejects.toMatchObject({
          reason: 'ORDER_NOT_FOUND',
        });
        await expect(checkout(id, scope, orgId)).rejects.toMatchObject({
          reason: 'ORDER_NOT_FOUND',
        });
      }
      expect(await statusOf(id)).toMatchObject({ status: 'READY_FOR_COLLECTION' });
      expect((await holds(id)).reserved).toBe(1);
    });

    it("another branch of the same organisation cannot release this branch's ready order", async () => {
      const id = await readyOrder();
      await pastDeadline(id);
      const otherBranch = { ...staffScope, branchId: BRANCH_2 };
      await expect(transition('cancel', id, otherBranch)).rejects.toMatchObject({
        reason: 'ORDER_NOT_FOUND',
      });
      await expect(transition('expire', id, otherBranch)).rejects.toMatchObject({
        reason: 'ORDER_NOT_FOUND',
      });
      await expect(checkout(id, otherBranch)).rejects.toMatchObject({
        reason: 'ORDER_NOT_FOUND',
      });
      expect(await statusOf(id)).toMatchObject({ status: 'READY_FOR_COLLECTION' });
      expect((await holds(id)).reserved).toBe(1);
    });
  });
});
