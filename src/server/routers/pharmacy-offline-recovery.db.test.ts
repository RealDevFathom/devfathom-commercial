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
        id: ACTOR,
        role: 'ADMIN',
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

async function setup() {
  const fixture = await scenario(ORG_A, tag('branch'), 'recovery');
  const { withPlatformDb } = await import('@/lib/tenancy/scoped-db');
  regulatedBranches.set(
    fixture.branchId,
    await seedPharmacyRegulatoryProfile(
      withPlatformDb,
      (work) => inOrg(ORG_A, work),
      fixture.branchId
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
  return { fixture, sealed, replay, reject, counts, events };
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

describeIfDatabase('Offline receipt refusal history', () => {
  it('ignores unauthenticated replay and a broken sale seal', async () => {
    const counter = await setup();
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
    const counter = await setup();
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
    const counter = await setup();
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

  it('restricts the redacted supervisor list to assigned administrators outside support', async () => {
    const counter = await setup();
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
    }
  });

  it('keeps each branch’s refused receipts separate in one authenticated HTTP GET batch', async () => {
    const counters = [await setup(), await setup()];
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
    const counter = await setup();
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
});
