/**
 * P09 / J19 — a safety officer can pull expiring stock from sale on the expiry board,
 * against PostgreSQL as a NOSUPERUSER NOBYPASSRLS role with forced row-level security,
 * through the real router.
 *
 * `quarantineExpiring` admitted only `pharmacy:inventory`, so the officer who is responsible
 * for unsafe stock was refused with "You do not have permission for this action." It now
 * admits `pharmacy:inventory` or `pharmacy:safety`, still only at a branch the actor is
 * admitted to. Someone without inventory places a SAFETY hold, which only the safety
 * permission releases; releasing is not widened. Skipped unless TEST_DATABASE_URL names that
 * role on a migrated disposable database.
 */
import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const ids = {
  org: `org_xq_${suffix}`,
  branchA: `br_xq_a_${suffix}`,
  branchB: `br_xq_b_${suffix}`,
  clerk: `user_xq_clerk_${suffix}`,
  officer: `user_xq_officer_${suffix}`,
  cashier: `user_xq_cashier_${suffix}`,
};

type Person = { id: string; organizationId: string };
type InventoryCaller = ReturnType<
  (typeof import('./pharmacy-inventory'))['pharmacyInventoryRouter']['createCaller']
>;

const NO_PERMISSION = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };
const OUT_OF_SCOPE = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let inventory: typeof import('./pharmacy-inventory');
let ledger: typeof import('@/lib/pharmacy/stock-ledger');
let disconnect: (() => Promise<void>) | null = null;

const clerk: Person = { id: ids.clerk, organizationId: ids.org };
const officer: Person = { id: ids.officer, organizationId: ids.org };
const cashier: Person = { id: ids.cashier, organizationId: ids.org };

function context(db: unknown, user: Person) {
  return {
    db,
    entitlements: {
      organizationId: user.organizationId,
      enabledModules: ['pharmacy-inventory'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: user.id,
        role: 'EMPLOYEE',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: user.organizationId,
      },
    },
    organization: { id: user.organizationId, vertical: 'PHARMACY' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never;
}

/** One request by one person: its own transaction, as /api/trpc runs it. */
function act<T>(user: Person, run: (api: InventoryCaller) => Promise<T>): Promise<T> {
  return withTenantDb(
    user.organizationId,
    (db) =>
      run(inventory.pharmacyInventoryRouter.createCaller(context(db, user)) as InventoryCaller),
    { timeout: 60_000 }
  );
}

/** A refusal aborts the PostgreSQL transaction, so each expected one gets its own request. */
function refusal(user: Person, run: (api: InventoryCaller) => Promise<unknown>) {
  return act(user, run).then(
    () => ({ resolved: true }),
    (error: { code?: string; message?: string }) => ({ code: error.code, message: error.message })
  );
}

let unique = 0;
function tag(label: string) {
  unique += 1;
  return `${suffix}-${label}-${unique}`;
}

type Stock = { branchId: string; lotId: string; locationId: string };

/** A private medicine, shelf and received lot of `units` at `branchId`, expiring in `days`. */
async function stock(label: string, units: number, days: number, branchId = ids.branchA) {
  return withTenantDb(ids.org, async (db): Promise<Stock> => {
    const medicine = await db.medicine.create({
      data: {
        organizationId: ids.org,
        productName: `Expiry hold ${tag(label)}`,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId: ids.org, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId: ids.org,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${tag(label)}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 1,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const location = await db.pharmacyStockLocation.create({
      data: {
        organizationId: ids.org,
        branchId,
        code: `S-${tag(label)}`,
        name: 'Shelf',
        kind: 'STORE',
      },
    });
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: ids.org,
        medicineId: medicine.id,
        batchNumber: `B-${tag(label)}`,
        expiresAt,
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await ledger.receiveLot(
      db,
      { organizationId: ids.org, branchId, actorId: ids.clerk },
      {
        manufacturingBatchId: batch.id,
        packLevelId: packLevel.id,
        stockLocationId: location.id,
        unitsPerPack: 1,
        supplierName: 'Distributor Ltd',
        supplierInvoiceRef: `INV-${tag(label)}`,
        unitCostMinor: 1200,
        printedMrpMinor: 2000,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: units,
        idempotencyKey: `receipt-${tag(label)}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      }
    );
    return { branchId, lotId: lot.id, locationId: location.id };
  });
}

function quarantine(at: Stock, units: number, reason = 'Expiring: pulled from sale') {
  return {
    branchId: at.branchId,
    inventoryLotId: at.lotId,
    stockLocationId: at.locationId,
    units,
    reason,
    requestKey: tag('expiry-hold'),
  };
}

/** What the counter can sell (AVAILABLE) and what is held (QUARANTINE), from the balances. */
async function units(at: Stock) {
  const rows = await withTenantDb(ids.org, (db) =>
    db.pharmacyStockBalance.findMany({
      where: { organizationId: ids.org, inventoryLotId: at.lotId, stockLocationId: at.locationId },
      select: { disposition: true, onHandUnits: true },
    })
  );
  const of = (disposition: string) =>
    rows.find((row) => row.disposition === disposition)?.onHandUnits ?? 0;
  return { saleable: of('AVAILABLE'), held: of('QUARANTINE') };
}

function entries(at: Stock) {
  return withTenantDb(ids.org, (db) =>
    db.pharmacyQuarantineHoldEntry.findMany({
      where: { organizationId: ids.org, inventoryLotId: at.lotId, stockLocationId: at.locationId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: { authority: true, origin: true, quantityUnits: true, actorId: true, reason: true },
    })
  );
}

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { db } = await import('@/lib/db');
  inventory = await import('./pharmacy-inventory');
  ledger = await import('@/lib/pharmacy/stock-ledger');
  withTenantDb = scoped.withTenantDb;
  withPlatformDb = scoped.withPlatformDb;
  disconnect = () => db.$disconnect();

  const [role] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ rolsuper: boolean; rolbypassrls: boolean }>>(
      'SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user'
    )
  );
  expect(role).toEqual({ rolsuper: false, rolbypassrls: false });
  const [table] = await withPlatformDb((tx) =>
    tx.$queryRawUnsafe<Array<{ relrowsecurity: boolean; relforcerowsecurity: boolean }>>(
      `SELECT relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE relname = 'pharmacy_quarantine_hold_entries'`
    )
  );
  expect(table).toEqual({ relrowsecurity: true, relforcerowsecurity: true });

  await withPlatformDb(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, 'Expiry hold', 'Expiry hold', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.org
    );
  });

  const address = { addressLine: '1 Road', city: 'Lahore', provinceCode: 'PB' };
  const roleFor = (db: ScopedDb, key: string, capabilities: string[]) =>
    db.organizationRole.create({
      data: {
        key: `${key}-${suffix}`,
        name: key,
        permissions: {
          create: capabilities.map((capability) => ({ capability, effect: 'ALLOW' as const })),
        },
      },
      select: { id: true },
    });
  const personFor = (db: ScopedDb, id: string, roleId: string) =>
    db.user.create({
      data: {
        id,
        name: `Person ${id}`,
        email: `${id}@example.test`,
        department: 'LEADERSHIP',
        title: 'Pharmacy',
        organizationRoleId: roleId,
      },
    });

  await withTenantDb(ids.org, async (db) => {
    await seedDepartments(db, [ids.org], ['LEADERSHIP']);
    await db.pharmacyBranch.createMany({
      data: [
        { id: ids.branchA, code: 'A', name: 'Branch A', ...address },
        { id: ids.branchB, code: 'B', name: 'Branch B', ...address },
      ],
    });
    const inventoryRole = await roleFor(db, 'stock-clerk', ['pharmacy:inventory']);
    const safetyRole = await roleFor(db, 'safety-officer', ['pharmacy:safety']);
    const cashierRole = await roleFor(db, 'cashier', ['pharmacy:counter']);
    await personFor(db, ids.clerk, inventoryRole.id);
    await personFor(db, ids.officer, safetyRole.id);
    await personFor(db, ids.cashier, cashierRole.id);
    // The officer works at branch A only; both branches have stock.
    await db.pharmacyBranchAssignment.createMany({
      data: [
        { userId: ids.clerk, branchId: ids.branchA },
        { userId: ids.clerk, branchId: ids.branchB },
        { userId: ids.officer, branchId: ids.branchA },
        { userId: ids.cashier, branchId: ids.branchA },
      ],
    });
  });
}, 120_000);

afterAll(async () => {
  await disconnect?.();
});

describeIfDatabase('P09 the expiry board quarantine admits the safety permission', () => {
  it('lets a safety officer quarantine expiring stock at their branch, as a safety hold', async () => {
    const at = await stock('officer-near', 20, 30);
    const result = await act(officer, (api) =>
      api.quarantineExpiring(quarantine(at, 6, 'Safety review: pulled from sale'))
    );
    expect(result).toMatchObject({ replayed: false, held: { quantityUnits: 6 } });
    expect(await units(at)).toEqual({ saleable: 14, held: 6 });
    // J19: the officer's hold is the officer's own, released only with the safety permission.
    expect(await entries(at)).toEqual([
      {
        authority: 'SAFETY',
        origin: 'MANUAL',
        quantityUnits: 6,
        actorId: ids.officer,
        reason: 'Safety review: pulled from sale',
      },
    ]);
  });

  it('lets a safety officer quarantine stock that has already expired', async () => {
    const at = await stock('officer-expired', 8, -3);
    await act(officer, (api) => api.quarantineExpiring(quarantine(at, 8)));
    expect(await units(at)).toEqual({ saleable: 0, held: 8 });
    expect(await entries(at)).toEqual([
      expect.objectContaining({ authority: 'SAFETY', quantityUnits: 8, actorId: ids.officer }),
    ]);
  });

  it('refuses the safety officer at a branch they are not admitted to', async () => {
    const at = await stock('officer-elsewhere', 10, 30, ids.branchB);
    expect(await refusal(officer, (api) => api.quarantineExpiring(quarantine(at, 4)))).toEqual(
      OUT_OF_SCOPE
    );
    expect(await units(at)).toEqual({ saleable: 10, held: 0 });
    expect(await entries(at)).toEqual([]);
  });

  it('refuses a cashier, and nothing moves', async () => {
    const at = await stock('cashier', 10, 30);
    expect(await refusal(cashier, (api) => api.quarantineExpiring(quarantine(at, 4)))).toEqual(
      NO_PERMISSION
    );
    expect(await units(at)).toEqual({ saleable: 10, held: 0 });
    expect(await entries(at)).toEqual([]);
  });

  it('keeps the stock clerk on the inventory-owned expiry hold', async () => {
    const at = await stock('clerk', 10, 30);
    await act(clerk, (api) => api.quarantineExpiring(quarantine(at, 4)));
    expect(await entries(at)).toEqual([
      expect.objectContaining({
        authority: 'INVENTORY',
        origin: 'EXPIRY',
        quantityUnits: 4,
        actorId: ids.clerk,
      }),
    ]);
  });

  it('does not widen release: the officer still cannot use the inventory release', async () => {
    const at = await stock('no-release', 10, 30);
    await act(clerk, (api) => api.quarantineExpiring(quarantine(at, 4)));
    expect(
      await refusal(officer, (api) =>
        api.releaseQuarantinedPart({
          branchId: at.branchId,
          inventoryLotId: at.lotId,
          stockLocationId: at.locationId,
          units: 4,
          reason: 'Cleared',
          idempotencyKeyPrefix: tag('release'),
        })
      )
    ).toEqual(NO_PERMISSION);
    expect(await units(at)).toEqual({ saleable: 6, held: 4 });
  });
});
