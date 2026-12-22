// @vitest-environment node
import { randomBytes } from 'node:crypto';

import { createTRPCUntypedClient, httpBatchLink } from '@trpc/client';
import type { AnyTRPCRouter } from '@trpc/server';
import superjson from 'superjson';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  retirePharmacyRegulatoryRules,
  seedPharmacyRegulatoryProfile,
} from '@/lib/test-support/pharmacy-regulatory';
import type { CounterReplay } from './pharmacy-offline';
import { offlineSaleChain } from '@/lib/test-support/offline-sale-seal';

/** A replay body before the counter's seal is added (`offlineSaleChain`). */
type UnsealedReplay = Omit<CounterReplay, 'seal'> & { seal?: CounterReplay['seal'] };

// Issue real signed receipts in this disposable database while the product stays hard-off.
vi.mock('@/lib/pharmacy/offline-cash-selling', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/offline-cash-selling')>()),
  readOfflineCashSelling: async () => ({ enabled: true, available: true }),
  counterSetAsidesInForce: async () => true,
}));

const TEST_DATABASE_URL = process.env.M8_TEST_RUNTIME_DATABASE_URL ?? process.env.TEST_DATABASE_URL;
if (TEST_DATABASE_URL) process.env.DATABASE_URL = TEST_DATABASE_URL;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');

const describeIfDatabase = TEST_DATABASE_URL ? describe : describe.skip;

const suffix = randomBytes(6).toString('hex');
const ORG_A = `offline_recovery_${suffix}`;

const ACTOR = `user_pharmacist_${suffix}`;
let webUser = { id: ACTOR, role: 'ADMIN' };

/** Branches whose sale-gate regulatory profile is seeded, mapped to the rule-set id. */
const regulatedBranches = new Map<string, string>();

const NOW = new Date(Date.now() - 86_400_000);
const LATER = new Date(Date.now() + 365 * 86_400_000);

type Deps = {
  withTenantDb: (typeof import('@/lib/tenancy/scoped-db'))['withTenantDb'];
  devices: typeof import('@/lib/pharmacy/offline-devices');
};
let deps: Deps;

function inOrg<T>(organizationId: string, work: (db: ScopedDb) => Promise<T>): Promise<T> {
  return deps.withTenantDb(organizationId, work);
}

let unique = 0;
function tag(label: string) {
  unique += 1;
  return `${suffix}-${label}-${unique}`;
}

async function ensureBranch(db: ScopedDb, organizationId: string, branchId: string) {
  await db.pharmacyBranch.createMany({
    data: [
      {
        id: branchId,
        organizationId,
        code: branchId,
        name: `Branch ${branchId}`,
        addressLine: '1 Test Road',
        city: 'Lahore',
        provinceCode: 'PB',
        cashShiftsEnabled: true,
      },
    ],
    skipDuplicates: true,
  });
}

type Scenario = {
  deviceName: string;
  deviceSecret: string;
  organizationId: string;
  branchId: string;
  deviceId: string;
  locationId: string;
  lotId: string;
  medicineId: string;
  packLevelId: string;
  presentationId: string;
};

/**
 * A private branch fixture for one test: one enrolled counter, one stock
 * location, and one lot holding `units` canonical units at 10 per strip.
 */
async function scenario(
  organizationId: string,
  branchId: string,
  label: string
): Promise<Scenario> {
  const units = 100;
  return inOrg(organizationId, async (db) => {
    await ensureBranch(db, organizationId, branchId);
    const scope = { organizationId, branchId, actorId: ACTOR };
    const { device, secret } = await deps.devices.enrollPharmacyCounter(db, scope, {
      name: `Counter ${tag(label)}`,
    });

    const medicine = await db.medicine.create({
      data: {
        organizationId,
        productName: `Paracetamol 500mg ${tag(label)}`,
        productFamily: 'PHARMACEUTICAL',
        saleable: true,
        presentations: { create: { organizationId, presentation: 'Tablet, 10 per strip' } },
      },
      include: { presentations: true },
    });
    const packLevel = await db.packLevel.create({
      data: {
        organizationId,
        presentationId: medicine.presentations[0]!.id,
        versionGroupId: `strip-${tag(label)}`,
        version: 1,
        level: 'STRIP',
        unitsPerParent: 10,
        effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      },
    });
    const location = await db.pharmacyStockLocation.create({
      data: {
        organizationId,
        branchId,
        code: `MAIN-${tag(label)}`,
        name: 'Main store',
        kind: 'STORE',
      },
    });
    const batch = await db.pharmacyManufacturingBatch.create({
      data: {
        organizationId,
        medicineId: medicine.id,
        batchNumber: `B-${tag(label)}`,
        expiresAt: LATER,
        expiryPrecision: 'DAY',
      },
    });
    const lot = await db.pharmacyInventoryLot.create({
      data: {
        organizationId,
        branchId,
        manufacturingBatchId: batch.id,
        packLevelId: packLevel.id,
        unitsPerPack: 10,
        supplierName: `Supplier ${tag(label)}`,
        supplierInvoiceRef: `INV-${tag(label)}`,
        unitCostMinor: 50,
        printedMrpMinor: 1_000,
        receivedExpiresAt: LATER,
        receivedExpiryPrecision: 'DAY',
        receivedAt: NOW,
      },
    });
    // The balance projection is maintained by the ledger trigger from movements,
    // so the fixture stocks the lot the way the product does.
    await db.pharmacyStockMovement.create({
      data: {
        organizationId,
        branchId,
        inventoryLotId: lot.id,
        stockLocationId: location.id,
        kind: 'RECEIPT',
        disposition: 'AVAILABLE',
        quantityUnits: units,
        sealedPackDelta: Math.floor(units / 10),
        looseUnitDelta: units % 10,
        actorId: ACTOR,
        idempotencyKey: `receipt-${tag(label)}`,
        occurredAt: NOW,
      },
    });

    return {
      organizationId,
      branchId,
      deviceId: device.id,
      deviceName: device.name,
      deviceSecret: secret,
      locationId: location.id,
      lotId: lot.id,
      medicineId: medicine.id,
      packLevelId: packLevel.id,
      presentationId: medicine.presentations[0]!.id,
    };
  });
}

function scopeOf(fixture: Scenario) {
  return {
    organizationId: fixture.organizationId,
    branchId: fixture.branchId,
    actorId: ACTOR,
  };
}

function bucketOf(fixture: Scenario) {
  return { inventoryLotId: fixture.lotId, stockLocationId: fixture.locationId };
}

beforeAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const [scopedDb, devices, roleGuard] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('@/lib/pharmacy/offline-devices'),
    import('@/lib/testing/rls-role-guard'),
  ]);
  deps = { withTenantDb: scopedDb.withTenantDb, devices };
  await roleGuard.assertRlsEnforcingRole(scopedDb.withPlatformDb);
  await scopedDb.withPlatformDb((db) =>
    db.$executeRawUnsafe(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "requireApprovalAuthenticator", "createdAt", "updatedAt")
       SELECT id, id, id, id, 'PHARMACY', 'ACTIVE', 'SHARED', false, now(), now() FROM unnest($1::text[]) AS id
       ON CONFLICT (id) DO NOTHING`,
      [ORG_A]
    )
  );
  await inOrg(ORG_A, async (db) => {
    await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'Pharmacy' } });
    const role = await db.organizationRole.create({
      data: {
        key: 'owner',
        name: 'Owner',
        isSystem: true,
        permissions: { create: [{ capability: '*', effect: 'ALLOW' }] },
      },
    });
    await db.user.create({
      data: {
        id: ACTOR,
        organizationRoleId: role.id,
        status: 'ACTIVE',
        name: 'Offline review supervisor',
        email: `${ACTOR}@example.test`,
        department: 'PHARMACY',
        title: 'Manager',
        role: 'ADMIN',
      },
    });
    const { saveOwnPin } = await import('@/lib/pharmacy/own-pin');
    await saveOwnPin(db, { organizationId: ORG_A, userId: ACTOR, pin: '2651' });
    // DEV-831: the counter operator gate reads the live counter-family grant.
    await db.userPermissionOverride.create({
      data: {
        userId: ACTOR,
        capability: 'pharmacy:counter',
        effect: 'ALLOW',
        reason: 'Offline counter test operator',
      },
    });
  });
}, 180_000);

afterAll(async () => {
  if (!TEST_DATABASE_URL) return;
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  await retirePharmacyRegulatoryRules(withPlatformDb, [...regulatedBranches.values()]);
});

// Mock only the web identity/entitlement boundary; transactions, signatures,
// stock, quota, command log, receipts and forced RLS use migrated PostgreSQL.
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: vi.fn(async () => ({
    organization: { id: ORG_A },
    session: {
      user: {
        ...webUser,
        status: 'ACTIVE',
        department: 'PHARMACY',
        organizationId: ORG_A,
      },
    },
  })),
}));
vi.mock('@/lib/entitlements', () => ({
  resolveOrganizationEntitlements: vi.fn(async () => ({})),
  hasModule: vi.fn(() => true),
}));

vi.mock('@/lib/rate-limit', () => ({
  rateLimit: () => ({ ok: true }),
  clientIp: () => '127.0.0.1',
}));

async function seedOpeningCash(
  db: ScopedDb,
  scope: ReturnType<typeof scopeOf>,
  amountMinor: number
) {
  const { postJournalEntry } = await import('@/lib/finance/journal');
  await db.pharmacyBranch.update({
    where: { id: scope.branchId },
    data: { cashShiftVarianceToleranceMinor: 1000 },
  });
  await postJournalEntry(db, scope, {
    sourceKind: 'PHARMACY_OPENING_LEDGER',
    sourceId: scope.branchId,
    branchId: scope.branchId,
    occurredAt: new Date(),
    idempotencyKey: 'opening:' + scope.branchId,
    description: 'Synthetic opening float',
    lines: [
      { accountCode: 'CASH', side: 'DEBIT', branchId: scope.branchId, amountMinor },
      {
        accountCode: 'OPENING_BALANCE_EQUITY',
        side: 'CREDIT',
        branchId: scope.branchId,
        amountMinor,
      },
    ],
  });
}
async function cashBalances(db: ScopedDb, branchId: string) {
  const balances = { CASH: 0, CASH_OVER_SHORT: 0 };
  for (const row of await db.financeJournalLine.findMany({
    where: { branchId, accountCode: { in: ['CASH', 'CASH_OVER_SHORT'] } },
  })) {
    if (row.accountCode === 'CASH' || row.accountCode === 'CASH_OVER_SHORT')
      balances[row.accountCode] += (row.side === 'DEBIT' ? 1 : -1) * row.amountMinor;
  }
  return balances;
}

async function setup(openDrawer = true, openingFloatMinor = 0, registeredName?: string) {
  const fixture = await scenario(ORG_A, tag('branch'), 'recovery');
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  regulatedBranches.set(
    fixture.branchId,
    await seedPharmacyRegulatoryProfile(
      withPlatformDb,
      (work) => inOrg(ORG_A, work),
      fixture.branchId,
      registeredName
    )
  );
  // A UNIT sale requires loose stock; sales never implicitly break a sealed pack.
  const { breakPack } = await import('@/lib/pharmacy/stock-ledger');
  await inOrg(ORG_A, (db) =>
    breakPack(db, scopeOf(fixture), {
      ...bucketOf(fixture),
      requiredLooseUnits: 1,
      idempotencyKey: tag('break-pack'),
      at: new Date(),
    })
  );
  const { openPharmacyDrawer } = await import('@/lib/pharmacy/settlement');
  if (openDrawer)
    await inOrg(ORG_A, (db) =>
      openPharmacyDrawer(db, scopeOf(fixture), {
        deviceId: fixture.deviceId,
        businessDate: new Date(),
        openingFloatMinor,
      })
    );
  const { pharmacyCounterRoute } = await import('./pharmacy-offline');
  let token = '';
  async function call(
    operation: Parameters<typeof pharmacyCounterRoute>[0],
    body: unknown = {},
    headers: Record<string, string> = {}
  ) {
    return pharmacyCounterRoute(operation)(
      new Request(`https://tenant.test/api/pharmacy/counter/${operation}`, {
        method: 'POST',
        headers: {
          authorization: `Bearer ${fixture.deviceSecret}`,
          'x-terminal-session': token,
          ...headers,
        },
        body: JSON.stringify(body),
      })
    );
  }
  async function establish() {
    const established = await call('establish');
    expect(established.status).toBe(201);
    token = (await established.json()).sessionToken;
  }
  await establish();
  const leased = await call('lease', { size: 2 });
  expect(leased.status).toBe(200);
  const lease = await leased.json();
  const granted = await call('quota', { ...bucketOf(fixture), units: 10 });
  expect(granted.status).toBe(200);
  const refreshed = await call('snapshot');
  expect(refreshed.status).toBe(200);
  const { snapshots } = await refreshed.json();
  const rules = snapshots.find((s: { envelope: { kind: string } }) => s.envelope.kind === 'RULES');
  const command: UnsealedReplay = {
    sequence: 1,
    idempotencyKey: tag('command'),
    action: 'CASH_OTC_SALE' as const,
    leasedReceipt: {
      leaseId: lease.id,
      receiptNumber: lease.blockStart,
      originalSaleAt: new Date().toISOString(),
      envelope: rules.envelope,
      signature: rules.signature,
    },
    snapshots,
    lines: [
      {
        medicineId: fixture.medicineId,
        presentationId: fixture.presentationId,
        packLevelId: fixture.packLevelId,
        saleUnit: 'UNIT' as const,
        quantity: 1,
        canonicalUnitsPerSaleUnit: 1,
        ...bucketOf(fixture),
      },
    ],
    amountMinor: 100,
    cashReceivedMinor: 100,
  };
  const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
  // DEV-957 phase 2 (hardening 4): every sale is sealed as the counter seals it at the
  // moment of sale, chained to the sale before it on this counter.
  const chain = offlineSaleChain(scopeOf(fixture), fixture.deviceId, fixture.deviceSecret);
  async function replay(unsealed: UnsealedReplay = command, headers: Record<string, string> = {}) {
    const input = chain.seal(unsealed);
    return call('replay', input, {
      'idempotency-key': input.idempotencyKey,
      'x-command-signature': signPharmacyCommand(
        scopeOf(fixture),
        fixture.deviceId,
        input,
        fixture.deviceSecret
      ),
      'x-receipt-signature': signPharmacyCommand(
        scopeOf(fixture),
        fixture.deviceId,
        input.leasedReceipt,
        fixture.deviceSecret
      ),
      ...headers,
    });
  }
  async function counts() {
    return inOrg(ORG_A, async (db) => ({
      commands: await db.pharmacyOfflineCommand.count({ where: { deviceId: fixture.deviceId } }),
      sales: await db.pharmacySale.count({
        where: { lines: { some: { medicineId: fixture.medicineId } } },
      }),
      consumed: (
        await db.pharmacyDeviceLotQuota.findFirstOrThrow({ where: { deviceId: fixture.deviceId } })
      ).consumedUnits,
      nextNumber: (
        await db.pharmacyReceiptNumberLease.findFirstOrThrow({ where: { id: lease.id } })
      ).nextNumber,
    }));
  }

  const sealed = chain.seal(command);
  async function reject(reason: string) {
    return call(
      'reject',
      { command: sealed, reason },
      {
        'idempotency-key': sealed.idempotencyKey,
        'x-command-signature': signPharmacyCommand(
          scopeOf(fixture),
          fixture.deviceId,
          sealed,
          fixture.deviceSecret
        ),
      }
    );
  }
  function events() {
    return inOrg(ORG_A, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${fixture.branchId},true)`;
      return db.pharmacyOfflineReceiptEvent.findMany({
        where: { deviceId: fixture.deviceId },
        orderBy: { kind: 'asc' },
      });
    });
  }
  return {
    fixture,
    command,
    sealed,
    call,
    replay,
    reject,
    counts,
    events,
    lease,
    chain,
    establish,
  };
}

async function supervisor<T>(
  work: (
    api: ReturnType<(typeof import('./pharmacy-offline'))['pharmacyOfflineRouter']['createCaller']>
  ) => Promise<T>,
  userId = ACTOR,
  role = 'ADMIN',
  support: 'none' | 'support' | 'session-flag' = 'none'
) {
  const { router } = await import('../trpc');
  const { pharmacyOfflineRouter } = await import('./pharmacy-offline');
  const mounted = router({ pharmacyOffline: pharmacyOfflineRouter });
  return inOrg(ORG_A, (db) =>
    work(
      mounted.createCaller({
        db,
        entitlements: {
          organizationId: ORG_A,
          vertical: 'PHARMACY',
          enabledModules: ['pharmacy-core', 'pharmacy-counter'],
          modules: [],
        },
        session: {
          expires: 'later',
          user: {
            id: userId,
            isSupportSession: support === 'session-flag',
            role,
            status: 'ACTIVE',
            department: 'PHARMACY',
            organizationId: ORG_A,
          },
        },
        organization: { id: ORG_A, vertical: 'PHARMACY' },
        support:
          support === 'support'
            ? { supportSessionId: 'support_session_1', platformUserId: 'platform_operator_1' }
            : null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {}, db },
      } as unknown as import('../trpc').TRPCContext).pharmacyOffline
    )
  );
}

describeIfDatabase('Offline receipt recovery through the counter routes', () => {
  it('ignores unauthenticated replay and a broken sale seal', async () => {
    const counter = await setup(false);
    const before = await counter.counts();
    for (const header of ['x-terminal-session', 'x-command-signature', 'x-receipt-signature']) {
      expect((await counter.replay(counter.sealed, { [header]: '' })).status).toBe(401);
    }
    const broken = await counter.replay({
      ...counter.sealed,
      seal: { ...counter.sealed.seal, signature: '0'.repeat(64) },
    });
    expect(broken.status).toBe(409);
    expect(await broken.json()).toEqual({ error: 'offline_chain_broken' });
    expect(await counter.events()).toEqual([]);
    expect(await counter.counts()).toEqual(before);
  });

  it('deduplicates simultaneous refusals and links one manager rejection to the original hash', async () => {
    const counter = await setup(false);
    const { fixture, sealed } = counter;
    const before = await counter.counts();
    const { commandPayloadHash } = await import('@/lib/pharmacy/offline-command-log');
    const receipt = {
      ...scopeOf(fixture),
      deviceId: fixture.deviceId,
      receiptNumber: sealed.leasedReceipt.receiptNumber,
      sequence: sealed.sequence,
      commandKey: sealed.idempotencyKey,
      commandHash: commandPayloadHash(sealed),
      evidence: {},
      createdAt: expect.any(Date),
      id: expect.any(String),
    };
    const refused = { ...receipt, kind: 'REFUSED', reason: 'DRAWER_NOT_OPEN' };
    for (const response of await Promise.all([counter.replay(sealed), counter.replay(sealed)])) {
      expect(response.status).toBe(409);
      expect(await response.json()).toEqual({ error: 'DRAWER_NOT_OPEN' });
    }
    expect(await counter.counts()).toEqual(before);
    const events = await counter.events();
    expect(events).toStrictEqual([refused]);

    const reason = 'Private review note for cashier@example.test';
    const rejected = await counter.reject(reason);
    expect(rejected.status).toBe(200);
    const result = await rejected.json();
    expect(result).toMatchObject({ status: 'REJECTED', replayed: false });
    const { commandId } = result;
    expect(await (await counter.reject(reason)).json()).toEqual({
      commandId,
      status: 'REJECTED',
      replayed: true,
    });
    expect(await counter.events()).toStrictEqual([
      events[0],
      { ...receipt, kind: 'REJECTED', reason: 'MANAGER_REJECTED' },
    ]);
    expect(await counter.counts()).toEqual({
      ...before,
      commands: 1,
      nextNumber: before.nextNumber + 1,
    });
    await inOrg(ORG_A, async (db) => {
      const command = await db.pharmacyOfflineCommand.findFirstOrThrow({
        where: { id: commandId },
      });
      expect(command).toMatchObject({ status: 'REJECTED', payloadHash: receipt.commandHash });
      const audit = await db.auditLog.findMany({
        where: { targetId: commandId },
        select: { action: true, actorId: true, metadata: true },
      });
      expect(audit).toEqual([
        {
          action: 'pharmacyOffline.rejectCommand',
          actorId: ACTOR,
          metadata: {
            branchId: fixture.branchId,
            deviceId: fixture.deviceId,
            sequence: sealed.sequence,
            reason,
          },
        },
      ]);
    });
  });

  it('fails closed and rolls back rejection and audit when receipt history is unavailable', async () => {
    const counter = await setup(false);
    const before = await counter.counts();
    const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
    if (!ownerUrl) throw new Error('PHARMACY_TEST_OWNER_DATABASE_URL is required');
    const { default: pg } = await import('pg');
    const owner = new pg.Client({ connectionString: ownerUrl });
    await owner.connect();
    const guard = `fail_receipt_history_${suffix}`;
    try {
      await owner.query(`
        CREATE FUNCTION ${guard}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
          IF NEW."actorId" = '${ACTOR}' THEN
            RAISE EXCEPTION 'history cannot be written';
          END IF;
          RETURN NEW;
        END $$;
        CREATE TRIGGER ${guard} BEFORE INSERT ON pharmacy_offline_receipt_events
          FOR EACH ROW EXECUTE FUNCTION ${guard}();
      `);
      for (const response of [
        await counter.replay(counter.sealed),
        await counter.reject('Confirmed printed receipt'),
      ]) {
        expect(response.status).toBe(503);
        expect(await response.json()).toEqual({ error: 'receipt_history_unavailable' });
      }
    } finally {
      try {
        await owner.query(`DROP TRIGGER IF EXISTS ${guard} ON pharmacy_offline_receipt_events;
          DROP FUNCTION IF EXISTS ${guard}()`);
      } finally {
        await owner.end();
      }
    }
    expect(await counter.counts()).toEqual(before);
    expect(await counter.events()).toEqual([]);
    const audits = await inOrg(ORG_A, (db) =>
      db.auditLog.count({
        where: {
          action: 'pharmacyOffline.rejectCommand',
          metadata: { path: ['deviceId'], equals: counter.fixture.deviceId },
        },
      })
    );
    expect(audits).toBe(0);
    expect((await counter.reject('Confirmed printed receipt')).status).toBe(200);
    expect(await counter.events()).toMatchObject([{ kind: 'REJECTED' }]);
  });

  it('requires real branch approval rights for retry, quarantine, listing and cash resolution', async () => {
    const counter = await setup(false);
    const scope = scopeOf(counter.fixture);
    const other = tag('other-branch');
    const cashier = tag('cashier'),
      manager = tag('manager'),
      outsider = tag('other-manager');
    await inOrg(ORG_A, async (db) => {
      await ensureBranch(db, ORG_A, other);
      for (const [userId, branchId, isManager] of [
        [cashier, scope.branchId, false],
        [manager, scope.branchId, true],
        [outsider, other, true],
      ] as const) {
        const role = await db.organizationRole.create({
          data: {
            key: tag('role'),
            name: userId,
            permissions: {
              create: (isManager
                ? ['admin:access', 'pharmacy:orders', 'pharmacy:counter']
                : ['pharmacy:orders', 'pharmacy:counter']
              ).map((capability) => ({ capability, effect: 'ALLOW' as const })),
            },
          },
        });
        await db.user.create({
          data: {
            id: userId,
            email: userId + '@example.test',
            name: userId,
            title: 'Staff',
            status: 'ACTIVE',
            department: 'PHARMACY',
            role: 'EMPLOYEE',
            organizationRoleId: role.id,
          },
        });
        await db.pharmacyBranchAssignment.create({ data: { userId, branchId } });
      }
    });
    expect(await (await counter.replay(counter.sealed)).json()).toEqual({
      error: 'DRAWER_NOT_OPEN',
    });
    const assigned = await supervisor(
      (api) => api.refusedReceipts({ branchId: scope.branchId }),
      manager,
      'EMPLOYEE'
    );
    const [event] = await counter.events();
    expect(assigned).toStrictEqual({
      rows: [
        {
          id: event!.id,
          deviceId: counter.fixture.deviceId,
          device: { name: counter.fixture.deviceName },
          receiptNumber: counter.sealed.leasedReceipt.receiptNumber,
          kind: 'REFUSED',
          reason: 'DRAWER_NOT_OPEN',
          cashState: null,
          createdAt: event!.createdAt,
        },
      ],
      nextCursor: null,
    });
    for (const user of [cashier, outsider]) {
      await expect(
        supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }), user, 'EMPLOYEE')
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(
      (await supervisor((api) => api.refusedReceipts({ branchId: other }), outsider, 'EMPLOYEE'))
        .rows
    ).toEqual([]);
    const { SUPPORT_SESSION_REFUSED_MESSAGE } = await import('@/lib/tenancy/support-session-rule');
    for (const mode of ['support', 'session-flag'] as const) {
      await expect(
        supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }), ACTOR, 'ADMIN', mode)
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE });

      await expect(
        supervisor(
          (api) => api.matchingUnpaidSales({ branchId: scope.branchId, eventId: event!.id }),
          ACTOR,
          'ADMIN',
          mode
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN', message: SUPPORT_SESSION_REFUSED_MESSAGE });
    }
    await expect(
      supervisor(
        (api) =>
          api.matchingUnpaidSales({ branchId: scope.branchId, eventId: assigned.rows[0]!.id }),
        outsider,
        'EMPLOYEE'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const resolution = {
      eventId: assigned.rows[0]!.id,
      branchId: scope.branchId,
      outcome: 'WRITE_OFF' as const,
      reason: 'Review fixture',
      managerPin: '2651',
    };
    await expect(
      supervisor((api) => api.resolveCash(resolution), manager, 'EMPLOYEE')
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Only the owner can write off held cash.',
    });
    await expect(
      supervisor(
        (api) => api.resolveCash({ ...resolution, outcome: 'REFUND' }),
        outsider,
        'EMPLOYEE'
      )
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    try {
      for (const user of [cashier, outsider]) {
        webUser = { id: user, role: 'EMPLOYEE' };
        if (user === cashier) await counter.establish();
        for (const action of ['retry', 'quarantine'] as const) {
          const response = await counter.call(
            action,
            { command: counter.sealed, reason: 'Review fixture' },
            { 'idempotency-key': counter.sealed.idempotencyKey }
          );
          expect(response.status).toBe(403);
          expect(await response.json()).toEqual({
            error: user === cashier ? 'forbidden' : 'branch_forbidden',
          });
        }
      }
    } finally {
      webUser = { id: ACTOR, role: 'ADMIN' };
    }
    expect(await counter.counts()).toMatchObject({ sales: 0, commands: 0, consumed: 0 });
    await counter.establish();
    const { openPharmacyDrawer } = await import('@/lib/pharmacy/settlement');
    const { saveOwnPin } = await import('@/lib/pharmacy/own-pin');
    const rejected = await counter.reject('Receipt cash held');
    expect(rejected.status).toBe(200);
    const { rows } = await supervisor(
      (api) => api.refusedReceipts({ branchId: scope.branchId }),
      manager,
      'EMPLOYEE'
    );
    const held = rows.find((row) => row.cashState === 'held')!;
    await inOrg(ORG_A, async (db) => {
      await saveOwnPin(db, { organizationId: ORG_A, userId: manager, pin: '5427' });
      await openPharmacyDrawer(db, scope, {
        deviceId: counter.fixture.deviceId,
        businessDate: new Date(),
        openingFloatMinor: 0,
      });
    });
    const refund = () =>
      supervisor(
        (api) =>
          api.resolveCash({
            ...resolution,
            eventId: held.id,
            outcome: 'REFUND',
            managerPin: '5427',
          }),
        manager,
        'EMPLOYEE'
      );
    await expect(refund()).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Use a drawer you operate or ask a branch drawer manager.',
    });
    await inOrg(ORG_A, (db) =>
      db.userPermissionOverride.create({
        data: {
          userId: manager,
          capability: 'pharmacy:manage',
          effect: 'ALLOW',
          reason: 'Assigned branch drawer manager',
        },
      })
    );
    await expect(refund()).resolves.toEqual({ replayed: false });
  });

  it('requires recorded seal evidence for quarantine and a fixable refusal for retry', async () => {
    const counter = await setup();
    const scope = scopeOf(counter.fixture);
    const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
    const command = counter.sealed;
    const sign = (value: unknown) =>
      signPharmacyCommand(scope, counter.fixture.deviceId, value, counter.fixture.deviceSecret);
    const review = {
      action: 'quarantine',
      command,
      reason: 'Check receipt',
      originalHash: counter.chain.hashOf(1),
    };
    const quarantine = await counter.call('quarantine', review, {
      'idempotency-key': command.idempotencyKey,
      'x-command-signature': sign(review),
    });
    expect(quarantine.status).toBe(409);
    expect(await quarantine.json()).toEqual({ error: 'quarantine_requires_refused_receipt' });
    await inOrg(ORG_A, (db) =>
      db.medicine.update({ where: { id: counter.fixture.medicineId }, data: { highAlert: true } })
    );
    expect(await (await counter.replay(command)).json()).toEqual({
      error: 'medicine_not_offline_otc',
    });
    const retry = await counter.call(
      'retry',
      { command, reason: 'Reviewed medicine class' },
      {
        'idempotency-key': command.idempotencyKey,
        'x-command-signature': sign(command),
        'x-receipt-signature': sign(command.leasedReceipt),
      }
    );
    expect(retry.status).toBe(409);
    expect(await retry.json()).toEqual({ error: 'review_requires_fixable_refusal' });
    expect(await counter.counts()).toMatchObject({ sales: 0, commands: 0, consumed: 0 });
  });

  it('keeps each branch’s refused receipts separate in one authenticated HTTP GET batch', async () => {
    const counters = [await setup(false), await setup(false)];
    const expected = [];
    for (const counter of counters) {
      const refused = await counter.replay(counter.sealed);
      expect(refused.status).toBe(409);
      expect(await refused.json()).toEqual({ error: 'DRAWER_NOT_OPEN' });
      const [event] = await counter.events();
      expected.push({
        rows: [
          {
            id: event!.id,
            deviceId: counter.fixture.deviceId,
            device: { name: counter.fixture.deviceName },
            receiptNumber: counter.sealed.leasedReceipt.receiptNumber,
            kind: 'REFUSED',
            reason: 'DRAWER_NOT_OPEN',
            cashState: null,
            createdAt: event!.createdAt,
          },
        ],
        nextCursor: null,
      });
    }

    // The adapter shares one tenant transaction across both procedures. Each query
    // must keep its own branch setting until PostgreSQL has returned its rows.
    onTestFinished(() => {
      vi.doUnmock('@/server/routers/_app');
    });
    vi.doMock('@/server/routers/_app', async () => {
      const { router } = await import('@/server/trpc');
      const { pharmacyOfflineRouter } = await import('./pharmacy-offline');
      return { appRouter: router({ pharmacyOffline: pharmacyOfflineRouter }) };
    });
    const { GET } = await import('@/app/api/trpc/[trpc]/route');
    const { resolveOrganizationEntitlements } = await import('@/lib/entitlements');
    vi.mocked(resolveOrganizationEntitlements).mockResolvedValueOnce({
      organizationId: ORG_A,
      vertical: 'PHARMACY',
      enabledModules: ['pharmacy-core', 'pharmacy-counter'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    });
    const routeFetch = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      expect(request.method).toBe('GET');
      expect(new URL(request.url).searchParams.get('batch')).toBe('1');
      return GET(request);
    });
    const client = createTRPCUntypedClient<AnyTRPCRouter>({
      links: [
        httpBatchLink({
          url: 'http://app.localhost/api/trpc',
          headers: { host: 'app.localhost' },
          transformer: superjson,
          fetch: routeFetch,
        }),
      ],
    });
    const results = await Promise.all(
      counters.map(({ fixture }) =>
        client.query('pharmacyOffline.refusedReceipts', { branchId: fixture.branchId })
      )
    );
    expect(routeFetch).toHaveBeenCalledOnce();
    expect(results).toStrictEqual(expected);
  });

  it('pages equal-time supervisor receipts without repeating or losing a receipt', async () => {
    const counter = await setup(false);
    const scope = scopeOf(counter.fixture),
      at = new Date();
    await inOrg(ORG_A, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${scope.branchId},true)`;
      await db.pharmacyOfflineReceiptEvent.createMany({
        data: Array.from({ length: 28 }, (_, i) => ({
          id: tag('review'),
          organizationId: ORG_A,
          branchId: scope.branchId,
          deviceId: counter.fixture.deviceId,
          commandKey: tag('sale'),
          sequence: i + 1,
          receiptNumber: i + 1,
          kind: 'REFUSED',
          reason: 'DRAWER_NOT_OPEN',
          commandHash: (i + 1).toString(16).padStart(64, '0'),
          evidence: {},
          createdAt: at,
        })),
      });
    });
    const first = await supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }));
    expect(first.rows).toHaveLength(25);
    expect(first.nextCursor).toEqual({ at: at.toISOString(), id: first.rows[24]!.id });
    const second = await supervisor((api) =>
      api.refusedReceipts({ branchId: scope.branchId, after: first.nextCursor! })
    );
    expect(second.rows).toHaveLength(3);
    expect(second.nextCursor).toBeNull();
    expect(new Set([...first.rows, ...second.rows].map((row) => row.id)).size).toBe(28);
  });

  it('signs each price list for the branch reconnect limit, including the 72 hour default', async () => {
    const counter = await setup();
    for (const hours of [72, 24]) {
      if (hours !== 72)
        await supervisor((api) =>
          api.setReconnectLimit({ branchId: counter.fixture.branchId, hours })
        );
      const response = await counter.call('snapshot');
      expect(response.status).toBe(200);
      const { snapshots } = await response.json();
      const price = snapshots.find(
        (s: { envelope: { kind: string } }) => s.envelope.kind === 'PRICES'
      );
      expect(Date.parse(price.envelope.expiresAt) - Date.parse(price.envelope.issuedAt)).toBe(
        hours * 3600000
      );
      expect(price.envelope.safetyLease.expiresAt).toBe(price.envelope.expiresAt);
    }
  });
  it('retains a refusal for branch review, then books a reviewed drawer receipt once', async () => {
    const counter = await setup(false);
    const sealed = counter.sealed;
    const scope = scopeOf(counter.fixture);
    const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
    const sign = (o: unknown) =>
      signPharmacyCommand(scope, counter.fixture.deviceId, o, counter.fixture.deviceSecret);
    expect(await (await counter.replay(sealed)).json()).toEqual({ error: 'DRAWER_NOT_OPEN' });
    const list = () =>
      inOrg(ORG_A, async (db) => {
        await db.$queryRaw`SELECT set_config('app.current_branch_id',${scope.branchId},true)`;
        return db.pharmacyOfflineReceiptEvent.findMany({
          where: { deviceId: counter.fixture.deviceId },
          orderBy: { createdAt: 'asc' },
        });
      });
    expect(await list()).toMatchObject([
      { kind: 'REFUSED', reason: 'DRAWER_NOT_OPEN', receiptNumber: counter.lease.blockStart },
    ]);
    const { openPharmacyDrawer } = await import('@/lib/pharmacy/settlement');
    await inOrg(ORG_A, (db) =>
      openPharmacyDrawer(db, scope, {
        deviceId: counter.fixture.deviceId,
        businessDate: new Date(),
        openingFloatMinor: 0,
      })
    );
    expect(await (await counter.replay(sealed)).json()).toEqual({ error: 'DRAWER_NOT_OPEN' });
    const retry = () =>
      counter.call(
        'retry',
        { command: sealed, reason: 'Verified open drawer' },
        {
          'idempotency-key': sealed.idempotencyKey,
          'x-command-signature': sign(sealed),
          'x-receipt-signature': sign(sealed.leasedReceipt),
        }
      );
    const results = await Promise.all([retry(), retry()]);
    const bodies = await Promise.all(results.map((r) => r.json()));
    expect(
      results.map((r) => r.status),
      JSON.stringify(bodies)
    ).toEqual([200, 200]);
    expect(bodies[0].saleId).toBe(bodies[1].saleId);
    expect(await counter.counts()).toMatchObject({ commands: 1, sales: 1, consumed: 1 });
    expect(await list()).toMatchObject([
      { kind: 'REFUSED' },
      { kind: 'RETRIED', reason: 'MANAGER_RETRIED', actorId: ACTOR, evidence: {} },
    ]);
  });
  it('books a reviewed price refusal at the signed printed price', async () => {
    const counter = await setup();
    const scope = scopeOf(counter.fixture),
      sealed = counter.sealed;
    await inOrg(ORG_A, (db) =>
      db.pharmacyInventoryLot.update({
        where: { id: counter.fixture.lotId },
        data: { printedMrpMinor: 1400 },
      })
    );
    expect(await (await counter.replay(sealed)).json()).toEqual({ error: 'offline_total_changed' });
    const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
    const sign = (o: unknown) =>
      signPharmacyCommand(scope, counter.fixture.deviceId, o, counter.fixture.deviceSecret);
    const approval = await counter.call(
      'retry',
      { command: sealed, reason: 'Verified printed price' },
      {
        'idempotency-key': sealed.idempotencyKey,
        'x-command-signature': sign(sealed),
        'x-receipt-signature': sign(sealed.leasedReceipt),
      }
    );
    const body = await approval.json();
    expect(approval.status, JSON.stringify(body)).toBe(200);
    expect(
      await inOrg(ORG_A, (db) =>
        db.pharmacySaleLine.findFirstOrThrow({ where: { saleId: body.saleId } })
      )
    ).toMatchObject({ grossMinor: 100 });
  });
  it.each(['REBOOK', 'REFUND', 'WRITE_OFF'] as const)(
    'clears held cash once with fresh approval for %s',
    async (outcome) => {
      const counter = await setup();
      const scope = scopeOf(counter.fixture);
      const { createSale, addSaleLine } = await import('@/lib/pharmacy/sales');
      const command = counter.sealed;
      const rejected = await counter.reject('Confirmed receipt refused');
      const body = await rejected.json();
      expect(rejected.status, JSON.stringify(body)).toBe(200);
      let saleId: string | undefined;
      if (outcome === 'REBOOK') {
        saleId = await inOrg(ORG_A, async (db) => {
          const { breakPack } = await import('@/lib/pharmacy/stock-ledger');
          await breakPack(db, scope, {
            ...bucketOf(counter.fixture),
            requiredLooseUnits: 11,
            idempotencyKey: tag('loose-stock'),
            at: new Date(),
          });
          const differentBalance = await createSale(db, scope);
          await addSaleLine(db, scope, {
            ...command.lines[0]!,
            quantity: 2 * command.lines[0]!.quantity,
            saleId: differentBalance.id,
            idempotencyKey: tag('different-balance-line'),
          });
          const sale = await createSale(db, scope);
          await addSaleLine(db, scope, {
            ...command.lines[0]!,
            saleId: sale.id,
            idempotencyKey: tag('replacement-line'),
          });
          return sale.id;
        });
      }
      const {
        rows: [event],
      } = await supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }));
      expect(event?.cashState).toBe('held');
      const candidates = () =>
        supervisor((api) =>
          api.matchingUnpaidSales({ branchId: scope.branchId, eventId: event!.id })
        );
      const matches = await candidates();
      expect(matches.rows.map((s) => s.id)).toEqual(saleId ? [saleId] : []);
      expect(matches.amountMinor).toBe(command.amountMinor);
      const input = {
        branchId: scope.branchId,
        eventId: event!.id,
        outcome,
        reason: 'Supervisor reconciled printed receipt',
        managerPin: '2651',
        saleId,
      };
      await expect(
        supervisor((api) => api.resolveCash({ ...input, managerPin: '0000' }))
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      const results = await Promise.all([
        supervisor((api) => api.resolveCash(input)),
        supervisor((api) => api.resolveCash(input)),
      ]);
      expect(results.map((result) => result.replayed).sort()).toEqual([false, true]);
      expect((await candidates()).rows).toEqual([]);
      const resolved = await supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }));
      expect(resolved.rows).toMatchObject([{ id: event!.id, cashState: 'resolved' }]);
      await expect(
        supervisor((api) => api.resolveCash({ ...input, reason: 'Changed disposition' }))
      ).rejects.toMatchObject({ code: 'CONFLICT' });
      await inOrg(ORG_A, async (db) => {
        const entry = await db.financeJournalEntry.findFirstOrThrow({
          where: { branchId: scope.branchId, sourceKind: 'PHARMACY_OFFLINE_CASH_RESOLUTION' },
          include: { lines: true },
        });
        expect(
          entry.lines.map((l) => [l.accountCode, l.side, Number(l.amountMinor)]).sort()
        ).toEqual([
          [outcome === 'WRITE_OFF' ? 'CASH_OVER_SHORT' : 'CASH', 'CREDIT', command.amountMinor],
          ['OFFLINE_CASH_SUSPENSE', 'DEBIT', command.amountMinor],
        ]);
        const movements = await db.pharmacyDrawerMovement.findMany({
          where: { drawerSession: { deviceId: counter.fixture.deviceId } },
        });
        expect(movements.filter((m) => m.kind === 'PAID_OUT')).toHaveLength(
          outcome === 'REFUND' ? 1 : 0
        );
        expect(movements.filter((m) => m.kind === 'CASH_SALE')).toHaveLength(0);
        expect(await db.pharmacyTender.count({ where: { branchId: scope.branchId } })).toBe(
          outcome === 'REBOOK' ? 1 : 0
        );
      });
    }
  );
  it('requires the signed-in supervisor’s authenticator when the branch owner uses code approvals', async () => {
    const counter = await setup();
    const scope = scopeOf(counter.fixture);
    const { encryptSecret } = await import('@/lib/secret-crypto');
    const { generateTotpSecret } = await import('@/lib/totp');
    const { fixtureTotp } = await import('../../../tests/fixtures/restaurant-totp');
    const secret = generateTotpSecret();
    const response = await counter.reject('Cash held for review');
    expect(response.status).toBe(200);
    const {
      rows: [receipt],
    } = await supervisor((api) => api.refusedReceipts({ branchId: scope.branchId }));
    await inOrg(ORG_A, async (db) => {
      await db.approvalAuthenticator.create({
        data: { userId: ACTOR, encryptedSecret: encryptSecret(secret), enabledAt: new Date() },
      });
      await db.organization.update({
        where: { id: ORG_A },
        data: { requireApprovalAuthenticator: true },
      });
    });
    try {
      const resolve = (managerPin: string) =>
        supervisor((api) =>
          api.resolveCash({
            branchId: scope.branchId,
            eventId: receipt!.id,
            outcome: 'REFUND',
            reason: 'Returned held cash',
            managerPin,
          })
        );
      await expect(resolve('2651')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(resolve(fixtureTotp(secret))).resolves.toMatchObject({ replayed: false });
    } finally {
      await inOrg(ORG_A, (db) =>
        db.organization.update({
          where: { id: ORG_A },
          data: { requireApprovalAuthenticator: false },
        })
      );
    }
  });
  it('rebooks a closed-day receipt on the current open day and preserves its printed sale date', async () => {
    const float = 200;
    const counter = await setup(true, float, 'Synthetic Registered Pharmacy');
    const scope = scopeOf(counter.fixture),
      command = counter.sealed;
    const { closePharmacyCashShift } = await import('@/lib/pharmacy/cash-shifts');
    const { readPharmacyClose, closePharmacyDay } = await import('@/lib/pharmacy/day-close');
    const { openPharmacyDrawer } = await import('@/lib/pharmacy/settlement');
    const { counterReceiptFacts } = await import('@/lib/pharmacy/counter-receipt-presentation');
    const { readCounterReceipt } = await import('@/lib/pharmacy/counter');
    const { receiptOfflineReferenceLine } = await import('@/lib/pharmacy/counter-receipt');
    const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
    const soldDay = await inOrg(ORG_A, async (db) => {
      const shift = await db.pharmacyCashShift.findFirstOrThrow({
        where: { deviceId: counter.fixture.deviceId },
      });
      await seedOpeningCash(db, scope, float);
      await closePharmacyCashShift(
        db,
        scope,
        {
          shiftId: shift.id,
          countedCashMinor: float + command.amountMinor,
          varianceNote: 'Offline cash counted',
        },
        { actorIsManager: true }
      );
      const day = await readPharmacyClose(db, scope, shift.businessDate);
      await closePharmacyDay(db, scope, {
        businessDate: shift.businessDate,
        sourceHash: day.totals.sourceHash,
        counts: [
          { drawerSessionId: shift.drawerSessionId, countedCashMinor: float + command.amountMinor },
        ],
        varianceNote: 'Offline cash counted',
      });
      return shift.businessDate;
    });
    const today = new Date(soldDay.getTime() + 86400000);
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(Date.now() + 86400000));
    try {
      await counter.establish();
      expect(await (await counter.replay(command)).json()).toEqual({ error: 'DAY_CLOSED' });
      const sign = (data: unknown) =>
        signPharmacyCommand(scope, counter.fixture.deviceId, data, counter.fixture.deviceSecret);
      const retry = () =>
        counter.call(
          'retry',
          { command, reason: 'Approved prior business day' },
          {
            'idempotency-key': command.idempotencyKey,
            'x-command-signature': sign(command),
            'x-receipt-signature': sign(command.leasedReceipt),
          }
        );
      expect(await (await retry()).json()).toEqual({ error: 'DRAWER_NOT_OPEN' });
      await inOrg(ORG_A, (db) =>
        openPharmacyDrawer(db, scope, {
          deviceId: counter.fixture.deviceId,
          businessDate: today,
          openingFloatMinor: 0,
        })
      );
      const response = await retry();
      const result = await response.json();
      expect(response.status, JSON.stringify(result)).toBe(200);
      expect((await (await retry()).json()).saleId).toBe(result.saleId);
      await inOrg(ORG_A, async (db) => {
        const original = await readPharmacyClose(db, scope, soldDay);
        expect(original.shifts?.[0]?.lateOfflineCash).toMatchObject([
          { receiptNumber: command.leasedReceipt.receiptNumber, amountMinor: command.amountMinor },
        ]);
        const current = await db.pharmacyCashShift.findFirstOrThrow({
          where: { branchId: scope.branchId, businessDate: today },
        });
        const closed = await closePharmacyCashShift(
          db,
          scope,
          { shiftId: current.id, countedCashMinor: 0 },
          { actorIsManager: true }
        );
        expect(closed.report.varianceMinor).toBe(0);
        const tender = await db.pharmacyTender.findFirstOrThrow({
          where: { saleId: result.saleId },
        });
        const entry = await db.financeJournalEntry.findFirstOrThrow({
          where: { branchId: scope.branchId, sourceKind: 'PHARMACY_OFFLINE_CASH_RESOLUTION' },
          include: { lines: true },
        });
        expect(entry.idempotencyKey).toBe('closed-day-offline-cash:' + entry.sourceId);
        expect(
          entry.lines.map((l) => [l.accountCode, l.side, l.amountMinor, l.sourceLineId]).sort()
        ).toEqual([
          ['CASH', 'CREDIT', command.amountMinor, tender.id],
          ['CASH_OVER_SHORT', 'DEBIT', command.amountMinor, tender.id],
        ]);
        expect(await cashBalances(db, scope.branchId)).toEqual({
          CASH: float + command.amountMinor,
          CASH_OVER_SHORT: 0,
        });
        const device = await db.pharmacyRegisteredDevice.findFirstOrThrow({
          where: { id: counter.fixture.deviceId },
        });
        await db.pharmacyRegisteredDevice.update({
          where: { id: device.id },
          data: { name: 'Renamed counter' },
        });
        await db.pharmacyBranch.update({
          where: { id: scope.branchId },
          data: { name: 'Renamed branch' },
        });
        const receipt = await readCounterReceipt(db, scope, result.saleId, {
          name: 'Counter',
          currency: 'PKR',
        });
        const print = counterReceiptFacts(receipt, 'en');
        expect(print.businessName).toBe('Branch ' + scope.branchId);
        expect(print.taxLines).toContain('Synthetic Registered Pharmacy');
        expect(print.issuedAt).toContain(device.name);
        expect(print.issuedAt).toContain('Sold offline on ' + soldDay.toISOString().slice(0, 10));
        expect(receipt.businessDate).toBe(today.toISOString().slice(0, 10));
        expect(receiptOfflineReferenceLine(receipt, 'en')).toBe(
          'Sold offline on ' + soldDay.toISOString().slice(0, 10)
        );
        expect((await readPharmacyClose(db, scope, soldDay)).close?.reopen).toBeNull();
      });
    } finally {
      vi.useRealTimers();
    }
  });
  it.each([0, 1])(
    'shows rejected cash on its closed shift and recording day after %i days',
    async (daysLater) => {
      const float = 200;
      const counter = await setup(true, float);
      const scope = scopeOf(counter.fixture);
      const { closePharmacyCashShift, readPharmacyCashShiftReport } =
        await import('@/lib/pharmacy/cash-shifts');
      const { readPharmacyClose, closePharmacyDay } = await import('@/lib/pharmacy/day-close');
      const command = counter.sealed;
      const shift = await inOrg(ORG_A, (db) =>
        db.pharmacyCashShift.findFirstOrThrow({ where: { deviceId: counter.fixture.deviceId } })
      );
      const frozen = await inOrg(ORG_A, async (db) => {
        await seedOpeningCash(db, scope, float);
        const result = await closePharmacyCashShift(
          db,
          scope,
          {
            shiftId: shift.id,
            countedCashMinor: float + command.amountMinor,
            varianceNote: 'Unbooked offline receipt',
          },
          { actorIsManager: true }
        );
        const preview = await readPharmacyClose(db, scope, shift.businessDate);
        await closePharmacyDay(db, scope, {
          businessDate: shift.businessDate,
          sourceHash: preview.totals.sourceHash,
          counts: [
            {
              drawerSessionId: shift.drawerSessionId,
              countedCashMinor: float + command.amountMinor,
            },
          ],
          varianceNote: 'Unbooked offline receipt',
        });
        return result.report;
      });
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(new Date(Date.now() + daysLater * 86_400_000));
      try {
        await counter.establish();
        const response = await counter.reject('Late cash after close');
        expect(response.status, JSON.stringify(await response.json())).toBe(200);
        await inOrg(ORG_A, async (db) => {
          const report = await readPharmacyCashShiftReport(db, scope, shift.id, {
            actorIsManager: true,
          });
          expect(report.cash).toEqual(frozen.cash);
          expect(await cashBalances(db, scope.branchId)).toEqual({
            CASH: float + command.amountMinor,
            CASH_OVER_SHORT: 0,
          });
          expect(report.lateOfflineCash).toMatchObject([
            {
              receiptNumber: command.leasedReceipt.receiptNumber,
              amountMinor: command.amountMinor,
              shiftId: shift.id,
              soldAt: command.leasedReceipt.originalSaleAt,
            },
          ]);
          const day = await readPharmacyClose(db, scope, shift.businessDate);
          expect(day.shifts?.find((s) => s.shiftId === shift.id)?.lateOfflineCash).toEqual(
            report.lateOfflineCash
          );
          const recordingDay = await readPharmacyClose(
            db,
            scope,
            new Date(shift.businessDate.getTime() + daysLater * 86_400_000)
          );
          expect(recordingDay.lateOfflineCash).toEqual(report.lateOfflineCash);
          if (daysLater) expect(day.lateOfflineCash).toBeUndefined();
          expect(day.close?.reopen).toBeNull();
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );
  it('audits a synthetic failed seal, quarantines only its position, and books its signed successor', async () => {
    const counter = await setup();
    const sealed = counter.sealed;
    const failed = { ...sealed, seal: { ...sealed.seal, signature: '0'.repeat(64) } };
    const scope = scopeOf(counter.fixture);
    const next = counter.chain.seal({
      ...counter.command,
      sequence: 2,
      idempotencyKey: tag('second'),
      leasedReceipt: {
        ...counter.command.leasedReceipt,
        receiptNumber: counter.lease.blockStart + 1,
      },
    });
    expect(await (await counter.replay(failed)).json()).toEqual({ error: 'offline_chain_broken' });
    expect(await counter.events()).toEqual([]);
    const { commandPayloadHash } = await import('@/lib/pharmacy/offline-command-log');
    const integrity = await inOrg(ORG_A, (db) =>
      db.auditLog.findMany({
        where: {
          action: 'pharmacyOffline.offlineSaleChainBroken',
          targetId: counter.fixture.deviceId,
        },
        select: { metadata: true },
      })
    );
    expect(integrity).toStrictEqual([
      {
        metadata: {
          branchId: scope.branchId,
          deviceId: counter.fixture.deviceId,
          sequence: failed.sequence,
          receiptNumber: failed.leasedReceipt.receiptNumber,
          reason: 'bad_seal',
          commandOperation: 'replay',
          commandHash: commandPayloadHash(failed),
        },
      },
    ]);
    const review = {
      action: 'quarantine',
      command: failed,
      reason: 'Supervisor kept sealed evidence',
      originalHash: counter.chain.hashOf(1),
    };
    const { signPharmacyCommand } = await import('@/lib/pharmacy/sales');
    const quarantine = (input: typeof review) =>
      counter.call('quarantine', input, {
        'idempotency-key': failed.idempotencyKey,
        'x-command-signature': signPharmacyCommand(
          scope,
          counter.fixture.deviceId,
          input,
          counter.fixture.deviceSecret
        ),
      });
    const before = await counter.counts();
    const mismatch = await quarantine({ ...review, originalHash: 'f'.repeat(64) });
    expect(mismatch.status).toBe(409);
    expect(await mismatch.json()).toEqual({ error: 'quarantine_receipt_mismatch' });
    expect(await counter.counts()).toEqual(before);
    expect(await counter.events()).toEqual([]);
    await inOrg(ORG_A, async (db) => {
      expect(
        await db.pharmacyDrawerMovement.count({
          where: {
            kind: 'REJECTED_OFFLINE_CASH',
            drawerSession: { deviceId: counter.fixture.deviceId },
          },
        })
      ).toBe(0);
      expect(
        await db.financeJournalEntry.count({
          where: { branchId: scope.branchId, sourceKind: 'PHARMACY_REJECTED_OFFLINE_CASH' },
        })
      ).toBe(0);
    });
    const q = await quarantine(review);
    expect(await q.json()).toMatchObject({ status: 'QUARANTINED', replayed: false });
    expect(await (await quarantine(review)).json()).toMatchObject({
      status: 'QUARANTINED',
      replayed: true,
    });
    expect(await counter.counts()).toMatchObject({ commands: 1, sales: 0, consumed: 0 });
    const result = await counter.replay(next);
    expect(result.status, JSON.stringify(await result.json())).toBe(200);
    expect(await counter.counts()).toMatchObject({ commands: 2, sales: 1, consumed: 1 });
    await inOrg(ORG_A, async (db) => {
      await db.$queryRaw`SELECT set_config('app.current_branch_id',${scope.branchId},true)`;
      const rows = await db.pharmacyOfflineReceiptEvent.findMany({
        where: { deviceId: counter.fixture.deviceId },
        orderBy: { createdAt: 'asc' },
      });
      const movement = await db.pharmacyDrawerMovement.findFirstOrThrow({
        where: {
          kind: 'REJECTED_OFFLINE_CASH',
          drawerSession: { deviceId: counter.fixture.deviceId },
        },
      });
      expect(movement.shiftId).toBeTruthy();
      expect(movement.amountMinor).toBe(failed.amountMinor);
      const postings = await db.financeJournalLine.findMany({
        where: { sourceLineId: movement.id },
        orderBy: { accountCode: 'asc' },
      });
      expect(
        postings.map((row) => [row.accountCode, row.side, Number(row.amountMinor)]).sort()
      ).toEqual([
        ['CASH', 'DEBIT', failed.amountMinor],
        ['OFFLINE_CASH_SUSPENSE', 'CREDIT', failed.amountMinor],
      ]);
      const audits = await db.auditLog.findMany({
        where: {
          action: 'pharmacyOffline.quarantineOfflineReceipt',
          organizationId: ORG_A,
          actorId: ACTOR,
        },
        select: { metadata: true },
      });
      expect(audits).toEqual([
        {
          metadata: {
            branchId: scope.branchId,
            deviceId: counter.fixture.deviceId,
            sequence: failed.sequence,
            receiptNumber: failed.leasedReceipt.receiptNumber,
            reason: review.reason,
          },
        },
      ]);
      expect(rows).toMatchObject([
        { kind: 'QUARANTINED', reason: 'MANAGER_QUARANTINED', actorId: ACTOR },
      ]);
      expect(rows[0]!.evidence).toStrictEqual({ originalHash: review.originalHash });
    });
  });
});
