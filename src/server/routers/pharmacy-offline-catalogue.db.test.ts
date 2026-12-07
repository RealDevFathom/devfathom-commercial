// @vitest-environment node
/**
 * The offline counter's signed CATALOG and PRICES cover every medicine stocked in the
 * branch, not the first 1,000 by id, and say whether they are complete.
 */
import { randomBytes } from 'node:crypto';

import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG = `org_x2_cat_${suffix}`;
const ACTOR = `user_x2_cat_${suffix}`;
const ACTOR_NAME = 'Ayesha Khan';
const LATER = new Date('2030-10-01T00:00:00.000Z');

let unique = 0;
function tag(label: string) {
  unique += 1;
  return `${suffix}-${label}-${unique}`;
}

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  withPlatformDb: (typeof import('@/lib/tenancy/scoped-db'))['withPlatformDb'];
  devices: typeof import('@/lib/pharmacy/offline-devices');
  quotas: typeof import('@/lib/pharmacy/offline-quotas');
  ledger: typeof import('@/lib/pharmacy/stock-ledger');
  route: typeof import('./pharmacy-offline');
  sales: typeof import('@/lib/pharmacy/sales');
};
let deps: Deps;

function inOrg<T>(work: (db: ScopedDb) => Promise<T>): Promise<T> {
  return deps.withTenantDb(ORG, work);
}

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: vi.fn(async () => ({
    organization: { id: ORG },
    session: { user: { id: ACTOR, role: 'ADMIN', name: ACTOR_NAME } },
  })),
}));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: vi.fn(async () => ({})),
  hasModule: vi.fn(() => true),
}));
vi.mock('@/lib/abac', () => ({
  can: vi.fn(async () => true),
  subjectFromSession: (user: unknown) => user,
}));
/** Forced on for these tests; a test of the product state sets `selling.on = false`. */
const selling = vi.hoisted(() => ({ on: true }));
// DEV-957 phase 2 (review B1): offline cash selling is off and cannot be switched on in the
// product. These tests exercise the selling code, so they force the owner's switch ON.
vi.mock('@/lib/pharmacy/offline-cash-selling', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/pharmacy/offline-cash-selling')>();
  return {
    ...actual,
    readOfflineCashSelling: vi.fn(async () => ({ enabled: selling.on, available: selling.on })),
    counterSetAsidesInForce: vi.fn(async () => selling.on),
  };
});
vi.mock('@/lib/rate-limit', () => ({
  rateLimit: () => ({ ok: true }),
  clientIp: () => '127.0.0.1',
}));

const STOCKED = 1_250;
const UNSTOCKED = 1_050;

type Made = { branchId: string; secret: string; stockedIds: string[]; lotIds: string[] };

/** A private branch with one enrolled counter, STOCKED stocked medicines and UNSTOCKED idle ones. */
async function bulkBranch(): Promise<Made> {
  const branchId = `branch_${tag('cat')}`;
  const effectiveFrom = new Date('2026-01-01T00:00:00.000Z');
  return inOrg(async (db) => {
    await db.pharmacyBranch.create({
      data: {
        id: branchId,
        organizationId: ORG,
        code: branchId,
        name: 'Catalogue branch',
        addressLine: '1 Test Road',
        city: 'Lahore',
        provinceCode: 'PB',
      },
    });
    const { secret } = await deps.devices.enrollPharmacyCounter(
      db,
      { organizationId: ORG, branchId, actorId: ACTOR },
      { name: `Counter ${tag('cat')}` }
    );
    const location = await db.pharmacyStockLocation.create({
      data: {
        organizationId: ORG,
        branchId,
        code: `MAIN-${tag('cat')}`,
        name: 'Main',
        kind: 'STORE',
      },
    });
    // Idle medicines sort BEFORE the stocked ones by id, so a first-1,000-by-id read
    // would hand the counter only these.
    const rows = (count: number, prefix: string) =>
      Array.from({ length: count }, (_, i) => `${prefix}-${suffix}-${String(i).padStart(5, '0')}`);
    const idleIds = rows(UNSTOCKED, 'a-idle');
    const stockedIds = rows(STOCKED, 'm-stock');
    const all = [...idleIds, ...stockedIds];
    await db.medicine.createMany({
      data: all.map((id) => ({
        id,
        organizationId: ORG,
        productName: `Med ${id}`,
        productFamily: 'PHARMACEUTICAL' as const,
        saleable: true,
        otc: true,
      })),
    });
    await db.presentation.createMany({
      data: all.map((id) => ({
        id: `pres-${id}`,
        organizationId: ORG,
        medicineId: id,
        presentation: 'Tablet',
        dosageForm: 'TABLET' as const,
      })),
    });
    await db.packLevel.createMany({
      data: all.map((id) => ({
        id: `pl-${id}`,
        organizationId: ORG,
        presentationId: `pres-${id}`,
        versionGroupId: `vg-${id}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom,
      })),
    });
    await db.pharmacyManufacturingBatch.createMany({
      data: stockedIds.map((id) => ({
        id: `batch-${id}`,
        organizationId: ORG,
        medicineId: id,
        batchNumber: `B-${id}`,
        expiresAt: LATER,
        expiryPrecision: 'DAY' as const,
      })),
    });
    const lotIds = stockedIds.map((id) => `lot-${id}`);
    await db.pharmacyInventoryLot.createMany({
      data: stockedIds.map((id) => ({
        id: `lot-${id}`,
        organizationId: ORG,
        branchId,
        manufacturingBatchId: `batch-${id}`,
        packLevelId: `pl-${id}`,
        unitsPerPack: 10,
        supplierName: 'Supplier',
        supplierInvoiceRef: `INV-${id}`,
        unitCostMinor: 10,
        printedMrpMinor: 1_000,
        receivedExpiresAt: LATER,
        receivedExpiryPrecision: 'DAY' as const,
        receivedAt: new Date('2026-09-01T00:00:00.000Z'),
      })),
    });
    await db.pharmacyStockMovement.createMany({
      data: stockedIds.map((id) => ({
        organizationId: ORG,
        branchId,
        inventoryLotId: `lot-${id}`,
        stockLocationId: location.id,
        kind: 'RECEIPT' as const,
        disposition: 'AVAILABLE' as const,
        quantityUnits: 20,
        sealedPackDelta: 2,
        looseUnitDelta: 0,
        actorId: ACTOR,
        idempotencyKey: `receipt-${id}`,
        occurredAt: new Date(),
      })),
    });
    return { branchId, secret, stockedIds, lotIds };
  });
}

async function snapshotOf(made: Made) {
  const call = (operation: 'establish' | 'snapshot', token: string) =>
    deps.route.pharmacyCounterRoute(operation)(
      new Request(`https://tenant.test/api/pharmacy/counter/${operation}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${made.secret}`, 'x-terminal-session': token },
        body: '{}',
      })
    );
  const established = await call('establish', '');
  expect(established.status).toBe(201);
  const response = await call('snapshot', (await established.json()).sessionToken);
  if (response.status !== 200) throw new Error(await response.text());
  return (await response.json()) as {
    snapshots: { envelope: { kind: string }; payload: unknown }[];
    catalogComplete?: boolean;
  };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scopedDb, devices, quotas, ledger, route, sales, roleGuard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/pharmacy/offline-devices'),
    import('@/lib/pharmacy/offline-quotas'),
    import('@/lib/pharmacy/stock-ledger'),
    import('./pharmacy-offline'),
    import('@/lib/pharmacy/sales'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = {
    withTenantDb: scopedDb.withTenantDb,
    withPlatformDb: scopedDb.withPlatformDb,
    devices,
    quotas,
    ledger,
    route,
    sales,
  };
  await roleGuard.assertRlsEnforcingRole(scopedDb.withPlatformDb);
  await scopedDb.withPlatformDb((db) =>
    db.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt")
       VALUES ($1, $1, $1, $1, 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()) ON CONFLICT (id) DO NOTHING`,
      ORG
    )
  );
  await inOrg(async (db) => {
    await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
    await db.user.create({
      data: {
        id: ACTOR,
        name: ACTOR_NAME,
        email: `${ACTOR}@example.test`,
        department: 'PHARMACY',
        title: 'Manager',
        role: 'ADMIN',
      },
    });
    await db.userPermissionOverride.create({
      data: {
        userId: ACTOR,
        capability: 'pharmacy:counter',
        effect: 'ALLOW',
        reason: 'Offline counter test',
      },
    });
    // OW3: this operator works at every fixture branch through the personal all-branches grant
    // (role ADMIN alone reaches only assigned branches).
    await db.userPermissionOverride.create({
      data: {
        userId: ACTOR,
        capability: 'pharmacy:all-branches',
        effect: 'ALLOW',
        reason: 'Offline counter test operator reaches every branch',
      },
    });
  });
}, 180_000);

describeIfDatabase('offline counter catalogue is not truncated at 1,000', () => {
  it('signs every stocked medicine and lot, stocked first, and says it is complete', async () => {
    const made = await bulkBranch();
    const body = await snapshotOf(made);
    const catalog = body.snapshots.find((s) => s.envelope.kind === 'CATALOG')!.payload as {
      id: string;
    }[];
    const prices = body.snapshots.find((s) => s.envelope.kind === 'PRICES')!.payload as {
      id: string;
    }[];
    const rules = body.snapshots.find((s) => s.envelope.kind === 'RULES')!.payload as {
      catalogComplete?: boolean;
    };

    const catalogIds = new Set(catalog.map((m) => m.id));
    expect(made.stockedIds.filter((id) => !catalogIds.has(id))).toEqual([]);
    expect(catalog.length).toBeGreaterThan(1_000);
    expect(new Set(prices.map((l) => l.id))).toEqual(new Set(made.lotIds));
    expect(body.catalogComplete).toBe(true);
    expect(rules.catalogComplete).toBe(true);
  }, 180_000);
});
