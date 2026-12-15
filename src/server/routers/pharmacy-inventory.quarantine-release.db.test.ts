/**
 * DEV-1052 — only safety staff can release a safety quarantine, against PostgreSQL as a
 * NOSUPERUSER NOBYPASSRLS role with forced row-level security, through the real router.
 *
 * A stock clerk (`pharmacy:inventory`) could release stock a safety officer
 * (`pharmacy:safety`) had quarantined, and the counter then sold it. These cases drive the
 * two release procedures as real people with real role grants and read the stock balances
 * and the append-only hold entries back. Skipped unless TEST_DATABASE_URL names that role on
 * a migrated disposable database.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const databaseUrl = process.env.TEST_DATABASE_URL;
if (databaseUrl) process.env.DATABASE_URL = databaseUrl;
const describeIfDatabase = databaseUrl ? describe : describe.skip;
/** The migration owner, when the runner provides one: the backfill runs as that role. */
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? process.env.OWNER_DATABASE_URL;
const itIfOwner = ownerUrl ? it : it.skip;

vi.mock('@/server/audit', async () => {
  const actual = await vi.importActual<typeof import('@/server/audit')>('@/server/audit');
  return { ...actual, recordTrpcAudit: vi.fn() };
});

const suffix = randomUUID().replaceAll('-', '').slice(0, 12);
const ids = {
  orgA: `org_qrel_a_${suffix}`,
  orgB: `org_qrel_b_${suffix}`,
  branchA: `br_qrel_a_${suffix}`,
  branchB: `br_qrel_b_${suffix}`,
  branchOther: `br_qrel_o_${suffix}`,
  clerk: `user_qrel_clerk_${suffix}`,
  officer: `user_qrel_officer_${suffix}`,
  both: `user_qrel_both_${suffix}`,
  officerElsewhere: `user_qrel_offb_${suffix}`,
  witness: `user_qrel_wit_${suffix}`,
  outsider: `user_qrel_out_${suffix}`,
};

type Person = { id: string; organizationId: string };
type InventoryCaller = ReturnType<
  (typeof import('./pharmacy-inventory'))['pharmacyInventoryRouter']['createCaller']
>;

const SAFETY_HOLD = {
  code: 'FORBIDDEN',
  message:
    'This stock is held by pharmacy safety. Only someone with the safety permission can release it.',
};
const ALREADY_RELEASED = {
  code: 'CONFLICT',
  message: 'This batch has already been released. Refresh the page to see who released it.',
};
const RELEASE_REASON = 'Recall closed and stock reconciled';
const NO_PERMISSION = { code: 'FORBIDDEN', message: 'You do not have permission for this action.' };

let withTenantDb: typeof import('@/lib/tenancy/scoped-db').withTenantDb;
let withPlatformDb: typeof import('@/lib/tenancy/scoped-db').withPlatformDb;
let inventory: typeof import('./pharmacy-inventory');
let ledger: typeof import('@/lib/pharmacy/stock-ledger');
let operations: typeof import('@/lib/pharmacy/inventory-operations');
let holds: typeof import('@/lib/pharmacy/quarantine-holds');
let disconnect: (() => Promise<void>) | null = null;

const clerk: Person = { id: ids.clerk, organizationId: ids.orgA };
const officer: Person = { id: ids.officer, organizationId: ids.orgA };
const both: Person = { id: ids.both, organizationId: ids.orgA };
const officerElsewhere: Person = { id: ids.officerElsewhere, organizationId: ids.orgA };
const outsider: Person = { id: ids.outsider, organizationId: ids.orgB };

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

type Stock = { lotId: string; locationId: string };

/** A private medicine, shelf and received lot of `units`, expiring in `days`. */
async function stock(
  label: string,
  units: number,
  days = 60,
  branchId = ids.branchA,
  unitCostMinor = 1200
) {
  return withTenantDb(ids.orgA, async (db): Promise<Stock> => {
    const medicine = await db.medicine.create({
      data: {
        organizationId: ids.orgA,
        productName: `Hold test ${tag(label)}`,
        productFamily: 'PHARMACEUTICAL',
        presentations: { create: { organizationId: ids.orgA, presentation: 'Tablet' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId: ids.orgA,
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
        organizationId: ids.orgA,
        branchId,
        code: `S-${tag(label)}`,
        name: 'Shelf',
        kind: 'STORE',
      },
    });
    const expiresAt = new Date(Date.now() + days * 86_400_000);
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId: ids.orgA,
        medicineId: medicine.id,
        batchNumber: `B-${tag(label)}`,
        expiresAt,
        expiryPrecision: 'DAY',
      },
    });
    const { lot } = await ledger.receiveLot(
      db,
      { organizationId: ids.orgA, branchId, actorId: ids.clerk },
      {
        manufacturingBatchId: batch.id,
        packLevelId: packLevel.id,
        stockLocationId: location.id,
        unitsPerPack: 1,
        supplierName: 'Distributor Ltd',
        supplierInvoiceRef: `INV-${tag(label)}`,
        unitCostMinor,
        printedMrpMinor: 2000,
        receivedExpiresAt: expiresAt,
        receivedExpiryPrecision: 'DAY',
        quantityUnits: units,
        idempotencyKey: `receipt-${tag(label)}`,
        receivedAt: new Date('2026-02-01T00:00:00.000Z'),
      }
    );
    return { lotId: lot.id, locationId: location.id };
  });
}

function position(at: Stock) {
  return { branchId: ids.branchA, inventoryLotId: at.lotId, stockLocationId: at.locationId };
}

/** The safety officer quarantines `units` by hand (`quarantinePart`, pharmacy:safety). */
function safetyHold(at: Stock, units: number) {
  return act(officer, (api) =>
    api.quarantinePart({
      ...position(at),
      units,
      reason: 'Suspected counterfeit',
      idempotencyKeyPrefix: tag('safety-hold'),
    })
  );
}

/** The stock clerk quarantines `units` on the expiry board (pharmacy:inventory). */
function inventoryHold(at: Stock, units: number) {
  return act(clerk, (api) =>
    api.quarantineExpiring({
      ...position(at),
      units,
      reason: 'Short dated',
      requestKey: tag('expiry-hold'),
    })
  );
}

function release(at: Stock, units: number, key = tag('release'), reason = 'Cleared') {
  return { ...position(at), units, reason, idempotencyKeyPrefix: key };
}

/** What the counter can sell (AVAILABLE) and what is held (QUARANTINE), from the balances. */
async function units(at: Stock) {
  const rows = await withTenantDb(ids.orgA, (db) =>
    db.pharmacyStockBalance.findMany({
      where: { organizationId: ids.orgA, inventoryLotId: at.lotId, stockLocationId: at.locationId },
      select: { disposition: true, onHandUnits: true },
    })
  );
  const of = (disposition: string) =>
    rows.find((row) => row.disposition === disposition)?.onHandUnits ?? 0;
  return { saleable: of('AVAILABLE'), held: of('QUARANTINE') };
}

function entries(at: Stock) {
  return withTenantDb(ids.orgA, (db) =>
    db.pharmacyQuarantineHoldEntry.findMany({
      where: { organizationId: ids.orgA, inventoryLotId: at.lotId, stockLocationId: at.locationId },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      select: {
        authority: true,
        origin: true,
        quantityUnits: true,
        actorId: true,
        reason: true,
        movementId: true,
      },
    })
  );
}

/** A hold as code before DEV-1052 left it: the two movements and no owner. */
async function ownerlessHold(at: Stock, heldUnits: number) {
  await withTenantDb(ids.orgA, async (db) => {
    const common = {
      organizationId: ids.orgA,
      branchId: ids.branchA,
      inventoryLotId: at.lotId,
      stockLocationId: at.locationId,
      kind: 'ADJUSTMENT' as const,
      actorId: ids.officer,
      reason: 'Held before owners were recorded',
    };
    const key = tag('ownerless');
    await db.pharmacyStockMovement.create({
      data: {
        ...common,
        disposition: 'AVAILABLE',
        quantityUnits: -heldUnits,
        sealedPackDelta: -heldUnits,
        idempotencyKey: `${key}:out`,
      },
    });
    await db.pharmacyStockMovement.create({
      data: {
        ...common,
        disposition: 'QUARANTINE',
        quantityUnits: heldUnits,
        sealedPackDelta: heldUnits,
        idempotencyKey: `${key}:in`,
      },
    });
  });
}

beforeAll(async () => {
  if (!databaseUrl) return;
  const scoped = await import('@/lib/tenancy/scoped-db');
  const { seedDepartments } = await import('@/lib/test-support/departments');
  const { db } = await import('@/lib/db');
  inventory = await import('./pharmacy-inventory');
  ledger = await import('@/lib/pharmacy/stock-ledger');
  operations = await import('@/lib/pharmacy/inventory-operations');
  holds = await import('@/lib/pharmacy/quarantine-holds');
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
       VALUES ($1, $1, 'Hold A', 'Hold A', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now()),
              ($2, $2, 'Hold B', 'Hold B', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`,
      ids.orgA,
      ids.orgB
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

  await withTenantDb(ids.orgA, async (db) => {
    await seedDepartments(db, [ids.orgA], ['LEADERSHIP']);
    await db.pharmacyBranch.createMany({
      data: [
        { id: ids.branchA, code: 'A', name: 'Branch A', ...address },
        { id: ids.branchB, code: 'B', name: 'Branch B', ...address },
      ],
    });
    const inventoryRole = await roleFor(db, 'stock-clerk', ['pharmacy:inventory']);
    const safetyRole = await roleFor(db, 'safety-officer', ['pharmacy:safety']);
    const bothRole = await roleFor(db, 'pharmacist', ['pharmacy:inventory', 'pharmacy:safety']);
    await personFor(db, ids.clerk, inventoryRole.id);
    await personFor(db, ids.witness, inventoryRole.id);
    await personFor(db, ids.officer, safetyRole.id);
    await personFor(db, ids.officerElsewhere, safetyRole.id);
    await personFor(db, ids.both, bothRole.id);
    await db.pharmacyBranchAssignment.createMany({
      data: [
        { userId: ids.clerk, branchId: ids.branchA },
        { userId: ids.witness, branchId: ids.branchA },
        { userId: ids.officer, branchId: ids.branchA },
        { userId: ids.both, branchId: ids.branchA },
        { userId: ids.officerElsewhere, branchId: ids.branchB },
      ],
    });
  });
  await withTenantDb(ids.orgB, async (db) => {
    await seedDepartments(db, [ids.orgB], ['LEADERSHIP']);
    await db.pharmacyBranch.create({
      data: { id: ids.branchOther, code: 'O', name: 'Other business', ...address },
    });
    const role = await roleFor(db, 'pharmacist', ['pharmacy:inventory', 'pharmacy:safety']);
    await personFor(db, ids.outsider, role.id);
    await db.pharmacyBranchAssignment.create({
      data: { userId: ids.outsider, branchId: ids.branchOther },
    });
  });
}, 120_000);

afterAll(async () => {
  await disconnect?.();
});

describeIfDatabase('DEV-1052 only safety staff release a safety quarantine', () => {
  it.each([false, true])(
    'requires safety to release recall-owned units (named=%s)',
    async (named) => {
      const at = await stock('recall-authority', 20);
      const drap = await import('@/lib/pharmacy/drap-monitoring');
      const recallNoticeId = await withTenantDb(ids.orgA, async (db) => {
        const lot = await db.pharmacyInventoryLot.findUniqueOrThrow({
          where: { id: at.lotId },
          include: { batch: true },
        });
        const registration = tag('registration');
        await db.medicine.update({
          where: { id: lot.batch.medicineId },
          data: { drapRegistrationNumber: registration },
        });
        const scope = { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.officer };
        const draft = await drap.ingestDrapNotice(db, scope, 'MANUAL', {
          kind: 'RECALL',
          sourceReference: tag('notice'),
          drapRegistrationNumber: registration,
          ...(named ? { batchNumbers: [lot.batch.batchNumber!] } : {}),
          reason: 'Synthetic recall',
        });
        return (await drap.confirmDrapRecall(db, scope, draft.id)).recallNoticeId!;
      });
      // DEV-1070: the recalled batch refuses an inventory-only release before any count.
      expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 1)))).toEqual({
        code: 'FORBIDDEN',
        message:
          'This stock belongs to a recalled batch. Only someone with the safety permission can release it.',
      });
      const reversal = { recallNoticeId, reason: 'Synthetic clearance' };
      expect(await refusal(clerk, (api) => api.reverseDrapRecall(reversal))).toEqual(NO_PERMISSION);
      expect(await units(at)).toEqual({ saleable: 0, held: 20 });
      await act(officer, (api) => api.reverseDrapRecall(reversal));
      expect(await units(at)).toEqual({ saleable: 20, held: 0 });
    }
  );

  it('refuses a stock clerk releasing a safety hold, and the stock stays unsaleable', async () => {
    const at = await stock('clerk-refused', 20);
    await safetyHold(at, 10);
    expect(await units(at)).toEqual({ saleable: 10, held: 10 });
    expect(await entries(at)).toEqual([
      expect.objectContaining({
        authority: 'SAFETY',
        origin: 'MANUAL',
        quantityUnits: 10,
        actorId: ids.officer,
        reason: 'Suspected counterfeit',
      }),
    ]);

    // The whole hold, one unit of it, and the direct call that skips the screen.
    for (const asked of [10, 1]) {
      expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, asked)))).toEqual(
        SAFETY_HOLD
      );
    }
    // The safety procedure is not open to the inventory permission at all.
    expect(await refusal(clerk, (api) => api.releaseSafetyQuarantine(release(at, 1)))).toEqual(
      NO_PERMISSION
    );

    expect(await units(at)).toEqual({ saleable: 10, held: 10 });
    expect((await entries(at)).filter((entry) => entry.origin === 'RELEASE')).toEqual([]);
  });

  it('lets a safety officer admitted to the branch release it, with the reason on record', async () => {
    const at = await stock('officer-release', 20);
    await safetyHold(at, 10);
    const moved = await act(officer, (api) =>
      api.releaseSafetyQuarantine(release(at, 10, tag('release'), 'Lab cleared the batch'))
    );
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
    expect((await entries(at)).at(-1)).toEqual({
      authority: 'SAFETY',
      origin: 'RELEASE',
      quantityUnits: -10,
      actorId: ids.officer,
      reason: 'Lab cleared the batch',
      movementId: moved!.removed.id,
    });
  });

  it('still lets inventory release a hold a stock workflow placed, and not a safety officer alone', async () => {
    const at = await stock('inventory-hold', 20);
    await inventoryHold(at, 8);
    expect(await entries(at)).toEqual([
      expect.objectContaining({
        authority: 'INVENTORY',
        origin: 'EXPIRY',
        quantityUnits: 8,
        actorId: ids.clerk,
      }),
    ]);
    // Each unit is checked against its own hold: this one is not a safety hold.
    expect(await refusal(officer, (api) => api.releaseSafetyQuarantine(release(at, 1)))).toEqual({
      code: 'FORBIDDEN',
      message:
        'Only 0 of these units are a safety hold. The rest was held by a stock workflow, and someone with the inventory permission releases it.',
    });
    expect(await units(at)).toEqual({ saleable: 12, held: 8 });

    await act(clerk, (api) => api.releaseQuarantinedPart(release(at, 8)));
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
    expect((await entries(at)).at(-1)).toEqual(
      expect.objectContaining({ authority: 'INVENTORY', origin: 'RELEASE', quantityUnits: -8 })
    );
  });

  it('checks each unit of a mixed lot against its own hold', async () => {
    const at = await stock('mixed', 20);
    await safetyHold(at, 6);
    await inventoryHold(at, 4);
    expect(await units(at)).toEqual({ saleable: 10, held: 10 });

    // The clerk can never take more than the inventory-owned quantity.
    for (const asked of [10, 5]) {
      expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, asked)))).toEqual(
        {
          code: 'FORBIDDEN',
          message:
            'Only 4 of these units can be released with the inventory permission. The rest is held by pharmacy safety, and only someone with the safety permission can release it.',
        }
      );
    }
    expect(await units(at)).toEqual({ saleable: 10, held: 10 });

    await act(clerk, (api) => api.releaseQuarantinedPart(release(at, 4)));
    expect(await units(at)).toEqual({ saleable: 14, held: 6 });
    // Nothing inventory-owned is left, so one more unit is a safety unit.
    expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 1)))).toEqual(
      SAFETY_HOLD
    );
    expect(await units(at)).toEqual({ saleable: 14, held: 6 });

    await act(officer, (api) => api.releaseSafetyQuarantine(release(at, 6)));
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
  });

  it('lets only one of two simultaneous inventory releases take the inventory-held units', async () => {
    const at = await stock('race', 20);
    await safetyHold(at, 5);
    await inventoryHold(at, 5);
    expect(await units(at)).toEqual({ saleable: 10, held: 10 });

    // Two requests at once, each asking for all five inventory-held units.
    const outcomes = await Promise.all(
      [tag('race-a'), tag('race-b')].map((key) =>
        refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 5, key)))
      )
    );
    expect(outcomes.filter((outcome) => 'resolved' in outcome)).toEqual([{ resolved: true }]);
    // The loser finds only safety-held units left, and is refused them.
    expect(outcomes.filter((outcome) => !('resolved' in outcome))).toEqual([SAFETY_HOLD]);

    // The five safety-held units never left quarantine.
    expect(await units(at)).toEqual({ saleable: 15, held: 5 });
    const released = (await entries(at)).filter((entry) => entry.origin === 'RELEASE');
    expect(released).toEqual([
      expect.objectContaining({ authority: 'INVENTORY', quantityUnits: -5, actorId: ids.clerk }),
    ]);
    const held = (authority: string) =>
      entries(at).then((rows) =>
        rows
          .filter((entry) => entry.authority === authority)
          .reduce((sum, entry) => sum + entry.quantityUnits, 0)
      );
    expect(await held('SAFETY')).toBe(5);
    expect(await held('INVENTORY')).toBe(0);
    // No balance of this lot went below zero.
    const balances = await withTenantDb(ids.orgA, (db) =>
      db.pharmacyStockBalance.findMany({
        where: { organizationId: ids.orgA, inventoryLotId: at.lotId },
        select: { disposition: true, onHandUnits: true },
      })
    );
    expect(balances.length).toBeGreaterThan(0);
    for (const balance of balances) expect(balance.onHandUnits).toBeGreaterThanOrEqual(0);

    // The safety officer can still release what safety held.
    await act(officer, (api) => api.releaseSafetyQuarantine(release(at, 5)));
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
  });

  it('records both authorities when someone holding both permissions releases a mixed lot', async () => {
    const at = await stock('mixed-both', 20);
    await safetyHold(at, 6);
    await inventoryHold(at, 4);
    const moved = await act(both, (api) => api.releaseQuarantinedPart(release(at, 10)));
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
    expect((await entries(at)).filter((entry) => entry.origin === 'RELEASE')).toEqual([
      expect.objectContaining({
        authority: 'INVENTORY',
        quantityUnits: -4,
        actorId: ids.both,
        movementId: moved!.removed.id,
      }),
      expect.objectContaining({
        authority: 'SAFETY',
        quantityUnits: -6,
        actorId: ids.both,
        movementId: moved!.removed.id,
      }),
    ]);
  });

  it('treats a hold with no recorded owner as a safety hold', async () => {
    const at = await stock('ownerless', 20);
    await ownerlessHold(at, 7);
    expect(await entries(at)).toEqual([]);
    const shown = await withTenantDb(ids.orgA, (db) =>
      holds.listQuarantineHolds(db, { organizationId: ids.orgA, branchId: ids.branchA })
    );
    expect(shown.get(`${at.lotId}:${at.locationId}`)).toMatchObject({
      safetyUnits: 7,
      inventoryUnits: 0,
    });

    expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 1)))).toEqual(
      SAFETY_HOLD
    );
    expect(await units(at)).toEqual({ saleable: 13, held: 7 });

    await act(officer, (api) => api.releaseSafetyQuarantine(release(at, 7)));
    expect(await units(at)).toEqual({ saleable: 20, held: 0 });
    expect(await entries(at)).toEqual([
      expect.objectContaining({ authority: 'SAFETY', origin: 'UNATTRIBUTED', quantityUnits: 7 }),
      expect.objectContaining({ authority: 'SAFETY', origin: 'RELEASE', quantityUnits: -7 }),
    ]);
  });

  itIfOwner(
    'backfills existing ownerless holds as safety holds without changing stock, once',
    async () => {
      const at = await stock('backfill', 20);
      await ownerlessHold(at, 9);
      const sql = readFileSync(
        join(
          process.cwd(),
          'prisma/migrations/20261126010110_pharmacy_quarantine_hold_entries/migration.sql'
        ),
        'utf8'
      );
      const backfill = sql.slice(
        sql.indexOf("SELECT set_config('app.is_platform_admin', 'true', true);"),
        sql.lastIndexOf('COMMIT;')
      );
      expect(backfill).toContain("'LEGACY'");
      const owner = new Client({ connectionString: ownerUrl });
      await owner.connect();
      try {
        // Twice: the migration must be safe to run again.
        for (let run = 0; run < 2; run += 1) await owner.query(`BEGIN;\n${backfill}\nCOMMIT;`);
      } finally {
        await owner.end();
      }
      expect(await units(at)).toEqual({ saleable: 11, held: 9 });
      expect(await entries(at)).toEqual([
        {
          authority: 'SAFETY',
          origin: 'LEGACY',
          quantityUnits: 9,
          actorId: null,
          reason: 'Held before hold ownership was recorded',
          movementId: null,
        },
      ]);
      expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 9)))).toEqual(
        SAFETY_HOLD
      );
      expect(await units(at)).toEqual({ saleable: 11, held: 9 });
    }
  );

  it('replays a release without moving stock twice, and refuses a different request on the key', async () => {
    const at = await stock('replay', 20);
    await safetyHold(at, 10);
    const key = tag('replay-key');
    const first = await act(officer, (api) => api.releaseSafetyQuarantine(release(at, 4, key)));
    const again = await act(officer, (api) => api.releaseSafetyQuarantine(release(at, 4, key)));
    expect(again!.removed.id).toBe(first!.removed.id);
    expect(again!.released.id).toBe(first!.released.id);
    expect(await units(at)).toEqual({ saleable: 14, held: 6 });
    expect((await entries(at)).filter((entry) => entry.origin === 'RELEASE')).toHaveLength(1);

    expect(
      await refusal(officer, (api) => api.releaseSafetyQuarantine(release(at, 5, key)))
    ).toMatchObject({ code: 'CONFLICT' });
    // Someone else cannot ride the officer's key to a release of their own.
    expect(
      await refusal(both, (api) => api.releaseQuarantinedPart(release(at, 4, key)))
    ).toMatchObject({ code: 'CONFLICT' });
    expect(await units(at)).toEqual({ saleable: 14, held: 6 });
  });

  it('refuses a safety officer of another branch, and another business', async () => {
    const at = await stock('elsewhere', 20);
    await safetyHold(at, 10);

    // Safety permission, but assigned to branch B only.
    expect(
      await refusal(officerElsewhere, (api) => api.releaseSafetyQuarantine(release(at, 1)))
    ).toEqual({ code: 'NOT_FOUND', message: 'NOT_FOUND' });
    // Naming their own branch does not reach branch A's lot.
    expect(
      await refusal(officerElsewhere, (api) =>
        api.releaseSafetyQuarantine({ ...release(at, 1), branchId: ids.branchB })
      )
    ).toEqual({ code: 'FORBIDDEN', message: 'CROSS_BRANCH_REFERENCE' });

    // Another business, holding both permissions there.
    for (const call of ['releaseSafetyQuarantine', 'releaseQuarantinedPart'] as const) {
      expect(await refusal(outsider, (api) => api[call](release(at, 1)))).toEqual({
        code: 'NOT_FOUND',
        message: 'NOT_FOUND',
      });
      expect(
        await refusal(outsider, (api) =>
          api[call]({ ...release(at, 1), branchId: ids.branchOther })
        )
      ).toEqual({ code: 'FORBIDDEN', message: 'CROSS_BRANCH_REFERENCE' });
    }
    expect(await units(at)).toEqual({ saleable: 10, held: 10 });
    // Row-level security: the other business cannot read who holds what here.
    const seen = await withTenantDb(ids.orgB, (db) =>
      db.pharmacyQuarantineHoldEntry.count({ where: { inventoryLotId: at.lotId } })
    );
    expect(seen).toBe(0);
  });

  it('records goods refused at receiving as an inventory hold', async () => {
    const at = await stock('goods-in-shelf', 5);
    const held = await withTenantDb(ids.orgA, async (db) => {
      const lot = await db.pharmacyInventoryLot.findFirstOrThrow({ where: { id: at.lotId } });
      const { lot: received } = await ledger.receiveLot(
        db,
        { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.clerk },
        {
          manufacturingBatchId: lot.manufacturingBatchId,
          packLevelId: lot.packLevelId,
          stockLocationId: at.locationId,
          unitsPerPack: 1,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${tag('goods-in')}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: lot.receivedExpiresAt ?? new Date(Date.now() + 60 * 86_400_000),
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 5,
          idempotencyKey: `receipt-${tag('goods-in')}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
          quarantine: {
            units: 3,
            stockLocationId: at.locationId,
            idempotencyKey: `receipt-q-${tag('goods-in')}`,
            reason: 'Damaged carton',
          },
        }
      );
      return { lotId: received.id, locationId: at.locationId };
    });
    expect(await entries(held)).toEqual([
      expect.objectContaining({
        authority: 'INVENTORY',
        origin: 'GOODS_IN',
        quantityUnits: 3,
        actorId: ids.clerk,
      }),
    ]);
    await act(clerk, (api) => api.releaseQuarantinedPart(release(held, 3)));
    expect(await units(held)).toEqual({ saleable: 8, held: 0 });
  });

  it('records witnessed disposal of free held stock without a monetary journal', async ({
    onTestFinished,
  }) => {
    const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
    const { generateTotpSecret } = await import('@/lib/totp');
    const { encryptSecret } = await import('@/lib/secret-crypto');
    const { fixtureTotp } = await import('../../../tests/fixtures/restaurant-totp');
    vi.stubEnv('PLATFORM_ENCRYPTION_KEY', randomBytes(32).toString('base64'));
    onTestFinished(() => {
      vi.unstubAllEnvs();
    });
    const secret = generateTotpSecret();
    const pin = String(randomInt(1000, 10000));
    const credentialHash = await hashOperatorCredential('PIN', pin);
    await withTenantDb(ids.orgA, async (db) => {
      await db.restaurantStaffProfile.create({
        data: {
          userId: ids.witness,
          displayName: 'Disposal witness',
          credentials: { create: { type: 'PIN', credentialHash } },
        },
      });
      await db.approvalAuthenticator.create({
        data: {
          userId: ids.witness,
          encryptedSecret: encryptSecret(secret),
          enabledAt: new Date(),
        },
      });
    });

    const at = await stock('free-stock', 10, 60, ids.branchA, 0);
    await inventoryHold(at, 10);
    const input = {
      ...position(at),
      disposition: 'QUARANTINE' as const,
      units: 10,
      witnessId: ids.witness,
      reason: 'Damaged free stock',
      evidenceRef: 'Disposal certificate',
      idempotencyKey: tag('disposal'),
    };
    const dispose = (witnessPin: string) =>
      act(clerk, (api) => api.writeOff({ ...input, witnessPin }));
    // This tenant requires the witness's authenticator, even for stock with no book value.
    await expect(dispose(pin)).rejects.toMatchObject({ message: 'COAUTH_REQUIRED' });
    expect(await units(at)).toEqual({ saleable: 0, held: 10 });
    const code = fixtureTotp(secret);
    const { movement, custody } = await dispose(code);
    expect(movement).toMatchObject({
      kind: 'WRITE_OFF',
      disposition: 'QUARANTINE',
      quantityUnits: -10,
    });
    expect(custody).toMatchObject({
      movementId: movement.id,
      witnessId: ids.witness,
      evidenceRef: input.evidenceRef,
    });
    await expect(dispose(code)).rejects.toMatchObject({ message: 'COAUTH_REQUIRED' });
    expect(await units(at)).toEqual({ saleable: 0, held: 0 });
    expect((await entries(at)).at(-1)).toMatchObject({
      origin: 'REMOVED',
      quantityUnits: -10,
      movementId: movement.id,
    });
    await withTenantDb(ids.orgA, async (db) => {
      expect(
        await db.pharmacyStockMovement.count({
          where: { inventoryLotId: at.lotId, kind: 'WRITE_OFF' },
        })
      ).toBe(1);
      expect(await db.pharmacyCustodyRecord.count({ where: { movementId: movement.id } })).toBe(1);
      expect(
        await db.financeJournalEntry.count({
          where: { sourceKind: 'PHARMACY_STOCK_WRITE_OFF', sourceId: movement.id },
        })
      ).toBe(0);
      const audit = await db.auditLog.findFirstOrThrow({
        where: { targetId: movement.id, action: 'pharmacy.writeOffWitnessConfirmed' },
      });
      expect(audit.metadata).toMatchObject({ witnessId: ids.witness, pinVerified: true });
    });
  });

  it('never lets a write-off turn what is left of a safety hold into an inventory hold', async () => {
    const at = await stock('write-off', 20);
    await safetyHold(at, 6);
    await inventoryHold(at, 4);
    // Four held units are destroyed. They come off the inventory hold first.
    await withTenantDb(ids.orgA, (db) =>
      operations.writeOff(
        db,
        { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.clerk },
        {
          inventoryLotId: at.lotId,
          stockLocationId: at.locationId,
          units: 4,
          witnessId: ids.witness,
          reason: 'Destroyed',
          evidenceRef: 'certificate',
          idempotencyKey: tag('write-off'),
          disposition: 'QUARANTINE',
        }
      )
    );
    expect(await units(at)).toEqual({ saleable: 10, held: 6 });
    expect((await entries(at)).at(-1)).toEqual(
      expect.objectContaining({
        authority: 'INVENTORY',
        origin: 'REMOVED',
        quantityUnits: -4,
        actorId: ids.clerk,
      })
    );
    expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(at, 1)))).toEqual(
      SAFETY_HOLD
    );
    expect(await units(at)).toEqual({ saleable: 10, held: 6 });
  });

  it('keeps the hold entries append-only and the per-authority balance non-negative', async () => {
    const at = await stock('append-only', 20);
    await safetyHold(at, 5);
    const attempt = (work: (db: ScopedDb) => Promise<unknown>) =>
      withTenantDb(ids.orgA, work).then(
        () => 'resolved',
        (error: Error) => error.message
      );
    const where = { organizationId: ids.orgA, inventoryLotId: at.lotId };
    expect(
      await attempt((db) =>
        db.pharmacyQuarantineHoldEntry.updateMany({ where, data: { authority: 'INVENTORY' } })
      )
    ).toContain('append-only');
    expect(await attempt((db) => db.pharmacyQuarantineHoldEntry.deleteMany({ where }))).toContain(
      'append-only'
    );
    // A forged inventory release of units inventory never held is refused by the database.
    expect(
      await attempt((db) =>
        db.pharmacyQuarantineHoldEntry.create({
          data: {
            branchId: ids.branchA,
            inventoryLotId: at.lotId,
            stockLocationId: at.locationId,
            authority: 'INVENTORY',
            origin: 'REMOVED',
            quantityUnits: -5,
          },
        })
      )
    ).toContain('exceeds the units this authority holds');
    // And nobody places a safety hold in inventory's name.
    expect(
      await attempt((db) =>
        db.pharmacyQuarantineHoldEntry.create({
          data: {
            branchId: ids.branchA,
            inventoryLotId: at.lotId,
            stockLocationId: at.locationId,
            authority: 'INVENTORY',
            origin: 'MANUAL',
            quantityUnits: 5,
            actorId: ids.clerk,
            movementId: 'missing',
          },
        })
      )
    ).not.toBe('resolved');
    expect(await entries(at)).toHaveLength(1);
  });
});

describeIfDatabase('DEV-1070 a batch received under an open all-batches DRAP recall', () => {
  const officerScope = { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.officer };
  const RECALLED_RELEASE = {
    code: 'FORBIDDEN',
    message:
      'This stock belongs to a recalled batch. Only someone with the safety permission can release it.',
  };
  const RECALLED_COUNT = {
    code: 'FORBIDDEN',
    message:
      'This count adds units to a recalled batch. Count it again without that batch: pharmacy safety handles recalled stock.',
  };
  const OPEN_RECALL = {
    code: 'CONFLICT',
    message: 'Close the open recall before reactivating this batch.',
  };

  type Recall = 'legacy' | 'legacy-flagless' | 'named';

  /**
   * Batch A of a saleable medicine is recalled by a DRAP recall: `legacy` is the one-batch
   * notice develop made from a recall that named no batch while the medicine had one batch
   * (`legacy-flagless` is that draft from before the batchesNamed flag), and `named` is a
   * recall that names A. Batch C then arrives at the same shelf: 100 units accepted and 10
   * rejected as damaged, which the receiver holds.
   */
  async function receivedUnderRecall(label: string, recall: Recall) {
    const a = await stock(label, 20);
    const drap = await import('@/lib/pharmacy/drap-monitoring');
    return withTenantDb(ids.orgA, async (db) => {
      const lotA = await db.pharmacyInventoryLot.findUniqueOrThrow({
        where: { id: a.lotId },
        include: { batch: true },
      });
      const medicineId = lotA.batch.medicineId;
      const registration = tag('registration');
      await db.medicine.update({
        where: { id: medicineId },
        data: { drapRegistrationNumber: registration, saleable: true, otc: true },
      });
      const draft = await drap.ingestDrapNotice(db, officerScope, 'MANUAL', {
        kind: 'RECALL',
        sourceReference: tag('notice'),
        drapRegistrationNumber: registration,
        ...(recall === 'named' ? { batchNumbers: [lotA.batch.batchNumber!] } : {}),
        reason: 'Synthetic quality investigation',
      });
      let noticeId: string;
      if (recall === 'named') {
        noticeId = (await drap.confirmDrapRecall(db, officerScope, draft.id)).recallNoticeId!;
      } else {
        // The decision develop made: the notice owns only the batch the medicine had.
        const notice = await operations.createRecall(db, officerScope, {
          batchId: lotA.batch.id,
          reference: draft.sourceReference,
          reason: 'Synthetic quality investigation',
        });
        await db.pharmacyDrapIngest.update({
          where: { id: draft.id },
          data: {
            recallNoticeId: notice.id,
            reviewStatus: 'CONFIRMED',
            reviewedById: ids.officer,
            reviewedAt: new Date(),
          },
        });
        if (recall === 'legacy-flagless')
          await db.$executeRaw`UPDATE pharmacy_drap_ingests SET "matchDetails" = "matchDetails" - 'batchesNamed' WHERE id = ${draft.id}`;
        noticeId = notice.id;
      }
      const expiresAt = lotA.batch.expiresAt!;
      const batchC = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ids.orgA,
          medicineId,
          batchNumber: `C-${tag(label)}`,
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      const { lot } = await ledger.receiveLot(
        db,
        { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.clerk },
        {
          manufacturingBatchId: batchC.id,
          packLevelId: lotA.packLevelId,
          stockLocationId: a.locationId,
          unitsPerPack: 1,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${tag(label)}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: expiresAt,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 100,
          idempotencyKey: `receipt-${tag(label)}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
          quarantine: {
            units: 10,
            stockLocationId: a.locationId,
            idempotencyKey: `rejected-${tag(label)}`,
            reason: 'Damaged in transit',
          },
        }
      );
      return {
        medicineId,
        noticeId,
        batchAId: lotA.batch.id,
        batchId: batchC.id,
        c: { lotId: lot.id, locationId: a.locationId } satisfies Stock,
      };
    });
  }

  const batchState = (batchId: string) =>
    withTenantDb(ids.orgA, async (db) => {
      const batch = await db.pharmacyManufacturingBatch.findUniqueOrThrow({
        where: { id: batchId },
      });
      return batch.state;
    });

  /** A sale of `requiredUnits` of the medicine at branch A, in its own transaction. */
  function sell(medicineId: string, requiredUnits: number) {
    return withTenantDb(ids.orgA, (db) =>
      ledger.allocateForSale(db, officerScope, {
        medicineId,
        requiredUnits,
        at: new Date(),
        idempotencyKeyPrefix: tag('sale'),
      })
    );
  }

  it.each(['legacy', 'legacy-flagless'] as const)(
    'keeps batch C and all its units off sale until a safety user reactivates it after the %s notice closes',
    async (recall) => {
      const { medicineId, noticeId, batchAId, batchId, c } = await receivedUnderRecall(
        'legacy-root',
        recall
      );
      expect(await batchState(batchId)).toBe('RECALLED');
      // 100 accepted units the recall holds, 10 rejected units the receiver holds.
      expect(await units(c)).toEqual({ saleable: 0, held: 110 });
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });

      // A stock clerk cannot release the 10 rejected units.
      expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(c, 10)))).toEqual(
        RECALLED_RELEASE
      );
      // Nor does a count of the 100 units on the shelf post them as available stock.
      const count = await act(clerk, (api) =>
        api.createCount({
          branchId: ids.branchA,
          varianceThreshold: 1000,
          readings: [
            {
              inventoryLotId: c.lotId,
              stockLocationId: c.locationId,
              countedSealedPacks: 100,
              countedLooseUnits: 0,
            },
          ],
        })
      );
      expect(count.lines).toEqual([expect.objectContaining({ varianceUnits: 100 })]);
      expect(
        await refusal(clerk, (api) =>
          api.approveCount({
            branchId: ids.branchA,
            countId: count.id,
            idempotencyKeyPrefix: tag('count'),
            varianceReason: 'Found on the shelf',
          })
        )
      ).toEqual(RECALLED_COUNT);
      expect(await units(c)).toEqual({ saleable: 0, held: 110 });

      // Someone with the safety permission may release the 10, and they still cannot be sold.
      await act(both, (api) => api.releaseQuarantinedPart(release(c, 10)));
      expect(await units(c)).toEqual({ saleable: 10, held: 100 });
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });

      // Reactivation needs the safety permission, and only once the notice is closed.
      const reactivate = (api: InventoryCaller) =>
        api.setBatchState({
          manufacturingBatchId: batchId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        });
      expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);
      expect(await refusal(officer, reactivate)).toEqual(OPEN_RECALL);
      expect(await batchState(batchId)).toBe('RECALLED');
      await act(officer, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: noticeId })
      );
      await act(officer, (api) => api.closeRecall({ recallNoticeId: noticeId }));
      // Closing the notice releases no batch, including one received while it was open.
      expect(await batchState(batchId)).toBe('RECALLED');

      const audit = (await import('@/server/audit')).recordTrpcAudit as unknown as ReturnType<
        typeof vi.fn
      >;
      audit.mockClear();
      await act(officer, reactivate);
      expect(await batchState(batchId)).toBe('ACTIVE');
      expect(audit).toHaveBeenCalledWith(
        expect.objectContaining({
          path: 'setBatchState',
          type: 'mutation',
          outcome: 'SUCCESS',
          input: { manufacturingBatchId: batchId, state: 'ACTIVE', reason: RELEASE_REASON },
        })
      );
      expect(await batchState(batchAId)).toBe('RECALLED');
      await act(officer, (api) =>
        api.setBatchState({
          manufacturingBatchId: batchAId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        })
      );
      // Batch A's 20 and batch C's released 10 are now on sale; the recall still holds the 100.
      const sale = await sell(medicineId, 30);
      expect(sale.allocations).toContainEqual(
        expect.objectContaining({ inventoryLotId: c.lotId, units: 10 })
      );
      expect(await units(c)).toEqual({ saleable: 0, held: 100 });
    }
  );

  it.each(['drap-named', 'manual-batch', 'manual-medicine'] as const)(
    'keeps batch C recalled when a %s recall covering it closes while the old root is open',
    async (second) => {
      const { medicineId, noticeId, batchId, c } = await receivedUnderRecall(
        `second-${second}`,
        'legacy'
      );
      expect(await batchState(batchId)).toBe('RECALLED');
      expect(await units(c)).toEqual({ saleable: 0, held: 110 });
      const reference = tag('second');
      const reason = 'Synthetic second recall';
      let secondId: string;
      if (second === 'drap-named') {
        // A DRAP alert holds only available units, so a safety user first releases the 10
        // rejected units. The alert naming C then holds them, and reversing it returns them.
        await act(both, (api) => api.releaseQuarantinedPart(release(c, 10)));
        const drap = await import('@/lib/pharmacy/drap-monitoring');
        secondId = await withTenantDb(ids.orgA, async (db) => {
          const batch = await db.pharmacyManufacturingBatch.findUniqueOrThrow({
            where: { id: batchId },
            include: { medicine: true },
          });
          const draft = await drap.ingestDrapNotice(db, officerScope, 'MANUAL', {
            kind: 'RECALL',
            sourceReference: reference,
            drapRegistrationNumber: batch.medicine.drapRegistrationNumber!,
            batchNumbers: [batch.batchNumber!],
            reason,
          });
          return (await drap.confirmDrapRecall(db, officerScope, draft.id)).recallNoticeId!;
        });
        expect(await units(c)).toEqual({ saleable: 0, held: 110 });
        await act(officer, (api) =>
          api.reverseDrapRecall({ recallNoticeId: secondId, reason: 'Synthetic clearance' })
        );
      } else {
        const target = second === 'manual-batch' ? { batchId } : { medicineId };
        secondId = (await act(officer, (api) =>
          api.createRecall({ ...target, reference, reason })
        ))!.id;
        await act(officer, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: secondId })
        );
        await act(officer, (api) => api.closeRecall({ recallNoticeId: secondId }));
      }
      expect(
        await withTenantDb(ids.orgA, (db) =>
          db.pharmacyRecallNotice.findUniqueOrThrow({ where: { id: secondId } })
        )
      ).toMatchObject({ status: 'CLOSED' });
      // The old root still covers C: the second recall's end does not reactivate it.
      expect(await batchState(batchId)).toBe('RECALLED');
      const released = second === 'drap-named' ? 10 : 0;
      expect(await units(c)).toEqual({ saleable: released, held: 110 - released });
      if (second !== 'drap-named')
        expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(c, 10)))).toEqual(
          RECALLED_RELEASE
        );
      const count = await act(clerk, (api) =>
        api.createCount({
          branchId: ids.branchA,
          varianceThreshold: 1000,
          readings: [
            {
              inventoryLotId: c.lotId,
              stockLocationId: c.locationId,
              countedSealedPacks: released + 100,
              countedLooseUnits: 0,
            },
          ],
        })
      );
      expect(count.lines).toEqual([expect.objectContaining({ varianceUnits: 100 })]);
      expect(
        await refusal(clerk, (api) =>
          api.approveCount({
            branchId: ids.branchA,
            countId: count.id,
            idempotencyKeyPrefix: tag('count'),
            varianceReason: 'Found on the shelf',
          })
        )
      ).toEqual(RECALLED_COUNT);
      expect(await units(c)).toEqual({ saleable: released, held: 110 - released });
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });

      const reactivate = (api: InventoryCaller) =>
        api.setBatchState({
          manufacturingBatchId: batchId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        });
      expect(await refusal(officer, reactivate)).toEqual(OPEN_RECALL);
      await act(officer, (api) =>
        api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: noticeId })
      );
      await act(officer, (api) => api.closeRecall({ recallNoticeId: noticeId }));
      expect(await batchState(batchId)).toBe('RECALLED');
      expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);
      await act(officer, reactivate);
      expect(await batchState(batchId)).toBe('ACTIVE');
    }
  );

  /**
   * Batch A of a saleable medicine is under an open recall a safety user created by hand:
   * `medicine` covers every batch of the medicine, `batch` names A alone. Batch C then
   * arrives at the same shelf: 100 units accepted and 10 rejected, which the receiver holds.
   */
  async function receivedUnderManualRecall(label: string, target: 'medicine' | 'batch') {
    const a = await stock(label, 20);
    const lotA = await withTenantDb(ids.orgA, (db) =>
      db.pharmacyInventoryLot.findUniqueOrThrow({
        where: { id: a.lotId },
        include: { batch: true },
      })
    );
    const medicineId = lotA.batch.medicineId;
    await withTenantDb(ids.orgA, (db) =>
      db.medicine.update({ where: { id: medicineId }, data: { saleable: true, otc: true } })
    );
    const noticeId = (await act(officer, (api) =>
      api.createRecall({
        ...(target === 'medicine' ? { medicineId } : { batchId: lotA.batch.id }),
        reference: tag('manual'),
        reason: 'Synthetic manual recall',
      })
    ))!.id;
    return withTenantDb(ids.orgA, async (db) => {
      const expiresAt = lotA.batch.expiresAt!;
      const batchC = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ids.orgA,
          medicineId,
          batchNumber: `C-${tag(label)}`,
          expiresAt,
          expiryPrecision: 'DAY',
        },
      });
      const { lot } = await ledger.receiveLot(
        db,
        { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.clerk },
        {
          manufacturingBatchId: batchC.id,
          packLevelId: lotA.packLevelId,
          stockLocationId: a.locationId,
          unitsPerPack: 1,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${tag(label)}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: expiresAt,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 100,
          idempotencyKey: `receipt-${tag(label)}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
          quarantine: {
            units: 10,
            stockLocationId: a.locationId,
            idempotencyKey: `rejected-${tag(label)}`,
            reason: 'Damaged in transit',
          },
        }
      );
      return {
        medicineId,
        noticeId,
        batchAId: lotA.batch.id,
        batchId: batchC.id,
        c: { lotId: lot.id, locationId: a.locationId } satisfies Stock,
      };
    });
  }

  it.each([false, true])(
    'closes a recall without releasing its batch (another recall is open: %s)',
    async (overlap) => {
      const at = await stock('explicit-batch-release', 20);
      const {
        manufacturingBatchId: batchId,
        batch: { medicineId },
      } = await withTenantDb(ids.orgA, (db) =>
        db.pharmacyInventoryLot.findUniqueOrThrow({
          where: { id: at.lotId },
          include: { batch: true },
        })
      );
      const open = (target: { batchId: string } | { medicineId: string }) =>
        act(officer, (api) =>
          api.createRecall({ ...target, reference: tag('notice'), reason: 'Synthetic recall' })
        );
      const first = await open({ batchId });
      const other = overlap ? await open({ medicineId }) : null;
      const readBatch = () =>
        withTenantDb(ids.orgA, (db) =>
          db.pharmacyManufacturingBatch.findUniqueOrThrow({ where: { id: batchId } })
        );
      const close = async (recallNoticeId: string) => {
        await act(officer, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId })
        );
        await expect(
          act(officer, (api) => api.closeRecall({ recallNoticeId }))
        ).resolves.toMatchObject({
          status: 'CLOSED',
          closedById: ids.officer,
          closedAt: expect.any(Date),
        });
      };
      const reactivate = (api: InventoryCaller) =>
        api.setBatchState({
          manufacturingBatchId: batchId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        });
      const blocked = await readBatch();
      expect(blocked).toMatchObject({ state: 'RECALLED', releasedAt: null, releasedByName: null });
      const heldStock = await units(at);
      await close(first.id);
      expect(await readBatch()).toEqual(blocked);
      expect(await units(at)).toEqual(heldStock);
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
      expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);

      if (other) {
        expect(await refusal(both, reactivate)).toEqual(OPEN_RECALL);
        expect(await readBatch()).toEqual(blocked);
        expect(
          await withTenantDb(ids.orgA, (db) =>
            db.pharmacyRecallNotice.findUniqueOrThrow({ where: { id: other.id } })
          )
        ).toMatchObject({ status: 'OPEN', closedAt: null });
        await close(other.id);
        expect(await readBatch()).toEqual(blocked);
        await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
      }

      const startedAt = Date.now();
      await act(both, reactivate);
      const released = await readBatch();
      expect(released).toMatchObject({
        state: 'ACTIVE',
        releasedById: ids.both,
        releasedByName: `Person ${ids.both}`,
        releasedAt: expect.any(Date),
      });
      expect(released.releasedAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
      expect(released.releasedAt!.getTime()).toBeLessThanOrEqual(Date.now());
      // A second click by a different safety user is refused, not a new release.
      expect(await refusal(officer, reactivate)).toEqual(ALREADY_RELEASED);
      expect(await readBatch()).toMatchObject({
        releasedById: released.releasedById,
        releasedByName: released.releasedByName,
        releasedAt: released.releasedAt,
      });
      const sale = await sell(medicineId, 1);
      expect(sale.allocations).toEqual([
        expect.objectContaining({ inventoryLotId: at.lotId, units: 1 }),
      ]);
    }
  );

  it.each([false, true])(
    'reverses DRAP ledger movements but still refuses sale (another recall is open: %s)',
    async (overlap) => {
      const at = await stock('reverse-without-batch-release', 20);
      const drap = await import('@/lib/pharmacy/drap-monitoring');
      const { batchId, medicineId, noticeId } = await withTenantDb(ids.orgA, async (db) => {
        const { batch } = await db.pharmacyInventoryLot.findUniqueOrThrow({
          where: { id: at.lotId },
          include: { batch: true },
        });
        const drapRegistrationNumber = tag('registration');
        await db.medicine.update({
          where: { id: batch.medicineId },
          data: { drapRegistrationNumber },
        });
        const draft = await drap.ingestDrapNotice(db, officerScope, 'MANUAL', {
          kind: 'RECALL',
          sourceReference: tag('notice'),
          drapRegistrationNumber,
          reason: 'Synthetic DRAP recall',
        });
        const confirmed = await drap.confirmDrapRecall(db, officerScope, draft.id);
        return {
          batchId: batch.id,
          medicineId: batch.medicineId,
          noticeId: confirmed.recallNoticeId!,
        };
      });
      const other = overlap
        ? await act(officer, (api) =>
            api.createRecall({
              batchId,
              reference: tag('independent-recall'),
              reason: 'Independent synthetic recall',
            })
          )
        : null;
      const readBatch = () =>
        withTenantDb(ids.orgA, (db) =>
          db.pharmacyManufacturingBatch.findUniqueOrThrow({ where: { id: batchId } })
        );
      const reactivate = (api: InventoryCaller) =>
        api.setBatchState({
          manufacturingBatchId: batchId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        });
      const blocked = await readBatch();
      expect(blocked).toMatchObject({
        state: 'RECALLED',
        releasedById: null,
        releasedByName: null,
        releasedAt: null,
      });
      expect(await units(at)).toEqual({ saleable: 0, held: 20 });

      const reason = 'Synthetic regulator withdrawal of the DRAP notice';
      await expect(
        act(officer, (api) => api.reverseDrapRecall({ recallNoticeId: noticeId, reason }))
      ).resolves.toMatchObject({
        status: 'CLOSED',
        closedById: ids.officer,
        closedAt: expect.any(Date),
      });
      expect(await units(at)).toEqual({ saleable: 20, held: 0 });
      const reversals = await withTenantDb(ids.orgA, (db) =>
        db.pharmacyRecallQuarantineAction.findMany({ where: { recallNoticeId: noticeId } })
      );
      expect(reversals).toEqual([
        expect.objectContaining({
          reversedById: ids.officer,
          reversedAt: expect.any(Date),
          reversalReason: reason,
        }),
      ]);
      // AVAILABLE is a ledger disposition, not permission to sell a recalled batch.
      expect(await readBatch()).toEqual(blocked);
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
      expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);
      if (other) {
        expect(await refusal(both, reactivate)).toEqual(OPEN_RECALL);
        expect(await readBatch()).toEqual(blocked);
        await act(officer, (api) =>
          api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId: other.id })
        );
        await act(officer, (api) => api.closeRecall({ recallNoticeId: other.id }));
        await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
      }

      const pharmacist = await withTenantDb(ids.orgA, (db) =>
        db.user.findUniqueOrThrow({ where: { id: ids.both }, select: { name: true } })
      );
      const startedAt = Date.now();
      await act(both, reactivate);
      const finishedAt = Date.now();
      const released = await readBatch();
      expect(released).toMatchObject({
        id: batchId,
        state: 'ACTIVE',
        releasedById: ids.both,
        releasedByName: pharmacist.name,
        releasedAt: expect.any(Date),
      });
      expect(released.releasedAt!.getTime()).toBeGreaterThanOrEqual(startedAt);
      expect(released.releasedAt!.getTime()).toBeLessThanOrEqual(finishedAt);
      expect((await sell(medicineId, 1)).allocations).toEqual([
        expect.objectContaining({ inventoryLotId: at.lotId, units: 1 }),
      ]);
    }
  );

  it('recalls a batch received while a manual medicine-wide recall is open', async () => {
    const { medicineId, batchId, c } = await receivedUnderManualRecall('manual-wide', 'medicine');
    expect(
      await withTenantDb(ids.orgA, (db) =>
        db.pharmacyManufacturingBatch.findUniqueOrThrow({ where: { id: batchId } })
      )
    ).toMatchObject({ state: 'RECALLED', stateReason: 'Synthetic manual recall' });
    // No unit of the medicine can be sold: neither batch A's 20 nor batch C's 100.
    await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
    // The receiver's hold on the 10 rejected units is now pharmacy safety's to release.
    expect(await refusal(clerk, (api) => api.releaseQuarantinedPart(release(c, 10)))).toEqual(
      RECALLED_RELEASE
    );
    // Reactivation is refused, even to a safety user, while the recall is open.
    const reactivate = (api: InventoryCaller) =>
      api.setBatchState({ manufacturingBatchId: batchId, state: 'ACTIVE', reason: RELEASE_REASON });
    expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);
    expect(await refusal(officer, reactivate)).toEqual(OPEN_RECALL);
    expect(await batchState(batchId)).toBe('RECALLED');
    await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
  });

  it('leaves a batch received under a manual recall that names another batch as it was', async () => {
    const { medicineId, batchId, c } = await receivedUnderManualRecall('manual-batch', 'batch');
    expect(await batchState(batchId)).toBe('ACTIVE');
    expect(await units(c)).toEqual({ saleable: 100, held: 10 });
    const sale = await sell(medicineId, 100);
    expect(sale.allocations).toEqual([expect.objectContaining({ inventoryLotId: c.lotId })]);
  });

  it.each([
    ['closing the regulator notice, then the manual one', ['regulator', 'manual'], 'close'],
    ['closing the manual notice, then the regulator one', ['manual', 'regulator'], 'close'],
    [
      'reversing the regulator notice, then closing the manual one',
      ['regulator', 'manual'],
      'reverse',
    ],
    [
      'closing the manual notice, then reversing the regulator one',
      ['manual', 'regulator'],
      'reverse',
    ],
  ] as const)(
    'keeps every batch two all-batches recalls covered recalled after %s',
    async (_label, order, regulatorEnd) => {
      // The regulator's all-batches notice recalls A and, on receipt, C. A manual
      // medicine-wide recall then covers both batches as well.
      const { medicineId, noticeId, batchId } = await receivedUnderRecall(
        `two-${order[0]}-${regulatorEnd}`,
        'legacy'
      );
      const manualId = (await act(officer, (api) =>
        api.createRecall({
          medicineId,
          reference: tag('manual'),
          reason: 'Synthetic manual recall',
        })
      ))!.id;
      const states = () =>
        withTenantDb(ids.orgA, async (db) =>
          (await db.pharmacyManufacturingBatch.findMany({ where: { medicineId } })).map(
            (batch) => batch.state
          )
        );
      const end = async (which: 'regulator' | 'manual') => {
        const recallNoticeId = which === 'regulator' ? noticeId : manualId;
        if (which === 'regulator' && regulatorEnd === 'reverse') {
          await act(officer, (api) =>
            api.reverseDrapRecall({ recallNoticeId, reason: 'Synthetic clearance' })
          );
        } else {
          await act(officer, (api) =>
            api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId })
          );
          await act(officer, (api) => api.closeRecall({ recallNoticeId }));
        }
        expect(
          await withTenantDb(ids.orgA, (db) =>
            db.pharmacyRecallNotice.findUniqueOrThrow({ where: { id: recallNoticeId } })
          )
        ).toMatchObject({ status: 'CLOSED' });
      };
      const reactivate = (api: InventoryCaller) =>
        api.setBatchState({
          manufacturingBatchId: batchId,
          state: 'ACTIVE',
          reason: RELEASE_REASON,
        });

      await end(order[0]);
      // The other all-batches notice is still open.
      expect(await states()).toEqual(['RECALLED', 'RECALLED']);
      expect(await refusal(officer, reactivate)).toEqual(OPEN_RECALL);

      await end(order[1]);
      // No recall is open any more, yet neither batch went back on sale by itself.
      expect(
        await withTenantDb(ids.orgA, (db) =>
          db.pharmacyRecallNotice.count({
            where: { status: 'OPEN', id: { in: [noticeId, manualId] } },
          })
        )
      ).toBe(0);
      expect(await states()).toEqual(['RECALLED', 'RECALLED']);
      await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });

      // Only a safety user puts a batch back on sale, one batch at a time.
      expect(await refusal(clerk, reactivate)).toEqual(NO_PERMISSION);
      expect(await batchState(batchId)).toBe('RECALLED');
      await act(officer, reactivate);
      expect(await batchState(batchId)).toBe('ACTIVE');
      expect((await states()).sort()).toEqual(['ACTIVE', 'RECALLED']);
    }
  );

  it('keeps such a batch recalled when a later recall naming it opens and closes', async () => {
    const { medicineId, noticeId, batchId } = await receivedUnderRecall('two-then-named', 'legacy');
    const close = async (recallNoticeId: string) => {
      await act(officer, (api) => api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId }));
      await act(officer, (api) => api.closeRecall({ recallNoticeId }));
    };
    const open = async (target: { medicineId: string } | { batchId: string }) =>
      (await act(officer, (api) =>
        api.createRecall({ ...target, reference: tag('manual'), reason: 'Synthetic manual recall' })
      ))!.id;
    const manualId = await open({ medicineId });
    await close(noticeId);
    await close(manualId);
    expect(await batchState(batchId)).toBe('RECALLED');
    // A recall of batch C alone comes and goes; the batch still waits for a safety user.
    await close(await open({ batchId }));
    expect(await batchState(batchId)).toBe('RECALLED');
    await expect(sell(medicineId, 1)).rejects.toMatchObject({ reason: 'BLOCKED_STOCK' });
    await act(officer, (api) =>
      api.setBatchState({ manufacturingBatchId: batchId, state: 'ACTIVE', reason: RELEASE_REASON })
    );
    expect(await batchState(batchId)).toBe('ACTIVE');
  });

  it('leaves a batch received under a recall that names another batch as it was', async () => {
    const { medicineId, batchId, c } = await receivedUnderRecall('named-batch', 'named');
    expect(await batchState(batchId)).toBe('ACTIVE');
    expect(await units(c)).toEqual({ saleable: 100, held: 10 });
    expect(
      await withTenantDb(ids.orgA, (db) =>
        db.pharmacyRecallQuarantineAction.count({ where: { inventoryLotId: c.lotId } })
      )
    ).toBe(0);
    // The receiver's hold on the rejected units is still the stock clerk's to release.
    await act(clerk, (api) => api.releaseQuarantinedPart(release(c, 10)));
    expect(await units(c)).toEqual({ saleable: 110, held: 0 });
    const sale = await sell(medicineId, 110);
    expect(sale.allocations).toEqual([expect.objectContaining({ inventoryLotId: c.lotId })]);
  });
});

describeIfDatabase('RC1 a pharmacist releases a recalled batch with a reason', () => {
  const OPEN = {
    code: 'CONFLICT',
    message: 'Close the open recall before reactivating this batch.',
  };
  async function recalledBatch(label: string) {
    const at = await stock(label, 20);
    const { manufacturingBatchId: batchId, batch } = await withTenantDb(ids.orgA, (db) =>
      db.pharmacyInventoryLot.findUniqueOrThrow({
        where: { id: at.lotId },
        include: { batch: true },
      })
    );
    const open = (target: { batchId: string } | { medicineId: string }) =>
      act(officer, (api) =>
        api.createRecall({ ...target, reference: tag('rc1'), reason: 'Synthetic recall' })
      );
    const close = async (recallNoticeId: string) => {
      await act(officer, (api) => api.acknowledgeRecall({ branchId: ids.branchA, recallNoticeId }));
      await act(officer, (api) => api.closeRecall({ recallNoticeId }));
    };
    const read = () =>
      withTenantDb(ids.orgA, (db) =>
        db.pharmacyManufacturingBatch.findUniqueOrThrow({ where: { id: batchId } })
      );
    const release = (reason?: string) => (api: InventoryCaller) =>
      api.setBatchState({ manufacturingBatchId: batchId, state: 'ACTIVE', reason });
    return { at, batchId, medicineId: batch.medicineId, open, close, read, release };
  }

  it('requires a reason of 5 to 500 characters and leaves the batch blocked without one', async () => {
    const { batchId, medicineId, open, close, read, release } = await recalledBatch('rc1-reason');
    await close((await open({ batchId })).id);
    for (const reason of [undefined, '', '    ', 'no', ' abc ', 'x'.repeat(501)]) {
      const outcome = await refusal(officer, release(reason));
      expect(outcome).toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(await read()).toMatchObject({ state: 'RECALLED', releasedAt: null });
    await expect(
      withTenantDb(ids.orgA, (db) =>
        db.pharmacyManufacturingBatch.count({ where: { id: batchId, state: 'RECALLED' } })
      )
    ).resolves.toBe(1);
    expect(medicineId).toBeTruthy();
  });

  it('writes the trimmed reason and the releaser into the audit entry and the batch', async () => {
    const { batchId, open, close, read } = await recalledBatch('rc1-audit');
    await close((await open({ batchId })).id);
    await act(officer, (api) =>
      api.setBatchState({
        manufacturingBatchId: batchId,
        state: 'ACTIVE',
        reason: '   Supplier cleared the batch in writing   ',
      })
    );
    // Read the STORED audit row: it is written in the release's own transaction.
    const rows = await withTenantDb(ids.orgA, (db) =>
      db.auditLog.findMany({
        where: { action: 'pharmacy.batch.release', targetId: batchId },
      })
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      actorId: ids.officer,
      operation: 'UPDATE',
      targetType: 'PharmacyManufacturingBatch',
      targetId: batchId,
      outcome: 'SUCCESS',
      description: 'Released recalled batch. Reason: Supplier cleared the batch in writing',
      metadata: expect.objectContaining({
        manufacturingBatchId: batchId,
        reason: 'Supplier cleared the batch in writing',
        releasedById: ids.officer,
        releasedByName: `Person ${ids.officer}`,
      }),
    });
    expect(await read()).toMatchObject({
      state: 'ACTIVE',
      releasedById: ids.officer,
      releasedByName: `Person ${ids.officer}`,
      releasedAt: expect.any(Date),
    });
  });

  it('refuses the release while a second recall is open, and names no state change', async () => {
    const { batchId, medicineId, open, close, read, release } = await recalledBatch('rc1-second');
    const first = await open({ batchId });
    const second = await open({ medicineId });
    await close(first.id);
    expect(await refusal(officer, release('Reconciled and checked'))).toEqual(OPEN);
    expect(await read()).toMatchObject({ state: 'RECALLED', releasedAt: null });
    await close(second.id);
    await act(officer, release('Reconciled and checked'));
    expect(await read()).toMatchObject({ state: 'ACTIVE' });
  });

  it('keeps the first releaser when the release is repeated', async () => {
    const { batchId, open, close, read, release } = await recalledBatch('rc1-repeat');
    await close((await open({ batchId })).id);
    await act(officer, release('First release by the safety officer'));
    const first = await read();
    expect(await refusal(both, release('A second person clicks later'))).toEqual(ALREADY_RELEASED);
    expect(await refusal(officer, release('The same person again'))).toEqual(ALREADY_RELEASED);
    const after = await read();
    expect(after).toMatchObject({
      releasedById: ids.officer,
      releasedByName: first.releasedByName,
    });
    expect(after.releasedAt).toEqual(first.releasedAt);
  });

  it('refuses a person without the safety permission and another business', async () => {
    const { batchId, open, close, read, release } = await recalledBatch('rc1-denied');
    await close((await open({ batchId })).id);
    expect(await refusal(clerk, release('The clerk tries to release'))).toEqual(NO_PERMISSION);
    expect(await refusal(outsider, release('Another business tries'))).toMatchObject({
      code: 'NOT_FOUND',
    });
    expect(await read()).toMatchObject({ state: 'RECALLED', releasedAt: null });
  });

  it('lists a blocked batch with its recalls, only at a branch that holds it', async () => {
    const { batchId, medicineId, open, close } = await recalledBatch('rc1-list');
    const first = await open({ batchId });
    const second = await open({ medicineId });
    const { readBlockedBatches } = await import('@/lib/pharmacy/blocked-batches');
    const view = (branchId: string, organizationId = ids.orgA) =>
      withTenantDb(organizationId, (db) => readBlockedBatches(db, { organizationId, branchId }));
    const find = async (branchId: string) =>
      (await view(branchId)).blocked.find((row) => row.batchId === batchId);

    const covered = await find(ids.branchA);
    expect(covered).toMatchObject({ onHandUnits: 20 });
    expect(covered!.recalls.map((recall) => recall.open)).toEqual([true, true]);
    await close(first.id);
    expect((await find(ids.branchA))!.openRecalls).toEqual([
      { reference: expect.any(String), open: true },
    ]);
    await close(second.id);
    const closed = await find(ids.branchA);
    expect(closed!.openRecalls).toEqual([]);
    expect(closed!.recalls).toHaveLength(2);

    expect(await find(ids.branchB)).toBeUndefined();
    expect((await view(ids.branchOther, ids.orgB)).blocked).toEqual([]);

    await act(officer, (api) =>
      api.setBatchState({
        manufacturingBatchId: batchId,
        state: 'ACTIVE',
        reason: 'Closed and reconciled',
      })
    );
    expect(await find(ids.branchA)).toBeUndefined();
    expect((await view(ids.branchA)).released[0]).toMatchObject({
      batchId,
      releasedByName: `Person ${ids.officer}`,
    });
  });

  it('lists a batch covered only by an all-batches DRAP root recall, naming that recall', async () => {
    const { batchId, medicineId, at, close } = await recalledBatch('rc1-list-drap');
    const reference = tag('rc1-drap-root');
    const lotA = await withTenantDb(ids.orgA, (db) =>
      db.pharmacyInventoryLot.findUniqueOrThrow({
        where: { id: at.lotId },
        include: { batch: true },
      })
    );
    // The legacy all-batches root: a one-batch notice (for batch A) made from a DRAP recall that
    // named no batch. It covers every batch of the medicine, including one that arrives later.
    const root = await withTenantDb(ids.orgA, async (db) => {
      const notice = await operations.createRecall(
        db,
        { organizationId: ids.orgA, actorId: ids.officer },
        { batchId, reference, reason: 'Synthetic quality investigation' }
      );
      await db.pharmacyDrapIngest.create({
        data: {
          organizationId: ids.orgA,
          sourceReference: reference,
          adapter: 'MANUAL',
          kind: 'RECALL',
          payloadHash: tag('rc1-drap-payload'),
          matchStatus: 'MATCHED',
          matchDetails: { medicineId, batchesNamed: false },
          recallNoticeId: notice.id,
          reviewStatus: 'CONFIRMED',
          reviewedById: ids.officer,
          reviewedAt: new Date(),
          ingestedById: ids.officer,
        },
      });
      return notice;
    });
    // Batch C is received under the open root and is recalled with no notice of its own.
    const batchC = await withTenantDb(ids.orgA, async (db) => {
      const created = await db.pharmacyManufacturingBatch.create({
        data: {
          organizationId: ids.orgA,
          medicineId,
          batchNumber: `C-${tag('rc1-list-drap')}`,
          expiresAt: lotA.batch.expiresAt!,
          expiryPrecision: 'DAY',
        },
      });
      await ledger.receiveLot(
        db,
        { organizationId: ids.orgA, branchId: ids.branchA, actorId: ids.clerk },
        {
          manufacturingBatchId: created.id,
          packLevelId: lotA.packLevelId,
          stockLocationId: at.locationId,
          unitsPerPack: 1,
          supplierName: 'Distributor Ltd',
          supplierInvoiceRef: `INV-${tag('rc1-list-drap')}`,
          unitCostMinor: 1200,
          printedMrpMinor: 2000,
          receivedExpiresAt: lotA.batch.expiresAt!,
          receivedExpiryPrecision: 'DAY',
          quantityUnits: 7,
          idempotencyKey: `receipt-${tag('rc1-list-drap')}`,
          receivedAt: new Date('2026-02-01T00:00:00.000Z'),
        }
      );
      await db.pharmacyManufacturingBatch.update({
        where: { id: created.id },
        data: {
          state: 'RECALLED',
          stateReason: 'Covered by the DRAP recall',
          stateChangedAt: new Date(),
        },
      });
      return created;
    });

    const { readBlockedBatches } = await import('@/lib/pharmacy/blocked-batches');
    const find = async () =>
      (
        await withTenantDb(ids.orgA, (db) =>
          readBlockedBatches(db, { organizationId: ids.orgA, branchId: ids.branchA })
        )
      ).blocked.find((row) => row.batchId === batchC.id);

    const covered = await find();
    expect(covered).toMatchObject({ onHandUnits: 7 });
    expect(covered!.openRecalls).toEqual([{ reference, open: true }]);
    // The server refuses the release too, so the list and the write agree.
    await expect(
      act(officer, (api) =>
        api.setBatchState({
          manufacturingBatchId: batchC.id,
          state: 'ACTIVE',
          reason: 'Trying to release early',
        })
      )
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    await close(root.id);
    expect((await find())!.openRecalls).toEqual([]);
    expect((await find())!.recalls).toEqual([{ reference, open: false }]);
  });
});
