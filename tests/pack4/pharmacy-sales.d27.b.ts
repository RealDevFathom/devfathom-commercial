import { currentPharmacyBusinessDate } from '@/lib/pharmacy/business-day-clock';
import { receiveLot } from '@/lib/pharmacy/stock-ledger';
import { hashOperatorCredential } from '@/lib/restaurant/operator-credentials';
import { randomUUID } from 'node:crypto';
import { expect } from 'vitest';
import { TRPCError } from '@trpc/server';
import { seedPharmacyRegulatoryProfile } from '@/lib/test-support/pharmacy-regulatory';
import { seedDepartments } from '@/lib/test-support/departments';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import { withPlatformDb, withOrganizationDefaults, type ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacySalesRouter } from '@/server/routers/pharmacy-sales';
import { router, type TRPCContext } from '@/server/trpc';
import { refusalReasonOf } from '@/server/refusal-reason';
import { salesInputs, type Procedure } from './pharmacy-sales.d27.a';

export const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) {
  // These tests write synthetic rows: refuse any database that is not a disposable test one.
  const name = decodeURIComponent(new URL(databaseUrl).pathname.slice(1));
  if (!/(^|[^a-z0-9])(test|e2e|tmp|disposable)([^a-z0-9]|$)/i.test(name))
    throw new Error('D27 refuses to run against a database not named as a test database');
  process.env.DATABASE_URL = databaseUrl;
}
const tag = 'd27_' + randomUUID();
export const org = tag + '_a';
export const other = tag + '_b';
export const home = org + '_main';
export const sibling = org + '_sibling';
export const foreign = other + '_main';
export const missing = tag + '_absent';
export const staff = org + '_staff';
export const noRights = org + '_none';
export const owner = org + '_owner';
export const otherStaff = other + '_staff';
export const requestId = randomUUID();
export const mounted = router({ pharmacySales: pharmacySalesRouter });
const capabilities = [
  'pharmacy:counter',
  'pharmacy:manage',
  'pharmacy:shift-close',
  'pharmacy:dispense',
  'reports:financial',
  'admin:access',
];

export async function verifyRoles() {
  await assertRlsEnforcingRole(withPlatformDb);
  await withPlatformDb(async (db) => {
    const [posture] = await db.$queryRaw<
      {
        pg16: boolean;
        ownerRestricted: boolean;
        distinctRoles: boolean;
        runtimeOwnsSales: boolean;
      }[]
    >`
      SELECT current_setting('server_version_num')::int / 10000 = 16 AS pg16,
             NOT (r.rolsuper OR r.rolbypassrls) AS "ownerRestricted",
             r.rolname <> current_user AS "distinctRoles",
             pg_get_userbyid(c.relowner) = current_user AS "runtimeOwnsSales"
        FROM pg_database d JOIN pg_roles r ON r.oid = d.datdba
        CROSS JOIN pg_class c
       WHERE d.datname = current_database() AND c.oid = 'pharmacy_sales'::regclass`;
    expect(posture).toEqual({
      pg16: true,
      ownerRestricted: true,
      distinctRoles: true,
      runtimeOwnsSales: false,
    });
  });
}
async function seed(db: ScopedDb, regulated: boolean) {
  for (const organizationId of [org, other]) {
    await db.$executeRaw`INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
        VALUES (${organizationId}, ${organizationId}, 'D27 synthetic', 'D27 synthetic', 'PHARMACY','ACTIVE','SHARED',now(),now())`;
    await withOrganizationDefaults(db, organizationId, async (tx) => {
      await seedDepartments(tx, [organizationId], ['LEADERSHIP']);
      const users = organizationId === org ? [staff, noRights, owner] : [otherStaff];
      for (const id of users) {
        await tx.user.create({
          data: {
            id,
            name: id,
            email: id + '@example.invalid',
            department: 'LEADERSHIP',
            title: 'Synthetic operator',
            role: id === owner ? 'ADMIN' : 'EMPLOYEE',
          },
        });
        await tx.userPermissionOverride.createMany({
          data: (id === owner ? [...capabilities, '*'] : capabilities).map((capability) => ({
            userId: id,
            capability,
            effect: id === noRights ? 'DENY' : 'ALLOW',
            reason: 'D27 synthetic',
          })),
        });
      }
      for (const id of organizationId === org ? [home, sibling] : [foreign]) {
        await tx.pharmacyBranch.create({
          data: {
            id,
            code: id,
            name: id,
            addressLine: 'Synthetic road',
            city: 'Test city',
            provinceCode: 'PB',
          },
        });
        await tx.pharmacySale.create({
          data: { id: id + '_sale', branchId: id, createdByUserId: users[0]! },
        });
      }
      await tx.pharmacyBranchAssignment.createMany({
        data: users.map((userId) => ({
          userId,
          branchId: organizationId === org ? home : foreign,
        })),
      });
      await tx.pharmacyCounterKeymapPreference.create({
        data: { userId: users[0]!, preset: 'devfathom', overrides: {} },
      });
    });
  }
  if (regulated)
    await seedPharmacyRegulatoryProfile(
      (work) => work(db),
      (work) => withOrganizationDefaults(db, org, work),
      home
    );
}

export type Caller = ReturnType<typeof mounted.createCaller>['pharmacySales'];
export function caller(db: ScopedDb, userId: string, support = false): Caller {
  const organizationId = userId === otherStaff ? other : org;
  return mounted.createCaller({
    db,
    session: {
      expires: '2099-01-01',
      user: {
        id: userId,
        name: userId,
        organizationSlug: organizationId,
        organizationStatus: 'ACTIVE',
        email: userId + '@example.invalid',
        title: 'Synthetic operator',
        organizationId,
        role: userId === owner ? 'ADMIN' : 'EMPLOYEE',
        status: 'ACTIVE',
        department: 'LEADERSHIP',
        isSupportSession: support,
      },
    },
    organization: {
      id: organizationId,
      slug: organizationId,
      displayName: 'D27',
      legalName: 'D27',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 10,
      isDemo: false,
      vertical: 'PHARMACY',
    },
    entitlements: {
      vertical: 'PHARMACY',
      organizationId,
      enabledModules: [
        'pharmacy-core',
        'pharmacy-counter',
        'pharmacy-crm',
        'pharmacy-reports',
        'pharmacy-inventory',
        'pharmacy-dispensing',
      ],
      modules: [],
      limits: {},
      activeSeats: 3,
      seatLimit: 10,
    },
    support: support
      ? {
          organizationId,
          tenantUserId: userId,
          tenantUserRole: 'ADMIN',
          supportSessionId: tag,
          platformUserId: tag + '_operator',
          expiresAt: new Date('2099-01-01'),
          reason: 'Synthetic exercise',
        }
      : null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  } satisfies TRPCContext).pharmacySales;
}
export function call(
  api: Caller,
  name: Procedure,
  branchId: string,
  recordId = branchId + '_sale'
) {
  const input = salesInputs(branchId, recordId, requestId)[name];
  // The name indexes both the caller and the type-checked input catalogue.
  return api[name](input as never);
}
export async function outcome(p: Promise<unknown>) {
  try {
    return { value: await p };
  } catch (e) {
    if (!(e instanceof TRPCError)) throw e;
    return { code: e.code, message: e.message, reason: refusalReasonOf(e.cause) };
  }
}

// Observe attempted writes before rolling back, including inserts followed by deletes.
export function writes(db: ScopedDb) {
  return db.$queryRaw<{ relname: string; inserted: bigint; updated: bigint; deleted: bigint }[]>`
    SELECT relname, n_tup_ins AS inserted, n_tup_upd AS updated, n_tup_del AS deleted
      FROM pg_stat_xact_user_tables WHERE schemaname='public'
        AND n_tup_ins+n_tup_upd+n_tup_del > 0 ORDER BY relname`;
}

export async function request(
  userId: string,
  run: (db: ScopedDb, api: Caller) => Promise<void>,
  support = false,
  regulated = false
) {
  // All seed rows, including retention-protected sales, disappear with this transaction.
  const rolledBack = new Error('D27 completed assertions');
  try {
    await withPlatformDb(async (db) => {
      await seed(db, regulated);
      await withOrganizationDefaults(db, userId === otherStaff ? other : org, async (tenant) => {
        await tenant.$queryRaw`SELECT set_config('app.current_user_id', ${userId}, true)`;
        await run(tenant, caller(tenant, userId, support));
      });
      throw rolledBack;
    });
  } catch (error) {
    if (error !== rolledBack) throw error;
  }
}

const scope = { organizationId: org, branchId: home, actorId: staff };
const inputs = salesInputs(home, home + '_sale', requestId);
export async function stock(db: ScopedDb, code = 'D27') {
  const medicine = await db.medicine.create({
    data: {
      productName: 'Synthetic tablet',
      productFamily: 'PHARMACEUTICAL',
      saleable: true,
      otc: true,
      presentations: { create: { presentation: 'Unit' } },
    },
    include: { presentations: true },
  });
  const presentationId = medicine.presentations[0]!.id;
  const pack = await db.packLevel.create({
    data: {
      presentationId,
      versionGroupId: randomUUID(),
      version: 1,
      level: 'UNIT',
      unitsPerParent: 1,
      effectiveFrom: new Date('2020-01-01'),
    },
  });
  const location = await db.pharmacyStockLocation.create({
    data: { branchId: home, code, name: 'Synthetic stock', kind: 'STORE' },
  });
  const expiresAt = new Date(Date.now() + 365 * 86400000);
  const batch = await db.pharmacyManufacturingBatch.create({
    data: { medicineId: medicine.id, batchNumber: 'D27', expiresAt, expiryPrecision: 'DAY' },
  });
  await receiveLot(db, scope, {
    manufacturingBatchId: batch.id,
    packLevelId: pack.id,
    stockLocationId: location.id,
    unitsPerPack: 1,
    supplierName: 'Synthetic supplier',
    supplierInvoiceRef: 'D27',
    unitCostMinor: 20,
    printedMrpMinor: 100,
    receivedExpiresAt: expiresAt,
    receivedExpiryPrecision: 'DAY',
    quantityUnits: 20,
    idempotencyKey: randomUUID(),
    receivedAt: new Date(),
  });
  return {
    ...inputs.addLine,
    idempotencyKey: randomUUID(),
    medicineId: medicine.id,
    presentationId,
    packLevelId: pack.id,
    saleUnit: 'UNIT' as const,
    quantity: 4,
  };
}
export async function openTill(db: ScopedDb, api: Caller) {
  const businessDate = await currentPharmacyBusinessDate(db, scope);
  const input = { ...inputs.openDrawer, businessDate, openingFloatMinor: 100 };
  const drawer = await api.openDrawer(input);
  if (!drawer) throw Error('D27 drawer did not open');
  return { businessDate, input, drawer };
}
export async function payer(db: ScopedDb) {
  const displayName = 'Synthetic payer';
  const patient = await db.pharmacyPatient.create({ data: { displayName } });
  await db.patientConsent.create({
    data: {
      patientId: patient.id,
      purpose: 'LOYALTY',
      channel: 'IN_PERSON',
      version: 1,
      granted: true,
      recordedByUserId: staff,
    },
  });
  return db.pharmacyCustomer.create({ data: { patientId: patient.id, displayName } });
}
export async function credential(db: ScopedDb, userId = staff) {
  await db.organization.update({
    where: { id: org },
    data: { requireApprovalAuthenticator: false },
  });
  const profile = await db.restaurantStaffProfile.create({
    data: { userId, displayName: 'Synthetic manager' },
  });
  await db.restaurantOperatorCredential.create({
    data: {
      staffProfileId: profile.id,
      type: 'PIN',
      credentialHash: await hashOperatorCredential('PIN', inputs.returnLine.managerPin),
    },
  });
  return profile;
}
