// @vitest-environment node
/**
 * P37 — customer orders and refill subscriptions are placed once and never expire
 * mid-delivery, against a migrated PostgreSQL as the restricted runtime role
 * (NOSUPERUSER, NOBYPASSRLS, asserted first), through the real tenant transactions.
 *
 * Pins:
 *   - a place-order retried with the same request key, one after the other and two at
 *     once, places one order with one set of stock holds; the same key with other details
 *     is refused;
 *   - an order that is ready for collection, or out with a runner, once its placement
 *     hold window has passed, still checks out against its held stock; once the bill is
 *     open it can no longer expire or be cancelled;
 *   - the failed-delivery refund is refused to a manager whose counter permission is
 *     explicitly denied (the counter's own drawer decision), and still allowed to a
 *     manager who passes it;
 *   - the refill job's opening day is the shop's calendar day across a DST change.
 *
 * Requires TEST_DATABASE_URL (restricted runtime role) on a disposable migrated
 * database; skipped otherwise.
 */
import { randomBytes } from 'node:crypto';

import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/server/audit', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG = `org_p37_${suffix}`;
const DST_ORG = `org_p37_dst_${suffix}`;
const OTHER_BRANCH = `branch_p37_other_${suffix}`;
const OTHER_RUNNER = `user_p37_other_runner_${suffix}`;
const SYSTEM_OWNER = `user_p37_sys_owner_${suffix}`;
const UNASSIGNED_ADMIN = `user_p37_admin_${suffix}`;
const NO_ORDERS = `user_p37_no_orders_${suffix}`;
const BRANCH = `branch_p37_${suffix}`;
const DST_BRANCH = `branch_p37_dst_${suffix}`;
const STAFF = `user_p37_staff_${suffix}`;
const RUNNER = `user_p37_runner_${suffix}`;
const MANAGER = `user_p37_manager_${suffix}`;
const DENIED = `user_p37_denied_${suffix}`;
const OTHER_BUSINESS_DESK = `user_p37_other_business_desk_${suffix}`;
const DST_OWNER = `user_p37_dst_${suffix}`;
const PIN = '480731';
const DEVICE = `counter_p37_${suffix}`;
const OTC_REASON = 'Non-prescription items only';
const HOLD_PASSED_MS = 31 * 60_000;

type Deps = {
  scoped: typeof import('@/lib/tenancy/scoped-db');
  ordering: typeof import('@/lib/pharmacy/customer-ordering');
  delivery: typeof import('@/lib/pharmacy/customer-delivery');
  refills: typeof import('@/lib/pharmacy/refill-subscriptions');
  settlement: typeof import('@/lib/pharmacy/settlement');
  clock: typeof import('@/lib/pharmacy/business-day-clock');
  router: (typeof import('@/server/routers/pharmacy-ordering'))['pharmacyOrderingRouter'];
};
let deps: Deps;
const item = { medicineId: '', presentationId: '', packLevelId: '' };
let customerId = '';
const profiles = new Map<string, string>();
let rxItem = { medicineId: '', presentationId: '', packLevelId: '' };
let dstCustomerId = '';
const dstItem = { medicineId: '', presentationId: '', packLevelId: '' };
let ruleSetId = '';
const createdSubscriptions: { org: string; branch: string; actor: string; id: string }[] = [];

const scopeOf = (actorId: string) => ({ organizationId: ORG, branchId: BRANCH, actorId });
const inOrg = <T>(actorId: string, work: (db: ScopedDb) => Promise<T>) =>
  deps.scoped.withTenantDb(ORG, work, { userId: actorId, timeout: 60_000 });
const bindBranch = (db: ScopedDb, branchId = BRANCH) =>
  db.$queryRaw`SELECT set_config('app.current_branch_id', ${branchId}, true)`;

function orderInput(key: string, quantity = 1) {
  return {
    customerId,
    staff: true,
    fulfillment: 'COLLECT' as const,
    intendedPaymentMethod: 'CASH' as const,
    clientRequestKey: key,
    lines: [{ ...item, saleUnit: 'PACK' as const, quantity }],
  };
}

const place = (input: ReturnType<typeof orderInput> | Record<string, unknown>) =>
  inOrg(STAFF, (db) =>
    deps.ordering.placeCustomerOrder(
      db,
      scopeOf(STAFF),
      input as Parameters<typeof deps.ordering.placeCustomerOrder>[2]
    )
  );

async function ordersWithKey(key: string) {
  return inOrg(STAFF, async (db) => {
    await bindBranch(db);
    const rows = await db.$queryRaw<{ id: string }[]>`
      SELECT id FROM pharmacy_customer_orders
      WHERE "organizationId" = ${ORG} AND "clientRequestKey" = ${key}`;
    const holds = await db.pharmacyRestockReservation.count({
      where: {
        organizationId: ORG,
        branchId: BRANCH,
        status: 'RESERVED',
        interest: { orderLine: { orderId: { in: rows.map((row) => row.id) } } },
      },
    });
    return { orders: rows.map((row) => row.id), holds };
  });
}

const transition = (
  orderId: string,
  action: 'accept' | 'pack' | 'ready' | 'dispatch' | 'expire' | 'cancel',
  extra: { runnerUserId?: string } = {}
) =>
  inOrg(STAFF, (db) =>
    deps.ordering.transitionCustomerOrder(db, scopeOf(STAFF), {
      orderId,
      action,
      missingPrescriptionReason: action === 'accept' ? OTC_REASON : undefined,
      ...extra,
    })
  );

function caller(
  db: ScopedDb,
  userId: string,
  options: {
    organizationId?: string;
    support?: 'context' | 'session';
  } = {}
) {
  const organizationId = options.organizationId ?? ORG;
  return deps.router.createCaller({
    db,
    entitlements: {
      organizationId,
      enabledModules: ['pharmacy-core', 'pharmacy-counter', 'pharmacy-crm'],
      modules: [],
      limits: {},
      seatLimit: 20,
      activeSeats: 5,
    },
    session: {
      expires: 'later',
      user: {
        id: userId,
        role: 'EMPLOYEE',
        department: 'PHARMACY',
        status: 'ACTIVE',
        ...(options.support === 'session'
          ? {
              isSupportSession: true,
              supportSessionId: 'synthetic-support',
              platformUserId: 'synthetic-operator',
            }
          : {}),
        organizationId,
      },
    },
    organization: { id: organizationId, vertical: 'PHARMACY' },
    support:
      options.support === 'context'
        ? {
            supportSessionId: 'synthetic-support',
            platformUserId: 'synthetic-operator',
            organizationId,
            tenantUserId: userId,
            tenantUserRole: 'EMPLOYEE',
            expiresAt: new Date(Date.now() + 60_000),
            reason: 'Synthetic order desk support session',
          }
        : null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

async function refillApprovalFixture(name: string) {
  return inOrg(STAFF, async (db) => {
    const scope = scopeOf(STAFF);
    // Creating a subscription for an item the customer already has an active one for
    // returns that one, so end the previous fixture's subscription first.
    for (const previous of createdSubscriptions.splice(0))
      await deps.refills.cancelRefillSubscription(
        db,
        { organizationId: previous.org, branchId: previous.branch, actorId: previous.actor },
        previous.id
      );
    const subscription = await deps.refills.createRefillSubscription(db, scope, {
      customerId,
      ...rxItem,
      packsPerCycle: 1,
      cycleDays: 30,
      reminderLeadDays: 3,
      fulfillment: 'COLLECT',
      paymentMode: 'PREPAY',
      firstDueAt: new Date(),
    });
    const cycle = await deps.refills.openRefillCycle(db, scope, subscription.id);
    const customer = await db.pharmacyCustomer.findFirstOrThrow({ where: { id: customerId } });
    const prescriber = await db.pharmacyPrescriber.create({
      data: {
        organizationId: ORG,
        name: 'Synthetic doctor',
        registrationNumber: `${name}-${suffix}`,
      },
    });
    const prescription = await db.prescription.create({
      data: {
        organizationId: ORG,
        patientId: customer.patientId!,
        prescriberId: prescriber.id,
        capturedByUserId: STAFF,
        sourceKind: 'PAPER_IMAGE',
        sourceFileRef: `synthetic-${name}`,
        validFrom: new Date('2026-01-01T00:00:00Z'),
        validUntil: new Date('2029-01-01T00:00:00Z'),
        lines: {
          create: [1, 2].map((lineNumber) => ({
            medicineId: rxItem.medicineId,
            presentationId: rxItem.presentationId,
            lineNumber,
            authorizedCanonicalUnits: 30,
            directions: 'Synthetic directions',
          })),
        },
      },
      include: { lines: { orderBy: { lineNumber: 'asc' } } },
    });
    createdSubscriptions.push({ org: ORG, branch: BRANCH, actor: STAFF, id: subscription.id });
    return {
      cycle,
      prescriptionLineId: prescription.lines[0]!.id,
      replacementLineId: prescription.lines[1]!.id,
    };
  });
}

function approveCycle(signer: string, cycleId: string, prescriptionLineId: string) {
  return inOrg(STAFF, (db) =>
    caller(db, STAFF).approveSubscriptionCycle({
      branchId: BRANCH,
      cycleId,
      prescriptionLineId,
      pharmacistPin: { staffProfileId: profiles.get(signer)!, pin: PIN },
    })
  );
}

function approvalAuditCount(cycleId: string) {
  return inOrg(STAFF, (db) =>
    db.auditLog.count({
      where: {
        organizationId: ORG,
        action: 'pharmacy.refillCycle.pharmacistApproval',
        targetId: cycleId,
      },
    })
  );
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scoped, ordering, delivery, refills, settlement, clock, routerModule, roleGuard] =
    await Promise.all([
      import('@/lib/tenancy/scoped-db'),
      import('@/lib/pharmacy/customer-ordering'),
      import('@/lib/pharmacy/customer-delivery'),
      import('@/lib/pharmacy/refill-subscriptions'),
      import('@/lib/pharmacy/settlement'),
      import('@/lib/pharmacy/business-day-clock'),
      import('@/server/routers/pharmacy-ordering'),
      import('@/lib/testing/rls-role-guard'),
    ]);
  deps = {
    scoped,
    ordering,
    delivery,
    refills,
    settlement,
    clock,
    router: routerModule.pharmacyOrderingRouter,
  };
  await roleGuard.assertRlsEnforcingRole(scoped.withPlatformDb);
  const fixtures = await import('@/lib/test-support/departments');
  const ledger = await import('@/lib/pharmacy/stock-ledger');
  const credentials = await import('@/lib/restaurant/operator-credentials');

  await scoped.withPlatformDb(async (db) => {
    await db.organization.createMany({
      data: [
        { id: ORG, timezone: 'Asia/Karachi' },
        { id: DST_ORG, timezone: 'America/New_York' },
      ].map(({ id, timezone }) => ({
        id,
        slug: id,
        legalName: `P37 ${id}`,
        displayName: `P37 ${id}`,
        status: 'ACTIVE' as const,
        requireApprovalAuthenticator: false,
        vertical: 'PHARMACY' as const,
        timezone,
      })),
      skipDuplicates: true,
    });
  });

  await inOrg(STAFF, async (db) => {
    await fixtures.seedDepartments(db as never, [ORG], ['PHARMACY']);
    const role = (key: string, capabilities: string[]) =>
      db.organizationRole.create({
        data: {
          id: `role_p37_${key}_${suffix}`,
          key: `${key}_${suffix}`,
          name: key,
          permissions: {
            create: capabilities.map((capability) => ({ capability, effect: 'ALLOW' as const })),
          },
        },
      });
    const staffRole = await role('staff', [
      'pharmacy:orders',
      'pharmacy:counter',
      'pharmacy:dispense',
    ]);
    const managerRole = await role('manager', [
      'pharmacy:orders',
      'pharmacy:counter',
      'pharmacy:manage',
      'pharmacy:dispense',
    ]);
    const nonRunnerRole = await role('no-orders', ['pharmacy:counter']);
    const ownerRole = await db.organizationRole.create({
      data: {
        key: 'owner',
        name: 'System Owner',
        isSystem: true,
        permissions: { create: [{ capability: '*', effect: 'ALLOW' }] },
      },
    });
    const people = [
      { id: SYSTEM_OWNER, roleId: ownerRole.id, name: 'System Owner' },
      { id: UNASSIGNED_ADMIN, roleId: managerRole.id, name: 'Unassigned admin' },
      { id: STAFF, roleId: staffRole.id, name: 'Order desk' },
      { id: RUNNER, roleId: staffRole.id, name: 'Runner' },
      { id: OTHER_RUNNER, roleId: staffRole.id, name: 'Other branch runner' },
      { id: NO_ORDERS, roleId: nonRunnerRole.id, name: 'Counter only' },
      { id: MANAGER, roleId: managerRole.id, name: 'Manager' },
      { id: DENIED, roleId: managerRole.id, name: 'Manager without counter' },
    ];
    for (const person of people) {
      await db.user.create({
        data: {
          id: person.id,
          organizationId: ORG,
          name: person.name,
          role: person.id === UNASSIGNED_ADMIN ? 'ADMIN' : 'EMPLOYEE',
          email: `${person.id}@example.invalid`,
          department: 'PHARMACY',
          title: person.name,
          status: 'ACTIVE',
          organizationRoleId: person.roleId,
        },
      });
    }
    // The counter permission family is explicitly withdrawn from this manager.
    await db.userPermissionOverride.create({
      data: {
        organizationId: ORG,
        userId: DENIED,
        capability: 'pharmacy:counter',
        effect: 'DENY',
        reason: 'Synthetic: counter withdrawn',
      },
    });
    for (const userId of [STAFF, MANAGER, DENIED]) {
      const profile = await db.restaurantStaffProfile.create({
        data: { organizationId: ORG, userId, displayName: userId },
      });
      profiles.set(userId, profile.id);
      await db.restaurantOperatorCredential.create({
        data: {
          organizationId: ORG,
          staffProfileId: profile.id,
          type: 'PIN',
          credentialHash: await credentials.hashOperatorCredential('PIN', PIN),
        },
      });
    }
    await db.pharmacyBranch.create({
      data: {
        id: BRANCH,
        organizationId: ORG,
        code: BRANCH,
        name: 'Main branch',
        addressLine: '1 Synthetic Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await db.pharmacyBranch.create({
      data: {
        id: OTHER_BRANCH,
        organizationId: ORG,
        code: OTHER_BRANCH,
        name: 'Other branch',
        addressLine: '2 Synthetic Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    await db.pharmacyBranchAssignment.createMany({
      data: people
        .filter((person) => ![SYSTEM_OWNER, UNASSIGNED_ADMIN].includes(person.id))
        .map((person) => ({
          organizationId: ORG,
          userId: person.id,
          branchId: person.id === OTHER_RUNNER ? OTHER_BRANCH : BRANCH,
          active: true,
        })),
    });
    const patient = await db.pharmacyPatient.create({
      data: { organizationId: ORG, displayName: 'Synthetic customer' },
    });
    const customer = await db.pharmacyCustomer.create({
      data: {
        organizationId: ORG,
        patientId: patient.id,
        displayName: 'Synthetic customer',
        userId: NO_ORDERS,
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
    const stock = async (name: string, rx: boolean) => {
      const medicine = await db.medicine.create({
        data: {
          organizationId: ORG,
          productName: `${name} ${suffix}`,
          productFamily: 'PHARMACEUTICAL',
          rx,
          otc: !rx,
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
          versionGroupId: `${name}-pack-${suffix}`,
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      const expiresAt = new Date('2029-12-31T00:00:00.000Z');
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ORG,
          medicineId: medicine.id,
          batchNumber: `${name}-${suffix}`,
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      await ledger.receiveLot(db, scopeOf(STAFF), {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: 'Synthetic Distributor',
        supplierInvoiceRef: `INV-${name}-${suffix}`,
        unitCostMinor: 120,
        printedMrpMinor: 2000,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: 1000,
        idempotencyKey: `receipt-${name}-${suffix}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      });
      return { medicineId: medicine.id, presentationId, packLevelId: pack.id };
    };
    Object.assign(item, await stock('Synthetic paracetamol', false));
    rxItem = await stock('Synthetic metformin', true);
  });

  const regulatory = await import('@/lib/test-support/pharmacy-regulatory');
  ruleSetId = await regulatory.seedPharmacyRegulatoryProfile(
    scoped.withPlatformDb,
    (work) => inOrg(STAFF, work),
    BRANCH
  );

  await deps.scoped.withTenantDb(
    DST_ORG,
    async (db) => {
      await fixtures.seedDepartments(db as never, [DST_ORG], ['PHARMACY']);
      await db.user.create({
        data: {
          id: DST_OWNER,
          organizationId: DST_ORG,
          name: 'DST owner',
          email: `${DST_OWNER}@example.invalid`,
          department: 'PHARMACY',
          title: 'Owner',
          status: 'ACTIVE',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: DST_BRANCH,
          organizationId: DST_ORG,
          code: DST_BRANCH,
          name: 'DST branch',
          addressLine: '1 Synthetic Avenue',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      const deskRole = await db.organizationRole.create({
        data: {
          name: 'Order desk',
          key: 'order-desk',
          permissions: { create: { capability: 'pharmacy:orders', effect: 'ALLOW' } },
        },
      });
      await db.user.create({
        data: {
          id: OTHER_BUSINESS_DESK,
          organizationId: DST_ORG,
          name: 'Other business order desk',
          email: `${OTHER_BUSINESS_DESK}@example.invalid`,
          department: 'PHARMACY',
          title: 'Order desk',
          status: 'ACTIVE',
          organizationRoleId: deskRole.id,
        },
      });
      await db.pharmacyBranchAssignment.create({
        data: {
          organizationId: DST_ORG,
          branchId: DST_BRANCH,
          userId: OTHER_BUSINESS_DESK,
          active: true,
        },
      });
      const patient = await db.pharmacyPatient.create({
        data: { organizationId: DST_ORG, displayName: 'DST customer' },
      });
      const customer = await db.pharmacyCustomer.create({
        data: { organizationId: DST_ORG, patientId: patient.id, displayName: 'DST customer' },
      });
      dstCustomerId = customer.id;
      const medicine = await db.medicine.create({
        data: {
          organizationId: DST_ORG,
          productName: `Synthetic cetirizine ${suffix}`,
          productFamily: 'PHARMACEUTICAL',
          otc: true,
          saleable: true,
          presentations: { create: { organizationId: DST_ORG, presentation: 'Tablet 10 mg' } },
        },
        include: { presentations: true },
      });
      const pack = await db.packLevel.create({
        data: {
          organizationId: DST_ORG,
          presentationId: medicine.presentations[0]!.id,
          versionGroupId: `dst-pack-${suffix}`,
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
        },
      });
      Object.assign(dstItem, {
        medicineId: medicine.id,
        presentationId: medicine.presentations[0]!.id,
        packLevelId: pack.id,
      });
    },
    { userId: DST_OWNER }
  );
}, 180_000);

afterEach(() => {
  vi.useRealTimers();
});

afterAll(async () => {
  if (!TEST_DATABASE_URL || !deps) return;
  const regulatory = await import('@/lib/test-support/pharmacy-regulatory');
  if (ruleSetId)
    await regulatory.retirePharmacyRegulatoryRules(deps.scoped.withPlatformDb, [ruleSetId]);
  // Leave no ACTIVE subscription behind for a later run of the refill job.
  for (const row of createdSubscriptions) {
    await deps.scoped.withTenantDb(
      row.org,
      (db) =>
        deps.refills.cancelRefillSubscription(
          db,
          { organizationId: row.org, branchId: row.branch, actorId: row.actor },
          row.id
        ),
      { userId: row.actor }
    );
  }
});

describeIfDatabase('P37 customer orders and refills — PostgreSQL, runtime role', () => {
  it('places one order for a place-order retried with the same key', async () => {
    const key = `place-${suffix}-sequential`;
    const first = await place(orderInput(key));
    const retry = await place(orderInput(key));
    expect(retry!.id).toBe(first!.id);
    expect(await ordersWithKey(key)).toEqual({ orders: [first!.id], holds: 1 });

    const concurrent = `place-${suffix}-concurrent`;
    const [a, b] = await Promise.all([
      place(orderInput(concurrent)),
      place(orderInput(concurrent)),
    ]);
    expect(a!.id).toBe(b!.id);
    expect(await ordersWithKey(concurrent)).toEqual({ orders: [a!.id], holds: 1 });
  });

  it('refuses the same place-order key with other details, placing nothing more', async () => {
    const key = `place-${suffix}-changed`;
    const first = await place(orderInput(key, 1));
    await expect(place(orderInput(key, 2))).rejects.toMatchObject({
      reason: 'REQUEST_KEY_CONFLICT',
    });
    expect(await ordersWithKey(key)).toEqual({ orders: [first!.id], holds: 1 });
  });

  it('requires a reason to accept a desk order and keeps the reason out of customer reads and retries', async () => {
    const key = `accept-${suffix}`;
    const orderId = (await place(orderInput(key)))!.id;
    const accept = (missingPrescriptionReason?: string) =>
      inOrg(STAFF, (db) =>
        caller(db, STAFF).transition({
          branchId: BRANCH,
          orderId,
          action: 'accept',
          missingPrescriptionReason,
        })
      );
    await expect(accept()).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'PRESCRIPTION_REASON_REQUIRED',
    });
    for (const reason of ['   ', 'x'.repeat(161)]) {
      await expect(accept(reason)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    const staffOrder = async () => {
      const queue = await inOrg(STAFF, (db) => caller(db, STAFF).staffQueue({ branchId: BRANCH }));
      return queue.find((row) => row.id === orderId);
    };
    expect(await staffOrder()).toMatchObject({
      status: 'PROPOSED',
      acceptedAt: null,
      events: [{ kind: 'PLACED' }],
    });
    expect(await ordersWithKey(key)).toEqual({ orders: [orderId], holds: 1 });

    await accept(`  ${OTC_REASON}  `);
    await expect(accept('Replacement reason')).rejects.toThrow('INVALID_STATE');
    const accepted = await staffOrder();
    expect(accepted?.events.filter((event) => event.kind === 'ACCEPTED')).toMatchObject([
      { actorUserId: STAFF, detail: { missingPrescriptionReason: OTC_REASON } },
    ]);
    const mine = await inOrg(NO_ORDERS, (db) => caller(db, NO_ORDERS).mine());
    const retry = await inOrg(NO_ORDERS, (db) =>
      caller(db, NO_ORDERS).place({
        branchId: BRANCH,
        clientRequestKey: key,
        fulfillment: 'COLLECT',
        intendedPaymentMethod: 'CASH',
        lines: orderInput(key).lines,
      })
    );
    for (const response of [mine.find((row) => row.id === orderId), retry]) {
      expect(response).toMatchObject({ id: orderId, status: 'ACCEPTED' });
      expect(JSON.stringify(response)).not.toContain('missingPrescriptionReason');
      expect(JSON.stringify(response)).not.toContain(OTC_REASON);
    }
    expect(await ordersWithKey(key)).toEqual({ orders: [orderId], holds: 1 });
    await transition(orderId, 'cancel');
  });

  it('checks out a ready-for-collection order after its placement hold window has passed', async () => {
    const order = await place(orderInput(`ready-${suffix}`));
    await transition(order!.id, 'accept');
    await transition(order!.id, 'pack');
    await transition(order!.id, 'ready');

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + HOLD_PASSED_MS);
    const checkout = await inOrg(STAFF, (db) =>
      deps.ordering.startCustomerOrderCheckout(db, scopeOf(STAFF), order!.id)
    );
    expect(checkout).toMatchObject({ replayed: false });
    // Once the bill is open the order can no longer expire or be cancelled mid-payment,
    // and the stock is not released a second time.
    for (const action of ['expire', 'cancel'] as const)
      await expect(transition(order!.id, action)).rejects.toMatchObject({
        reason: 'INVALID_STATE',
      });
    await expect(
      inOrg(STAFF, (db) => deps.ordering.startCustomerOrderCheckout(db, scopeOf(STAFF), order!.id))
    ).resolves.toMatchObject({ replayed: true, saleId: checkout.saleId });
    const after = await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      return db.pharmacySale.findFirstOrThrow({
        where: { id: checkout.saleId },
        include: { lines: true },
      });
    });
    expect(after.lines.map((line) => line.canonicalUnits)).toEqual([10]);
  });

  it('checks out a dispatched order after its placement hold window has passed', async () => {
    const order = await place({
      ...orderInput(`dispatch-${suffix}`),
      fulfillment: 'DELIVER',
      addressLine: '9 Synthetic Lane',
      city: 'Lahore',
    });
    await transition(order!.id, 'accept');
    await transition(order!.id, 'pack');
    await transition(order!.id, 'dispatch', { runnerUserId: RUNNER });

    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + HOLD_PASSED_MS);
    const checkout = await inOrg(STAFF, (db) =>
      deps.ordering.startCustomerOrderCheckout(db, scopeOf(STAFF), order!.id)
    );
    expect(checkout).toMatchObject({ replayed: false });
    // Out for delivery is never releasable, so the order cannot expire or be cancelled.
    for (const action of ['expire', 'cancel'] as const)
      await expect(transition(order!.id, action)).rejects.toMatchObject({
        reason: 'INVALID_STATE',
      });
  });

  it('R19.9 dispatches only with an orders-capable runner assigned to the order branch', async () => {
    const order = await place({
      ...orderInput(`runner-${suffix}`),
      fulfillment: 'DELIVER',
      addressLine: '9 Synthetic Lane',
      city: 'Lahore',
    });
    const orderId = order!.id;
    await transition(orderId, 'accept');
    await transition(orderId, 'pack');

    for (const runnerUserId of [OTHER_RUNNER, NO_ORDERS]) {
      await expect(transition(orderId, 'dispatch', { runnerUserId })).rejects.toMatchObject({
        reason: 'RUNNER_REQUIRED',
      });
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        expect(
          await db.pharmacyCustomerOrder.findFirstOrThrow({ where: { id: orderId } })
        ).toMatchObject({ status: 'PACKING', runnerUserId: null });
      });
    }
    await expect(transition(orderId, 'dispatch', { runnerUserId: RUNNER })).resolves.toMatchObject({
      status: 'OUT_FOR_DELIVERY',
      runner: { id: RUNNER },
    });
  });

  it('R19.11 requires the independent pharmacist shown by the picker', async () => {
    const { cycle, prescriptionLineId } = await refillApprovalFixture('independent');
    const available = await inOrg(STAFF, (db) =>
      deps.refills.listRefillCyclePharmacists(db, scopeOf(STAFF))
    );
    expect(available).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: profiles.get(MANAGER) })])
    );
    expect(available.map((profile) => profile.id)).not.toContain(profiles.get(STAFF));

    await expect(approveCycle(STAFF, cycle.id, prescriptionLineId)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(await approvalAuditCount(cycle.id)).toBe(0);
    await expect(approveCycle(MANAGER, cycle.id, prescriptionLineId)).resolves.toMatchObject({
      approvedByUserId: MANAGER,
      status: 'RESERVED',
      selfApproved: false,
    });
    expect(await approvalAuditCount(cycle.id)).toBe(1);
  });

  it('R19.11 keeps the original approval and one audit when the same prescription approval is replayed', async () => {
    const { cycle, prescriptionLineId } = await refillApprovalFixture('replay');
    const first = await approveCycle(MANAGER, cycle.id, prescriptionLineId);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + 1000);
    const replay = await approveCycle(MANAGER, cycle.id, prescriptionLineId);
    expect(replay).toMatchObject({
      id: first.id,
      approvedAt: first.approvedAt,
      approvedByUserId: MANAGER,
      prescriptionLineId,
    });
    expect(await approvalAuditCount(cycle.id)).toBe(1);
  });

  it('R19.11 preserves a replacement approval if a prior prescription selection is retried', async () => {
    const { cycle, prescriptionLineId, replacementLineId } =
      await refillApprovalFixture('replacement');
    await approveCycle(MANAGER, cycle.id, prescriptionLineId);
    await expect(approveCycle(DENIED, cycle.id, prescriptionLineId)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'INVALID_STATE',
    });
    const replacement = await approveCycle(DENIED, cycle.id, replacementLineId);
    expect(replacement).toMatchObject({
      approvedByUserId: DENIED,
      prescriptionLineId: replacementLineId,
    });
    await expect(approveCycle(MANAGER, cycle.id, prescriptionLineId)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'INVALID_STATE',
    });
    await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      expect(
        await db.pharmacyRefillSubscriptionCycle.findFirstOrThrow({ where: { id: cycle.id } })
      ).toMatchObject({ approvedByUserId: DENIED, prescriptionLineId: replacementLineId });
    });
    expect(await approvalAuditCount(cycle.id)).toBe(2);
  });

  it('R19.13 refuses failed delivery and physical return for collection orders without changing stock', async () => {
    const order = await place(orderInput(`collection-${suffix}`));
    const orderId = order!.id;
    for (const action of ['accept', 'pack', 'ready'] as const) await transition(orderId, action);

    const snapshot = () =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        return {
          order: await db.pharmacyCustomerOrder.findFirstOrThrow({ where: { id: orderId } }),
          holds: await db.pharmacyRestockReservation.findMany({
            where: { interest: { orderLine: { orderId } } },
            orderBy: { id: 'asc' },
          }),
          balances: await db.pharmacyStockBalance.findMany({
            where: { branchId: BRANCH },
            orderBy: [{ inventoryLotId: 'asc' }, { disposition: 'asc' }],
          }),
        };
      });
    const before = await snapshot();
    expect(before.holds).toHaveLength(1);
    const command = (action: 'FAILED' | 'REFUSED' | 'PHYSICAL_RETURN') =>
      inOrg(STAFF, (db) =>
        deps.delivery.recordDeliveryCommand(db, scopeOf(STAFF), {
          branchId: BRANCH,
          orderId,
          action,
          reference: 'Synthetic delivery evidence',
          requestKey: action,
        })
      );
    for (const action of ['FAILED', 'REFUSED'] as const) {
      await expect(command(action)).rejects.toThrow('INVALID_FULFILLMENT');
    }
    // A historical failure row must not make an in-store collection eligible for a physical return.
    await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      await db.pharmacyOrderDeliveryEvidence.create({
        data: {
          organizationId: ORG,
          branchId: BRANCH,
          orderId,
          actorUserId: STAFF,
          action: 'FAILED',
          reference: 'Synthetic historical row',
          requestKey: 'legacy',
          fingerprint: 'legacy',
        },
      });
    });
    await expect(command('PHYSICAL_RETURN')).rejects.toThrow('INVALID_FULFILLMENT');
    expect(await snapshot()).toEqual(before);
    await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      expect(
        await db.pharmacyOrderDeliveryEvidence.findMany({
          where: { orderId },
          select: { action: true },
        })
      ).toEqual([{ action: 'FAILED' }]);
    });
  });

  it.each(['context', 'session'] as const)(
    'refuses Not collected for a support %s before order lookup',
    async (support) => {
      await expect(
        inOrg(STAFF, (db) =>
          caller(db, STAFF, { support }).transition({
            branchId: BRANCH,
            orderId: 'synthetic-absent-order',
            action: 'notCollected',
            reason: 'Collection period ended',
          })
        )
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'A support session cannot close an uncollected order.',
      });
    }
  );

  it('F5 closes a ready collection once and releases its held units only for an assigned staff member', async () => {
    const key = `not-collected-${suffix}`;
    const available = () =>
      inOrg(STAFF, async (db) => {
        const catalogue = await deps.ordering.listStorefrontCatalog(db, scopeOf(STAFF));
        return catalogue.find((row) => row.packLevelId === item.packLevelId)!.availablePacks;
      });
    const before = await available();
    const order = await place(orderInput(key, 2));
    const id = order!.id;
    for (const action of ['accept', 'pack', 'ready'] as const) await transition(id, action);
    const close = (user: string) =>
      inOrg(user, (db) =>
        caller(db, user).transition({
          branchId: BRANCH,
          orderId: id,
          action: 'notCollected',
          reason: 'Collection period ended',
        })
      );
    const snapshot = () =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        return db.pharmacyRestockReservation.findMany({
          where: { interest: { orderLine: { orderId: id } } },
          select: { status: true, reservedUnits: true, settledAt: true },
          orderBy: { id: 'asc' },
        });
      });
    expect(await snapshot()).toEqual([{ status: 'RESERVED', reservedUnits: 20, settledAt: null }]);
    expect(await available()).toBe(before - 2);
    for (const outsider of [OTHER_RUNNER, NO_ORDERS, UNASSIGNED_ADMIN, SYSTEM_OWNER])
      await expect(close(outsider)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const [first, replay] = await Promise.all([close(STAFF), close(STAFF)]);
    for (const result of [first, replay]) {
      expect(result?.status).toBe('CANCELLED');
      expect(result?.events.filter((row) => row.kind === 'CANCELLED')).toMatchObject([
        {
          actorUserId: STAFF,
          detail: { action: 'NOT_COLLECTED', reason: 'Collection period ended' },
        },
      ]);
    }
    const after = await snapshot();
    expect(after).toEqual([{ status: 'RELEASED', reservedUnits: 20, settledAt: expect.any(Date) }]);
    await close(STAFF);
    expect(await snapshot()).toEqual(after);
    expect(await available()).toBe(before);
  });

  it('keeps the order, audit trail, reservations and sellable stock intact on refused collection closures', async () => {
    const order = await place(orderInput(`closure-scope-${suffix}`));
    const orderId = order!.id;
    for (const action of ['accept', 'pack', 'ready'] as const) await transition(orderId, action);
    const input = {
      branchId: BRANCH,
      orderId,
      action: 'notCollected' as const,
      reason: 'Pickup window ended',
    };
    const snapshot = () =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const state = await db.pharmacyCustomerOrder.findFirstOrThrow({
          where: { id: orderId },
          select: {
            status: true,
            cancelledAt: true,
            counterSaleId: true,
            events: { orderBy: { id: 'asc' } },
          },
        });
        const holds = await db.pharmacyRestockReservation.findMany({
          where: { interest: { orderLine: { orderId } } },
          orderBy: { id: 'asc' },
        });
        const catalog = await deps.ordering.listStorefrontCatalog(db, scopeOf(STAFF));
        return {
          state,
          holds,
          available: catalog.find((row) => row.packLevelId === item.packLevelId)?.availablePacks,
        };
      });
    const before = await snapshot();
    expect(before.state).toMatchObject({
      status: 'READY_FOR_COLLECTION',
      cancelledAt: null,
      counterSaleId: null,
    });
    expect(before.holds).toEqual([
      expect.objectContaining({ status: 'RESERVED', reservedUnits: 10 }),
    ]);
    await expect(
      inOrg(OTHER_RUNNER, (db) => caller(db, OTHER_RUNNER).transition(input))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(await snapshot()).toEqual(before);
    await expect(
      deps.scoped.withTenantDb(
        DST_ORG,
        (db) =>
          caller(db, OTHER_BUSINESS_DESK, { organizationId: DST_ORG }).transition({
            ...input,
            branchId: DST_BRANCH,
          }),
        { userId: OTHER_BUSINESS_DESK }
      )
    ).rejects.toMatchObject({ code: 'NOT_FOUND', message: 'ORDER_NOT_FOUND' });
    expect(await snapshot()).toEqual(before);
    for (const support of ['context', 'session'] as const) {
      await expect(
        inOrg(STAFF, (db) => caller(db, STAFF, { support }).transition(input))
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'A support session cannot close an uncollected order.',
      });
      expect(await snapshot()).toEqual(before);
    }
  });

  it('F5 lists eligible runners for the selected branch and omits staff without its assignment or permission', async () => {
    const rows = await inOrg(STAFF, (db) => caller(db, STAFF).runners({ branchId: BRANCH }));
    expect(rows.map((row) => row.id)).toContain(SYSTEM_OWNER);
    expect(rows.map((row) => row.id)).not.toContain(UNASSIGNED_ADMIN);
    expect(rows.map((row) => row.id)).toContain(RUNNER);
    expect(rows.map((row) => row.id)).not.toContain(OTHER_RUNNER);
    expect(rows.map((row) => row.id)).not.toContain(NO_ORDERS);
    const order = await place({
      ...orderInput(`owner-runner-${suffix}`),
      fulfillment: 'DELIVER',
      addressLine: '2 Synthetic Lane',
      city: 'Lahore',
    });
    await transition(order!.id, 'accept');
    await transition(order!.id, 'pack');
    await expect(
      transition(order!.id, 'dispatch', { runnerUserId: UNASSIGNED_ADMIN })
    ).rejects.toMatchObject({ reason: 'RUNNER_REQUIRED' });
    await expect(
      transition(order!.id, 'dispatch', { runnerUserId: SYSTEM_OWNER })
    ).resolves.toMatchObject({ runnerUserId: SYSTEM_OWNER, status: 'OUT_FOR_DELIVERY' });
  });

  describe('order refunds', () => {
    /** A COD order: out with the runner, half collected and remitted, then refused. */
    async function refusedCodOrder(name: string) {
      const order = await place({
        ...orderInput(`refund-${name}-${suffix}`),
        fulfillment: 'DELIVER',
        addressLine: '9 Synthetic Lane',
        city: 'Lahore',
      });
      await transition(order!.id, 'accept');
      await transition(order!.id, 'pack');
      await transition(order!.id, 'dispatch', { runnerUserId: RUNNER });
      await inOrg(STAFF, (db) =>
        deps.ordering.startCustomerOrderCheckout(db, scopeOf(STAFF), order!.id)
      );
      const command = (actorId: string, input: Record<string, unknown>) =>
        inOrg(actorId, (db) =>
          deps.delivery.recordDeliveryCommand(
            db,
            scopeOf(actorId),
            {
              branchId: BRANCH,
              orderId: order!.id,
              reference: `${input.action} ${name}`,
              requestKey: `${input.action}-${name}-${suffix}`,
              ...input,
            } as Parameters<typeof deps.delivery.recordDeliveryCommand>[2],
            { actorIsManager: false }
          )
        );
      await command(RUNNER, { action: 'COLLECT', amountMinor: 1000 });
      await command(STAFF, { action: 'REMIT', amountMinor: 1000, deviceId: DEVICE });
      await command(RUNNER, { action: 'REFUSED' });
      return order!.id;
    }

    const refunds = (orderId: string) =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const order = await db.pharmacyCustomerOrder.findFirstOrThrow({ where: { id: orderId } });
        return db.pharmacyRefund.count({
          where: { organizationId: ORG, saleId: order.counterSaleId! },
        });
      });

    const physicalReturn = (userId: string, orderId: string) =>
      inOrg(userId, (db) =>
        caller(db, userId).deliveryCommand({
          branchId: BRANCH,
          orderId,
          action: 'PHYSICAL_RETURN',
          reference: 'Goods back at the branch',
          requestKey: `return-${orderId}-${userId}`,
          deviceId: DEVICE,
          managerPin: PIN,
        })
      );

    beforeAll(async () => {
      if (!TEST_DATABASE_URL) return;
      const businessDate = await inOrg(STAFF, (db) =>
        deps.clock.currentPharmacyBusinessDate(db, scopeOf(STAFF))
      );
      await inOrg(STAFF, (db) =>
        deps.settlement.openPharmacyDrawer(db, scopeOf(STAFF), {
          deviceId: DEVICE,
          businessDate,
          openingFloatMinor: 5000,
        })
      );
    }, 60_000);

    it('F5 refunds an advance payment on the linked collection bill before voiding it, once', async () => {
      const order = await place(orderInput(`advance-${suffix}`));
      const id = order!.id;
      for (const action of ['accept', 'pack', 'ready'] as const) await transition(id, action);
      const sale = await inOrg(STAFF, (db) =>
        deps.ordering.startCustomerOrderCheckout(db, scopeOf(STAFF), id)
      );
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scopeOf(STAFF));
        await deps.settlement.applyPharmacyTender(db, scopeOf(STAFF), {
          saleId: sale.saleId,
          deviceId: DEVICE,
          businessDate,
          type: 'CASH',
          amountMinor: 1000,
          cashReceivedMinor: 1000,
          idempotencyKey: `advance-${id}`,
        });
      });
      const close = (user: string) =>
        inOrg(user, (db) =>
          caller(db, user).transition({
            branchId: BRANCH,
            orderId: id,
            action: 'notCollected',
            reason: 'Pickup missed',
            managerPin: PIN,
            deviceId: DEVICE,
          })
        );
      await expect(close(DENIED)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await refunds(id)).toBe(0);
      await close(MANAGER);
      await close(MANAGER);
      expect(await refunds(id)).toBe(1);
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        expect(
          await db.pharmacySale.findFirstOrThrow({ where: { id: sale.saleId } })
        ).toMatchObject({ status: 'VOID' });
        expect(
          await db.pharmacyRefund.findFirstOrThrow({ where: { saleId: sale.saleId } })
        ).toMatchObject({ amountMinor: 1000 });
      });
    });
    it('keeps an outstanding bank transfer on the existing counter reconciliation path', async () => {
      const order = await place(orderInput(`bank-collection-${suffix}`));
      const orderId = order!.id;
      for (const action of ['accept', 'pack', 'ready'] as const) await transition(orderId, action);
      const scope = scopeOf(STAFF);
      const { saleId } = await inOrg(STAFF, (db) =>
        deps.ordering.startCustomerOrderCheckout(db, scope, orderId)
      );
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        await deps.settlement.applyPharmacyTender(db, scope, {
          saleId,
          deviceId: DEVICE,
          businessDate: await deps.clock.currentPharmacyBusinessDate(db, scope),
          type: 'BANK_TRANSFER',
          providerRef: 'SYNTHETIC-BANK-REF',
          amountMinor: 1000,
          idempotencyKey: `bank-transfer-${orderId}`,
        });
      });
      await expect(
        inOrg(MANAGER, (db) =>
          caller(db, MANAGER).transition({
            branchId: BRANCH,
            orderId,
            action: 'notCollected',
            reason: 'Missed collection',
            managerPin: PIN,
          })
        )
      ).rejects.toThrow('PAYMENT_RECONCILIATION_REQUIRED');
      expect(await refunds(orderId)).toBe(0);
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        expect(await db.pharmacySale.findFirstOrThrow({ where: { id: saleId } })).toMatchObject({
          status: 'OPEN',
        });
        expect(
          await db.pharmacyCustomerOrder.findFirstOrThrow({ where: { id: orderId } })
        ).toMatchObject({ status: 'READY_FOR_COLLECTION' });
      });
    });

    it('restores a settled prepaid collection to its wallet and verified sellable lot once', async () => {
      const wallet = await import('./prepaid-tiers');
      const order = await place(orderInput(`wallet-${suffix}`));
      const id = order!.id;
      for (const action of ['accept', 'pack', 'ready'] as const) await transition(id, action);
      const scope = scopeOf(STAFF);
      const cash = order!.lines.reduce((sum, line) => sum + line.lineTotalMinor, 0);
      const { saleId } = await inOrg(STAFF, (db) =>
        deps.ordering.startCustomerOrderCheckout(db, scope, id)
      );
      const lot = await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        await wallet.publishPrepaidSettings(db, scope, { refundable: true, tiers: [] });
        await wallet.movePrepaid(db, scope, {
          customerId,
          kind: 'PAYMENT',
          amountMinor: cash,
          idempotencyKey: `deposit-${id}`,
        });
        await wallet.setPrepaidPin(db, scope, { customerId, pin: PIN });
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
        const payment = await deps.settlement.applyPharmacyTender(
          db,
          scope,
          {
            saleId,
            deviceId: DEVICE,
            businessDate,
            type: 'WALLET',
            amountMinor: cash,
            idempotencyKey: `pay-${id}`,
          },
          undefined,
          { prepaidPin: PIN }
        );
        expect(payment).toMatchObject({ settled: true });
        expect(await wallet.readPrepaidAccount(db, ORG, customerId)).toMatchObject({
          balanceMinor: 0,
        });
        return db.pharmacyInventoryLot.findFirstOrThrow({
          where: { packLevelId: item.packLevelId, branchId: BRANCH },
        });
      });
      const close = (verifiedLotIds: string[]) =>
        inOrg(MANAGER, (db) =>
          caller(db, MANAGER).transition({
            branchId: BRANCH,
            orderId: id,
            action: 'notCollected',
            managerPin: PIN,
            reason: 'Customer missed pickup',
            verifiedLotIds,
          })
        );
      await expect(close([])).rejects.toThrow('COLLECTION_LOTS_REQUIRED');
      await close([lot.id]);
      await close([lot.id]);
      await inOrg(STAFF, async (db) => {
        await bindBranch(db);
        expect(await wallet.readPrepaidAccount(db, ORG, customerId)).toMatchObject({
          balanceMinor: cash,
        });
        expect(
          await db.pharmacyRefund.findMany({
            where: { saleId },
            select: { amountMinor: true, drawerSessionId: true },
          })
        ).toEqual([{ amountMinor: cash, drawerSessionId: null }]);
        const returns = await db.pharmacySaleReturnLine.findMany({
          where: { saleLine: { saleId } },
          select: { canonicalUnits: true, inventoryLotId: true, stockMovementId: true },
        });
        expect(returns).toEqual([
          { canonicalUnits: 10, inventoryLotId: lot.id, stockMovementId: expect.any(String) },
        ]);
        expect(
          await db.pharmacyStockMovement.findUniqueOrThrow({
            where: { id: returns[0]!.stockMovementId },
          })
        ).toMatchObject({ disposition: 'AVAILABLE', quantityUnits: 10 });
      });
    });

    it('refuses a manager whose counter permission is denied, refunding nothing', async () => {
      const orderId = await refusedCodOrder('denied');
      await expect(physicalReturn(DENIED, orderId)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(await refunds(orderId)).toBe(0);
    });

    it('still refunds for a manager who passes the counter drawer decision', async () => {
      const orderId = await refusedCodOrder('allowed');
      await expect(physicalReturn(MANAGER, orderId)).resolves.toMatchObject({ replayed: false });
      expect(await refunds(orderId)).toBe(1);
    });
  });

  it("opens a refill cycle on the shop's calendar day across a spring-forward change", async () => {
    const scope = { organizationId: DST_ORG, branchId: DST_BRANCH, actorId: DST_OWNER };
    const inDst = <T>(work: (db: ScopedDb) => Promise<T>) =>
      deps.scoped.withTenantDb(DST_ORG, work, { userId: DST_OWNER });
    // Due 00:30 on Monday 9 March 2026 in New York, one day's lead: it opens on Sunday
    // 8 March, the day the clocks go forward, from its local midnight (05:00 UTC).
    const subscription = await inDst((db) =>
      deps.refills.createRefillSubscription(db, scope, {
        customerId: dstCustomerId,
        ...dstItem,
        packsPerCycle: 1,
        cycleDays: 30,
        reminderLeadDays: 1,
        fulfillment: 'COLLECT',
        paymentMode: 'PREPAY',
        firstDueAt: new Date('2026-03-09T04:30:00.000Z'),
      })
    );
    createdSubscriptions.push({
      org: DST_ORG,
      branch: DST_BRANCH,
      actor: DST_OWNER,
      id: subscription.id,
    });
    const due = (now: string) =>
      inDst((db) => deps.refills.listDueRefillSubscriptionIds(db, scope, new Date(now)));
    expect(await due('2026-03-08T04:59:59.999Z')).toEqual([]);
    expect(await due('2026-03-08T05:00:00.000Z')).toEqual([subscription.id]);
  });
});

// The same protected branch, drawer, pharmacist and order fixtures as the legacy desk above.
describeIfDatabase('#2429 shop acceptance and fulfilment', () => {
  const scope = scopeOf(STAFF);
  const branchId = BRANCH;
  const hash = 'a'.repeat(64);
  const file = '/api/pharmacy/prescription-files?id=12345678-1234-4123-a123-123456789012';
  const deviceId = 'shop-' + DEVICE;
  beforeAll(async () => {
    await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
      await deps.settlement.openPharmacyDrawer(db, scope, {
        businessDate,
        deviceId,
        openingFloatMinor: 0,
      });
    });
  });
  const setup = async (
    options: {
      regulated?: boolean;
      delivery?: boolean;
      last?: boolean;
      override?: boolean;
      nonControlled?: boolean;
      oneSealed?: boolean;
    } = {}
  ) =>
    inOrg(STAFF, async (db) => {
      await bindBranch(db);
      const { quoteShopOrder } = await import('./store/checkout/quote');
      const { receiveLot, breakPack } = await import('./stock-ledger');
      const key = randomBytes(8).toString('hex');
      const shop = await db.pharmacyShop.upsert({
        where: { organizationId: ORG },
        create: { organizationId: ORG, branchIds: [BRANCH], enabled: true },
        update: { branchIds: [BRANCH], enabled: true },
      });
      const medicine = await db.medicine.create({
        data: {
          organizationId: ORG,
          productName: key,
          saleable: true,
          otc: !options.regulated,
          controlled: !!options.regulated && !options.nonControlled,
          rx: !!options.regulated,
          productFamily: 'PHARMACEUTICAL',
          presentations: { create: { organizationId: ORG, presentation: 'Tablet' } },
        },
        include: { presentations: true },
      });
      const presentationId = medicine.presentations[0]!.id;
      const level = {
        organizationId: ORG,
        presentationId,
        version: 1,
        effectiveFrom: new Date('2020-01-01'),
      };
      const pack = await db.packLevel.create({
        data: { ...level, versionGroupId: key, level: 'STRIP', unitsPerParent: 1 },
      });
      await db.packLevel.create({
        data: {
          ...level,
          versionGroupId: key + 'unit',
          level: 'UNIT',
          unitsPerParent: 10,
          parentPackLevelId: pack.id,
        },
      });
      const expiresAt = new Date('2099-01-01');
      const batch = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ORG,
          medicineId: medicine.id,
          batchNumber: key,
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      const location = await db.pharmacyStockLocation.findFirstOrThrow({ where: { branchId } });
      const { lot } = await receiveLot(db, scope, {
        manufacturingBatchId: batch.id,
        packLevelId: pack.id,
        stockLocationId: location.id,
        unitsPerPack: 10,
        supplierName: 'Synthetic',
        supplierInvoiceRef: key,
        unitCostMinor: 1,
        printedMrpMinor: 500,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: options.last ? 10 : 40,
        idempotencyKey: key,
        receivedAt: new Date('2020-01-01'),
      });
      if (options.oneSealed) {
        await breakPack(db, scope, {
          inventoryLotId: lot.id,
          stockLocationId: location.id,
          requiredLooseUnits: 30,
          idempotencyKey: key + '-break',
          at: new Date(),
        });
        await db.medicine.update({ where: { id: medicine.id }, data: { wholePackOnly: true } });
      }
      if (options.override)
        await db.pharmacyPackPrice.create({
          data: {
            organizationId: ORG,
            branchId,
            presentationId,
            packLevelId: pack.id,
            source: 'manual',
            createdById: STAFF,
            mrpMinor: 500,
            sellingPriceMinor: 350,
            isOverride: true,
            effectiveFrom: new Date('2020-01-01'),
          },
        });
      const request = await quoteShopOrder(db, scope, {
        revision: shop.revision,
        lines: [
          {
            packLevelId: pack.id,
            quantity: 1,
            unitPriceMinor: options.override ? 350 : 500,
            unitsPerPack: 10,
          },
        ],
      });
      return db.pharmacyShopOrder.create({
        data: {
          organizationId: ORG,
          branchId,
          revision: shop.revision,
          customerId,
          clientRequestKey: key,
          requestFingerprint: hash,
          ...request,
          prescriptionFileRef: options.regulated ? file : null,
          ...(options.delivery
            ? { fulfillment: 'DELIVER', addressLine: 'Synthetic street', city: 'Lahore' }
            : { fulfillment: 'COLLECT' }),
        },
      });
    });

  const decide = (
    requestId: string,
    evidence: { reviewedImage?: string; missingPrescriptionReason?: string } = {
      missingPrescriptionReason: OTC_REASON,
    }
  ) =>
    inOrg(STAFF, (db) =>
      caller(db, STAFF).shopDecide({ branchId, requestId, decision: 'ACCEPT', ...evidence })
    );
  const holds = (orderId: string) =>
    inOrg(STAFF, async (db) => {
      await bindBranch(db);
      return db.pharmacyRestockReservation.count({
        where: { status: 'RESERVED', interest: { orderLine: { orderId } } },
      });
    });

  it('keeps a shop request pending without placing an order or reserving stock when the reason is missing', async () => {
    const request = await setup({ last: true });
    const snapshot = () =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        return {
          request: await db.pharmacyShopOrder.findFirstOrThrow({ where: { id: request.id } }),
          orders: await db.pharmacyCustomerOrder.count({ where: { branchId } }),
          holds: await db.pharmacyRestockReservation.count({ where: { branchId } }),
        };
      });
    const before = await snapshot();
    expect(before.request).toMatchObject({ status: 'PENDING', orderId: null });
    for (const evidence of [{}, { reviewedImage: hash }]) {
      await expect(decide(request.id, evidence)).rejects.toMatchObject({
        code: 'BAD_REQUEST',
        message: 'PRESCRIPTION_REASON_REQUIRED',
      });
    }
    expect(await snapshot()).toEqual(before);
    const orderId = (await decide(request.id)).orderId!;
    expect(await holds(orderId)).toBe(1);
    await transition(orderId, 'cancel');
  });

  it('shows the shopper the pickup status without exposing the staff order', async () => {
    const { recentOrders } = await import('./store/checkout/orders');
    const request = await setup();
    const orderId = (await decide(request.id)).orderId!;
    const track = () =>
      deps.scoped.withTenantDb(ORG, async (db) => {
        await bindBranch(db);
        expect(await db.pharmacyCustomerOrder.findFirst({ where: { id: orderId } })).toBeNull();
        const rows = await recentOrders(db, { organizationId: ORG, branchId }, request.customerId);
        return rows.find((row) => row.id === request.id);
      });
    expect(await track()).toMatchObject({ status: 'ACCEPTED' });
    await transition(orderId, 'pack');
    expect(await track()).toMatchObject({ status: 'PACKING' });
    await transition(orderId, 'ready');
    const ready = await track();
    expect(ready).toMatchObject({ status: 'READY_FOR_COLLECTION' });
    expect(Object.keys(ready!).sort()).toEqual([
      'createdAt',
      'fulfillment',
      'id',
      'prescriptionNeeded',
      'status',
      'totalMinor',
    ]);
  });

  it('reserves once on acceptance, honors the branch price at Counter and refuses other tenders', async () => {
    const request = await setup({ override: true });
    expect(request.orderId).toBeNull();
    const evidence = { missingPrescriptionReason: `  ${OTC_REASON}  ` };
    const results = await Promise.all([decide(request.id, evidence), decide(request.id, evidence)]);
    const orderId = results[0]!.orderId!;
    expect(results[1]!.orderId).toBe(orderId);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    await decide(request.id, { missingPrescriptionReason: 'Replacement reason' });
    await inOrg(STAFF, async (db) => {
      await bindBranch(db);
      expect(
        await db.pharmacyCustomerOrderEvent.findMany({ where: { orderId, kind: 'ACCEPTED' } })
      ).toMatchObject([{ actorUserId: STAFF, detail: { missingPrescriptionReason: OTC_REASON } }]);
    });
    expect(await holds(orderId)).toBe(1);
    await transition(orderId, 'pack');
    await transition(orderId, 'ready');
    const { saleId } = await inOrg(STAFF, (db) =>
      deps.ordering.startCustomerOrderCheckout(db, scope, orderId)
    );
    expect(await holds(orderId)).toBe(0);
    await expect(
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        expect(await db.pharmacySaleLine.findMany({ where: { saleId } })).toMatchObject([
          { grossMinor: 350 },
        ]);
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
        return deps.settlement.applyPharmacyTender(db, scope, {
          saleId,
          businessDate,
          deviceId: DEVICE,
          type: 'CARD',
          amountMinor: 350,
          idempotencyKey: request.id,
        });
      })
    ).rejects.toThrow('SHOP_CASH_REQUIRED');
    await expect(
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const { redeemSalePoints } = await import('./customer-loyalty');
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
        return redeemSalePoints(db, scope, {
          saleId,
          businessDate,
          deviceId,
          points: 1,
          idempotencyKey: request.id,
        });
      })
    ).rejects.toThrow('SHOP_CASH_REQUIRED');
    const cash = (amountMinor: number) =>
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
        return deps.settlement.applyPharmacyTender(db, scope, {
          saleId,
          deviceId,
          businessDate,
          type: 'CASH',
          amountMinor,
          cashReceivedMinor: amountMinor,
          idempotencyKey: request.id,
        });
      });
    await expect(cash(349)).rejects.toThrow('SHOP_CASH_REQUIRED');
    await expect(cash(350)).resolves.toMatchObject({ settled: true });
    await expect(
      inOrg(STAFF, (db) => deps.ordering.completeCustomerOrder(db, scope, orderId))
    ).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('dispatches with one linked sale, reconciles only independently received cash and completes once', async () => {
    const request = await setup({ delivery: true });
    const orderId = (await decide(request.id)).orderId!;
    await transition(orderId, 'pack');
    await transition(orderId, 'dispatch', { runnerUserId: RUNNER });
    const saleId = (
      await inOrg(STAFF, (db) => deps.ordering.startCustomerOrderCheckout(db, scope, orderId))
    ).saleId;
    await expect(
      inOrg(STAFF, async (db) => {
        await bindBranch(db);
        const businessDate = await deps.clock.currentPharmacyBusinessDate(db, scope);
        return deps.settlement.applyPharmacyTender(db, scope, {
          saleId,
          deviceId,
          businessDate,
          type: 'CASH',
          amountMinor: 500,
          idempotencyKey: request.id,
        });
      })
    ).rejects.toThrow('SHOP_CASH_REQUIRED');
    const evidence = (actor: string, action: 'COLLECT' | 'REMIT') =>
      inOrg(actor, (db) =>
        caller(db, actor).deliveryCommand({
          orderId,
          branchId,
          action,
          reference: 'Synthetic receipt',
          requestKey: action,
          deviceId,
          amountMinor: 500,
        })
      );
    await evidence(RUNNER, 'COLLECT');
    await expect(evidence(RUNNER, 'REMIT')).rejects.toThrow('INDEPENDENT_RECEIVER_REQUIRED');
    await expect(
      inOrg(STAFF, (db) => deps.ordering.completeCustomerOrder(db, scope, orderId))
    ).rejects.toThrow('SALE_NOT_COMPLETED');
    await expect(evidence(STAFF, 'REMIT')).resolves.toMatchObject({ replayed: false });
    await expect(evidence(STAFF, 'REMIT')).resolves.toMatchObject({ replayed: true });
    await expect(
      inOrg(STAFF, (db) => deps.ordering.completeCustomerOrder(db, scope, orderId))
    ).resolves.toMatchObject({ status: 'COMPLETED' });
  });

  it('expires a held shop order and refuses duplicate releases', async () => {
    const request = await setup();
    const orderId = (await decide(request.id)).orderId!;
    await expect(transition(orderId, 'expire')).rejects.toThrow('INVALID_STATE');
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(Date.now() + HOLD_PASSED_MS);
    await transition(orderId, 'expire');
    await expect(transition(orderId, 'expire')).rejects.toThrow('INVALID_STATE');
    expect(await holds(orderId)).toBe(0);
  });

  it('does not offer the last sealed pack while a desk order holds it, even with loose stock', async () => {
    const request = await setup({ oneSealed: true });
    const { shopLinesSchema } = await import('./store/checkout/quote');
    const { medicineId, presentationId, packLevelId } = shopLinesSchema.parse(request.lines)[0]!;
    const legacy = await place({
      ...orderInput(request.id),
      lines: [{ medicineId, presentationId, packLevelId, saleUnit: 'PACK', quantity: 1 }],
    });
    expect(await holds(legacy!.id)).toBe(1);
    await expect(decide(request.id)).rejects.toThrow('ITEM_NOT_ORDERABLE');
    await transition(legacy!.id, 'cancel');
    const id = (await decide(request.id)).orderId!;
    expect(await holds(id)).toBe(1);
    await transition(id, 'cancel');
  });

  it('serializes last-pack contention and frees the winning hold when cancelled', async () => {
    const request = await setup({ last: true });
    const rival = await inOrg(STAFF, (db) =>
      db.pharmacyShopOrder.create({
        data: { ...request, id: undefined, clientRequestKey: request.id, lines: request.lines! },
      })
    );
    const results = await Promise.allSettled([decide(request.id), decide(rival.id)]);
    const winner = results.find((r) => r.status === 'fulfilled');
    expect(results.filter((r) => r.status === 'rejected')).toHaveLength(1);
    const id = winner!.value.orderId!;
    expect(await holds(id)).toBe(1);
    await transition(id, 'cancel');
    expect(await holds(id)).toBe(0);
    expect(await decide(results[0]?.status === 'rejected' ? request.id : rival.id)).toMatchObject({
      status: 'ACCEPTED',
    });
  });

  it('refuses cross-branch reads, stale quotes and rejected requests', async () => {
    const request = await setup();
    await expect(
      inOrg(OTHER_RUNNER, (db) => caller(db, OTHER_RUNNER).shopQueue({ branchId }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      inOrg(STAFF, (db) => caller(db, STAFF, { support: 'context' }).shopQueue({ branchId }))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await inOrg(STAFF, (db) =>
      db.pharmacyShop.update({
        where: { organizationId: ORG },
        data: { revision: { increment: 1 } },
      })
    );
    await expect(decide(request.id)).rejects.toThrow('QUOTE_CHANGED');
    await inOrg(STAFF, (db) =>
      caller(db, STAFF).shopDecide({ branchId, requestId: request.id, decision: 'REJECT' })
    );
    await expect(decide(request.id)).rejects.toThrow('INVALID_STATE');
  });

  it.each([false, true])(
    'requires a reviewed private image, independent witness and one fill before delivery (non-controlled %s)',
    async (nonControlled) => {
      const request = await setup({ regulated: true, delivery: true, nonControlled });
      const customer = await inOrg(STAFF, (db) =>
        db.pharmacyCustomer.findFirstOrThrow({ where: { id: customerId } })
      );
      const storage = await import('./prescription-files');
      const image = vi.spyOn(storage, 'loadPrescriptionFile').mockResolvedValue({
        organizationId: ORG,
        uploadedByUserId: `shop:${customer.id}`,
        patientId: customer.patientId,
        contentType: 'image/png',
        dataBase64: 'AA==',
        sha256: hash,
        bytes: Buffer.from([0]),
        version: 1,
        id: 'synthetic',
      });
      try {
        await expect(
          inOrg(NO_ORDERS, (db) =>
            caller(db, NO_ORDERS).shopPrescription({ branchId, requestId: request.id })
          )
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(image).not.toHaveBeenCalled();
        await expect(decide(request.id, {})).rejects.toThrow('PRESCRIPTION_REQUIRED');
        await expect(decide(request.id, { missingPrescriptionReason: OTC_REASON })).rejects.toThrow(
          'PRESCRIPTION_REQUIRED'
        );
        await expect(
          decide(request.id, {
            reviewedImage: 'f'.repeat(64),
            missingPrescriptionReason: OTC_REASON,
          })
        ).rejects.toThrow('PRESCRIPTION_REQUIRED');
        const review = await inOrg(STAFF, (db) =>
          caller(db, STAFF).shopPrescription({ branchId, requestId: request.id })
        );
        const orderId = (await decide(request.id, { reviewedImage: review.sha256 })).orderId!;
        await transition(orderId, 'pack');
        await expect(transition(orderId, 'dispatch', { runnerUserId: RUNNER })).rejects.toThrow(
          'PRESCRIPTION_REQUIRED'
        );
        expect(await holds(orderId)).toBe(1);
        const refs = await inOrg(STAFF, async (db) => {
          await bindBranch(db);
          const { writePatientConsent } = await import('./consent-writer');
          await db.pharmacyPatient.update({
            where: { id: customer.patientId },
            data: { cnic: '3111111111111' },
          });
          await writePatientConsent(db, ORG, STAFF, {
            patientId: customer.patientId,
            channel: 'IN_PERSON',
            purpose: 'DISPENSING',
            granted: true,
          });
          const line = await db.pharmacyCustomerOrderLine.findFirstOrThrow({ where: { orderId } });
          const doctor = await db.pharmacyPrescriber.create({
            data: { organizationId: ORG, name: 'Synthetic', registrationNumber: orderId },
          });
          const rx = await db.prescription.create({
            data: {
              organizationId: ORG,
              patientId: customer.patientId,
              capturedByUserId: STAFF,
              prescriberId: doctor.id,
              sourceKind: 'PAPER_IMAGE',
              sourceFileRef: file,
              validFrom: new Date('2020-01-01'),
              validUntil: new Date('2099-01-01'),
              lines: {
                create: {
                  medicineId: line.medicineId,
                  presentationId: line.presentationId,
                  lineNumber: 1,
                  authorizedCanonicalUnits: 10,
                  directions: 'Synthetic',
                },
              },
            },
            include: { lines: true },
          });
          return [{ orderLineId: line.id, prescriptionLineId: rx.lines[0]!.id }];
        });
        const dispense = (witness?: string) =>
          inOrg(STAFF, (db) =>
            caller(db, STAFF).shopDispense({
              orderId,
              branchId,
              runnerUserId: RUNNER,
              references: refs,
              patientAddress: 'Synthetic street',
              rxSerialWritten: true,
              witness: witness ? { staffProfileId: profiles.get(witness)!, pin: PIN } : undefined,
            })
          );
        await expect(dispense()).rejects.toThrow('WITNESS_REQUIRED');
        await expect(dispense(STAFF)).rejects.toThrow('WITNESS_REQUIRED');
        const result = await dispense(MANAGER);
        expect(
          await inOrg(STAFF, (db) => deps.ordering.startCustomerOrderCheckout(db, scope, orderId))
        ).toMatchObject({ saleId: result.saleId, replayed: true });
        await inOrg(STAFF, async (db) => {
          await bindBranch(db);
          const where = { prescriptionLineId: refs[0]!.prescriptionLineId };
          expect(await db.prescriptionFill.count({ where })).toBe(1);
          expect(await db.pharmacyControlledRegisterEntry.findMany({ where })).toMatchObject(
            nonControlled
              ? []
              : [{ entryKind: 'SALE', witnessedByUserId: MANAGER, recordedByUserId: STAFF }]
          );
        });
        const sales = await import('./sales');
        await expect(
          inOrg(STAFF, async (db) => {
            await bindBranch(db);
            return sales.changeSaleStatus(
              db,
              scope,
              result.saleId!,
              'void',
              { kind: 'COUNTER', actorIsManager: true },
              'Synthetic'
            );
          })
        ).rejects.toThrow('LINE_ON_ORDER_BILL');
        await inOrg(RUNNER, (db) =>
          caller(db, RUNNER).deliveryCommand({
            orderId,
            branchId,
            action: 'REFUSED',
            requestKey: 'refused',
            reference: 'Synthetic refusal',
          })
        );
        const returnOrder = (witness: boolean) =>
          inOrg(STAFF, (db) =>
            caller(db, STAFF).deliveryCommand({
              orderId,
              branchId,
              action: 'PHYSICAL_RETURN',
              requestKey: 'return',
              reference: 'Checked returned pack',
              controlledWitness: witness
                ? { staffProfileId: profiles.get(MANAGER)!, pin: PIN }
                : undefined,
            })
          );
        if (!nonControlled) await expect(returnOrder(false)).rejects.toThrow();
        await expect(returnOrder(!nonControlled)).resolves.toMatchObject({ replayed: false });
        await expect(returnOrder(false)).resolves.toMatchObject({ replayed: true });
        await inOrg(STAFF, async (db) => {
          await bindBranch(db);
          expect(
            await db.pharmacyCustomerOrder.findFirst({ where: { id: orderId } })
          ).toMatchObject({
            status: 'RETURNED',
          });
          expect(
            await db.prescriptionFill.findFirst({
              where: { prescriptionLineId: refs[0]!.prescriptionLineId },
            })
          ).toMatchObject({ reversedAt: expect.any(Date) });
        });
      } finally {
        image.mockRestore();
      }
    }
  );
});
