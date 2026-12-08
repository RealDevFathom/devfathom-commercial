import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { seedPharmacyRegulatoryProfile } from '@/lib/test-support/pharmacy-regulatory';
import type { TRPCContext } from '@/server/trpc';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) {
  const url = new URL(databaseUrl);
  if (
    !['postgres:', 'postgresql:'].includes(url.protocol) ||
    !/(?:^|[_-])(test|e2e|tmp|disposable)(?:[_-]|$)/i.test(
      decodeURIComponent(url.pathname.slice(1))
    ) ||
    [...url.searchParams.keys()].some((key) =>
      /^(host|hostaddr|port|db|dbname|database)$/i.test(key)
    )
  )
    throw new Error('D16 needs a dedicated disposable TEST_DATABASE_URL.');
  process.env.DATABASE_URL = databaseUrl;
}

type Router = typeof import('@/server/routers/pharmacy-ordering').pharmacyOrderingRouter;
type Caller = ReturnType<ReturnType<typeof mount>['createCaller']>['pharmacyOrdering'];
function mount(router: typeof import('@/server/trpc').router, pharmacyOrdering: Router) {
  return router({ pharmacyOrdering });
}

let app: ReturnType<typeof mount>;
let ordering: Router;
let tenancy: typeof import('@/lib/tenancy/scoped-db');
let trpc: typeof import('@/server/trpc');
let database: typeof import('@/lib/db').db;
let seedDepartments: typeof import('@/lib/test-support/departments').seedDepartments;
let receiveLot: typeof import('@/lib/pharmacy/stock-ledger').receiveLot;

const suffix = randomUUID().slice(0, 8);
const id = (label: string) => `d16-${label}-${suffix}`;
const tenant = id('tenant');
const other = id('other');
const north = id('north');
const south = id('south');
const west = id('west');
const orders = ['pharmacy:orders'];
const allGrants = [...orders, 'pharmacy:dispense', 'pharmacy:counter'];
const actors = {
  north: { user: id('north-user'), org: tenant, branch: north, grants: allGrants },
  south: { user: id('south-user'), org: tenant, branch: south, grants: allGrants },
  foreign: { user: id('foreign-user'), org: other, branch: west, grants: allGrants },
  member: { user: id('member-user'), org: tenant, branch: north, grants: [] },
  clerk: { user: id('clerk-user'), org: tenant, branch: north, grants: orders },
};
type Actor = (typeof actors)[keyof typeof actors];
const customer = (actor: Actor) => `${actor.user}-customer`;
const orderId = (actor: Actor) => `${actor.user}-order`;
const subscriptionId = id('subscription');
const cycleId = id('cycle');
const requestId = id('request');
const item = {
  medicineId: id('item'),
  presentationId: id('presentation'),
  packLevelId: id('pack'),
};
const dueAt = new Date(Date.now() - 86_400_000);

async function setup() {
  if (!databaseUrl) return;
  ({ db: database } = await import('@/lib/db'));
  tenancy = await import('@/lib/tenancy/scoped-db');
  trpc = await import('@/server/trpc');
  ({ pharmacyOrderingRouter: ordering } = await import('@/server/routers/pharmacy-ordering'));
  ({ seedDepartments } = await import('@/lib/test-support/departments'));
  ({ receiveLot } = await import('@/lib/pharmacy/stock-ledger'));
  app = mount(trpc.router, ordering);
  const { assertRlsEnforcingRole } = await import('@/lib/testing/rls-role-guard');
  await assertRlsEnforcingRole(tenancy.withPlatformDb);
  await tenancy.withPlatformDb(async (db) => {
    const [role] = await db.$queryRaw<
      { version: number; owner: string; runtime: string; ownerElevated: boolean }[]
    >`
      SELECT current_setting('server_version_num')::int AS version, o.rolname AS owner,
        current_user AS runtime, (o.rolsuper OR o.rolbypassrls) AS "ownerElevated"
      FROM pg_database d JOIN pg_roles o ON o.oid = d.datdba WHERE d.datname = current_database()
    `;
    expect(Math.floor(role!.version / 10000)).toBe(16);
    expect(role!.owner).not.toBe(role!.runtime);
    expect(role!.ownerElevated).toBe(false);
  });
}

const teardown = () => database?.$disconnect();

async function asActor<T>(
  db: ScopedDb,
  actor: Actor,
  run: (db: ScopedDb) => Promise<T>,
  branch = ''
) {
  await db.$executeRawUnsafe('SAVEPOINT d16_request');
  try {
    await db.$queryRaw`
      SELECT set_config('app.current_organization_id', ${actor.org}, true),
             set_config('app.is_platform_admin', 'false', true),
             set_config('app.current_user_id', ${actor.user}, true),
             set_config('app.current_branch_id', ${branch}, true)
    `;
    const result = await run(db);
    await db.$queryRaw`
      SELECT set_config('app.current_organization_id', '', true),
             set_config('app.is_platform_admin', 'true', true),
             set_config('app.current_user_id', '', true),
             set_config('app.current_branch_id', '', true)
    `;
    await db.$executeRawUnsafe('RELEASE SAVEPOINT d16_request');
    return result;
  } catch (error) {
    await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d16_request');
    await db.$executeRawUnsafe('RELEASE SAVEPOINT d16_request');
    throw error;
  }
}

function caller(db: ScopedDb, actor: Actor, isSupport = false) {
  const ctx = {
    db,
    entitlements: {
      organizationId: actor.org,
      enabledModules: ['pharmacy-counter', 'pharmacy-dispensing'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 4,
    },
    session: {
      expires: new Date(Date.now() + 60_000).toISOString(),
      user: {
        id: actor.user,
        name: actor.user,
        email: `${actor.user}@example.test`,
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: actor.org,
        organizationSlug: actor.org,
        organizationStatus: 'ACTIVE',
        title: 'Synthetic',
      },
    },
    organization: {
      id: actor.org,
      slug: actor.org,
      displayName: actor.org,
      legalName: actor.org,
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      vertical: 'PHARMACY',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 10,
      isDemo: false,
    },
    support: isSupport
      ? {
          supportSessionId: id('support'),
          platformUserId: id('operator'),
          tenantUserId: actor.user,
          tenantUserRole: 'EMPLOYEE',
          organizationId: actor.org,
          expiresAt: new Date(Date.now() + 60_000),
          reason: 'D16 synthetic support session',
        }
      : null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } satisfies TRPCContext;
  return app.createCaller(ctx).pharmacyOrdering;
}

const call = <T>(db: ScopedDb, actor: Actor, run: (api: Caller) => Promise<T>) =>
  asActor(db, actor, (tx) => run(caller(tx, actor)));

async function seed(db: ScopedDb, stocked: boolean) {
  await db.organization.createMany({
    data: [tenant, other].map((org) => ({
      id: org,
      slug: org,
      legalName: org,
      displayName: org,
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      timezone: 'UTC',
      requireApprovalAuthenticator: false,
    })),
  });
  for (const actor of [actors.north, actors.foreign]) {
    await asActor(db, actor, async (tx) => {
      await seedDepartments(tx, [actor.org], ['LEADERSHIP']);
      await tx.pharmacyBranch.createMany({
        data: (actor.org === tenant ? [north, south] : [west]).map((branch) => ({
          id: branch,
          code: branch,
          name: branch,
          addressLine: '1 Synthetic Way',
          city: 'Fixture City',
          provinceCode: 'PB',
        })),
      });
      for (const member of Object.values(actors).filter((entry) => entry.org === actor.org)) {
        await tx.organizationRole.create({
          data: {
            id: member.user,
            key: member.user,
            name: member.user,
            permissions: {
              create: member.grants.map((capability) => ({ capability, effect: 'ALLOW' })),
            },
          },
        });
        await tx.user.create({
          data: {
            id: member.user,
            name: member.user,
            email: `${member.user}@example.test`,
            department: 'LEADERSHIP',
            title: 'Synthetic',
            role: 'EMPLOYEE',
            status: 'ACTIVE',
            organizationRoleId: member.user,
          },
        });
        await tx.pharmacyBranchAssignment.create({
          data: { userId: member.user, branchId: member.branch },
        });
        const patient = await tx.pharmacyPatient.create({ data: { displayName: member.user } });
        await tx.pharmacyCustomer.create({
          data: {
            id: customer(member),
            displayName: member.user,
            patientId: patient.id,
            userId: member.user,
          },
        });
      }
    });
    for (const member of [actors.north, actors.south, actors.foreign].filter(
      (entry) => entry.org === actor.org
    )) {
      await asActor(
        db,
        member,
        (tx) =>
          tx.pharmacyCustomerOrder.create({
            data: {
              id: orderId(member),
              branchId: member.branch,
              customerId: customer(member),
              placedByUserId: member.user,
              fulfillment: 'COLLECT',
              intendedPaymentMethod: 'CASH',
              reservationExpiresAt: new Date(Date.now() + 3_600_000),
            },
          }),
        member.branch
      );
    }
  }

  if (stocked) {
    await seedPharmacyRegulatoryProfile(
      (run) => run(db),
      (run) => asActor(db, actors.north, run, north),
      north
    );
  }

  await asActor(
    db,
    actors.north,
    async (tx) => {
      await tx.medicine.create({
        data: {
          id: item.medicineId,
          productName: 'D16 Synthetic Pack',
          productFamily: 'PHARMACEUTICAL',
          saleable: true,
          otc: true,
          presentations: { create: { id: item.presentationId, presentation: 'D16 units' } },
        },
      });
      await tx.packLevel.create({
        data: {
          id: item.packLevelId,
          presentationId: item.presentationId,
          versionGroupId: item.packLevelId,
          version: 1,
          level: 'STRIP',
          unitsPerParent: 10,
          effectiveFrom: new Date('2025-01-01'),
        },
      });
      await tx.pharmacyRefillSubscription.create({
        data: {
          id: subscriptionId,
          branchId: north,
          customerId: customer(actors.north),
          ...item,
          packsPerCycle: 1,
          cycleDays: 30,
          reminderLeadDays: 3,
          fulfillment: 'COLLECT',
          paymentMode: 'PREPAY',
          nextDueAt: dueAt,
          createdByUserId: actors.north.user,
        },
      });
      await tx.pharmacyRefillSubscriptionCycle.create({
        data: {
          id: cycleId,
          branchId: north,
          subscriptionId,
          dueAt: new Date(dueAt.getTime() - 30 * 86_400_000),
          canonicalUnits: 10,
          requiresPharmacist: false,
          status: 'RESERVED',
          openedByUserId: actors.north.user,
        },
      });
      await tx.pharmacyCustomerPortalRequest.create({
        data: {
          id: requestId,
          branchId: north,
          customerId: customer(actors.north),
          kind: 'RX_ORDER',
          prescriptionFileRef: 'synthetic:d16',
        },
      });
      if (!stocked) return;
      const location = await tx.pharmacyStockLocation.create({
        data: { branchId: north, name: 'Synthetic Store', code: id('store'), kind: 'STORE' },
      });
      const expiresAt = new Date('2099-12-31');
      const batch = await tx.pharmacyManufacturingBatch.create({
        data: {
          medicineId: item.medicineId,
          batchNumber: id('batch'),
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      await receiveLot(
        tx,
        { organizationId: tenant, branchId: north, actorId: actors.north.user },
        {
          manufacturingBatchId: batch.id,
          packLevelId: item.packLevelId,
          stockLocationId: location.id,
          unitsPerPack: 10,
          supplierName: 'Synthetic Supplier',
          supplierInvoiceRef: id('invoice'),
          unitCostMinor: 100,
          printedMrpMinor: 2500,
          receivedExpiresAt: expiresAt,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 100,
          idempotencyKey: id('receipt'),
          receivedAt: new Date(),
        }
      );
    },
    north
  );
}

async function fixtures(run: (db: ScopedDb) => Promise<void>, stocked = false) {
  const rollback = new Error('D16 fixture rollback');
  try {
    await tenancy.withPlatformDb(
      async (db) => {
        await seed(db, stocked);
        await run(db);
        // Roll back even successful cases, including append-only rows.
        throw rollback;
      },
      { timeout: 60_000 }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function snapshot(db: ScopedDb, actor: Actor) {
  return asActor(
    db,
    actor,
    async (tx) => {
      const byId = { orderBy: { id: 'asc' as const } };
      return {
        orders: await tx.pharmacyCustomerOrder.findMany(byId),
        events: await tx.pharmacyCustomerOrderEvent.findMany(byId),
        lines: await tx.pharmacyCustomerOrderLine.findMany(byId),
        evidence: await tx.pharmacyOrderDeliveryEvidence.findMany(byId),
        subscriptions: await tx.pharmacyRefillSubscription.findMany(byId),
        cycles: await tx.pharmacyRefillSubscriptionCycle.findMany(byId),
        requests: await tx.pharmacyCustomerPortalRequest.findMany(byId),
        links: await tx.pharmacyCustomerPortalLink.findMany(byId),
        sales: await tx.pharmacySale.findMany(byId),
        saleLines: await tx.pharmacySaleLine.findMany(byId),
        holds: await tx.pharmacyRestockReservation.findMany(byId),
        khata: await tx.pharmacyKhataEvent.findMany(byId),
        bookkeeping: await tx.pharmacyBookkeepingTransaction.findMany(byId),
        approvalAudit: await tx.auditLog.findMany({
          ...byId,
          where: { action: 'pharmacy.refillCycle.pharmacistApproval' },
        }),
      };
    },
    actor.branch
  );
}

const profile = id('pharmacist-profile');
const prescriptionLine = id('prescription-line');
const fixturePin = '271816';

async function prepareApproval(tx: ScopedDb) {
  const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
  await tx.restaurantStaffProfile.create({
    data: { id: profile, userId: actors.north.user, displayName: 'D16 pharmacist' },
  });
  await tx.restaurantOperatorCredential.create({
    data: {
      staffProfileId: profile,
      type: 'PIN',
      credentialHash: await hashOperatorCredential('PIN', fixturePin),
    },
  });
  const customerRecord = await tx.pharmacyCustomer.findUniqueOrThrow({
    where: { id: customer(actors.north) },
  });
  const prescriber = await tx.pharmacyPrescriber.create({
    data: { name: 'D16 synthetic prescriber', registrationNumber: id('prescriber') },
  });
  await tx.prescription.create({
    data: {
      patientId: customerRecord.patientId,
      prescriberId: prescriber.id,
      sourceKind: 'PAPER_IMAGE',
      sourceFileRef: 'synthetic:d16-prescription',
      validFrom: new Date('2025-01-01'),
      validUntil: new Date('2099-12-31'),
      authorizedRepeats: 10,
      capturedByUserId: actors.north.user,
      lines: {
        create: {
          id: prescriptionLine,
          lineNumber: 1,
          medicineId: item.medicineId,
          presentationId: item.presentationId,
          authorizedCanonicalUnits: 1000,
          directions: 'Synthetic directions',
        },
      },
    },
  });
  await tx.medicine.update({ where: { id: item.medicineId }, data: { rx: true, otc: false } });
  await tx.pharmacyRefillSubscriptionCycle.update({
    where: { id: cycleId },
    data: { requiresPharmacist: true, status: 'AWAITING_PHARMACIST' },
  });
}

/** Keep real credential reads in the rollback fixture instead of committing the fixture. */
async function withFixtureCredentials<T>(tx: ScopedDb, run: () => Promise<T>): Promise<T> {
  const credentialTransaction = vi
    .spyOn(tenancy, 'withTenantDb')
    .mockImplementation(async (org, verify, options) => {
      expect(org).toBe(tenant);
      expect(options?.userId).toBe(actors.north.user);
      return verify(tx);
    });
  try {
    return await run();
  } finally {
    credentialTransaction.mockRestore();
  }
}

const order = { branchId: north, orderId: orderId(actors.north) };
const subscription = { branchId: north, subscriptionId };
const cycle = { branchId: north, cycleId };
const request = { branchId: north, requestId };
const branch = { branchId: north };
const person = { ...branch, customerId: customer(actors.north) };
const placement = {
  ...person,
  clientRequestKey: 'd16-place-retry-0001',
  fulfillment: 'COLLECT',
  intendedPaymentMethod: 'CASH',
  lines: [{ ...item, saleUnit: 'PACK', quantity: 1 }],
} as const;
const create = {
  ...person,
  ...item,
  packsPerCycle: 1,
  fulfillment: 'COLLECT',
  paymentMode: 'PREPAY',
  firstDueAt: dueAt,
} as const;

export {
  actors,
  asActor,
  branch,
  call,
  caller,
  create,
  customer,
  cycle,
  cycleId,
  databaseUrl,
  fixtures,
  fixturePin,
  prepareApproval,
  prescriptionLine,
  profile,
  withFixtureCredentials,
  id,
  item,
  north,
  order,
  orderId,
  ordering,
  person,
  placement,
  request,
  setup,
  snapshot,
  south,
  subscription,
  teardown,
  tenant,
  trpc,
  west,
};
export type { Actor, Caller };
