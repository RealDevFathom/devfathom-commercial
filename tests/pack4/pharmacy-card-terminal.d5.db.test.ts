// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import pg from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';

import type { Action } from '@/lib/abac';
import type { CardTerminalAdapter, TerminalResponse } from '@/lib/pharmacy/card-terminal/contract';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';
import type { TRPCContext } from '@/server/trpc';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL;
const hooks = vi.hoisted(() => ({
  request: null as { db: ScopedDb; organizationId: string; userId: string } | null,
  fenceSupport: false,
  resolve: vi.fn(),
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  // Request telemetry is independent of domain records. The terminal store still writes its audit.
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/pharmacy/card-terminal/registry', () => ({
  resolvePharmacyCardTerminal: hooks.resolve,
}));
vi.mock('@/server/routers/pharmacy-sales', async (original) => {
  const sales = await original<typeof import('@/server/routers/pharmacy-sales')>();
  return {
    ...sales,
    requireCounterReceiptAccess: (
      ...args: Parameters<typeof sales.requireCounterReceiptAccess>
    ) => {
      // Stop at the first resolver guard if the support middleware did not refuse.
      if (hooks.fenceSupport)
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'D5 fence' });
      return sales.requireCounterReceiptAccess(...args);
    },
  };
});
vi.mock('@/lib/tenancy/scoped-db', async (original) => {
  const real = await original<typeof import('@/lib/tenancy/scoped-db')>();
  return {
    ...real,
    // Share the fixture's rollback transaction for terminal store calls and PIN checks. The
    // real RLS scope, SQL/store, state machine, PIN checks, and procedure middleware stay active.
    // Otherwise append-only attempts cannot be cleaned up by the restricted runtime role.
    withTenantDb: (<T>(
      organizationId: string,
      run: (db: ScopedDb) => Promise<T>,
      options?: { userId?: string }
    ) => {
      const request = hooks.request;
      if (
        !request ||
        request.organizationId !== organizationId ||
        (options?.userId !== undefined && request.userId !== options.userId)
      ) {
        throw new Error('D5 store transaction does not match the request scope');
      }
      return run(request.db);
    }) satisfies typeof real.withTenantDb,
  };
});

async function loadCaller() {
  const [{ router }, { pharmacyCardTerminalRouter }] = await Promise.all([
    import('@/server/trpc'),
    import('@/server/routers/pharmacy-card-terminal'),
  ]);
  return router({ pharmacyCardTerminal: pharmacyCardTerminalRouter }).createCaller;
}

let createCaller: Awaited<ReturnType<typeof loadCaller>>;
let tenantDb: typeof import('@/lib/tenancy/scoped-db');
let seedDepartments: typeof import('@/lib/test-support/departments').seedDepartments;
let pinHash: string;

type Caller = ReturnType<typeof createCaller>['pharmacyCardTerminal'];
type Actor = { id: string; organizationId: string; role: 'ADMIN' | 'EMPLOYEE' };
type Site = { branchId: string; saleId: string; attemptKey: string; id: string; deviceId: string };
const permissions = [
  'admin:access',
  'pharmacy:counter',
  'pharmacy:manage',
  'finance:read',
  'finance:manage',
] as const satisfies readonly Action[];
const amountMinor = 1601,
  pin = '2468',
  terminalId = 'd5-terminal';
const date = new Date('2026-11-18T00:00:00.000Z');

function fixtureIds() {
  const tag = randomUUID();
  const home = 'd5-home-' + tag;
  const away = 'd5-away-' + tag;
  const site = (name: string): Site => ({
    branchId: 'd5-branch-' + name + '-' + tag,
    saleId: 'd5-sale-' + name + '-' + tag,
    attemptKey: 'd5-attempt-' + name + '-' + tag,
    id: 'd5-row-' + name + '-' + tag,
    deviceId: 'd5-device-' + name,
  });
  const actor = (name: string, organizationId = home, role: Actor['role'] = 'ADMIN'): Actor => ({
    id: 'd5-user-' + name + '-' + tag,
    organizationId,
    role,
  });
  const denied = Object.fromEntries(permissions.map((right) => [right, actor(right)])) as Record<
    (typeof permissions)[number],
    Actor
  >;
  return {
    home,
    away,
    site,
    main: site('main'),
    other: site('other'),
    visitorSite: site('visitor'),
    freshCharge: { ...site('new'), branchId: site('main').branchId },
    pending: { ...site('pending'), branchId: site('main').branchId },
    staff: actor('admin'),
    branchStaff: actor('branch', home, 'EMPLOYEE'),
    // OW3: role ADMIN with every card-terminal permission, assigned to the other branch only.
    plainAdmin: actor('plain-admin'),
    cashier: actor('cashier', home, 'EMPLOYEE'),
    visitor: actor('visitor', away),
    denied,
  };
}
type Fixture = ReturnType<typeof fixtureIds>;

function actorFields(actor: Actor) {
  return {
    department: 'LEADERSHIP',
    title: 'D5 fixture',
    name: 'D5 fixture',
    status: 'ACTIVE' as const,
    email: actor.id.replace(':', '-') + '@example.test',
  };
}

async function addActor(db: ScopedDb, actor: Actor, branchId: string, deny?: Action) {
  await db.user.create({ data: { id: actor.id, role: actor.role, ...actorFields(actor) } });
  await db.pharmacyBranchAssignment.create({ data: { userId: actor.id, branchId } });
  await db.userPermissionOverride.createMany({
    data: permissions.map((capability) => ({
      userId: actor.id,
      capability,
      effect: capability === deny ? 'DENY' : 'ALLOW',
      reason: 'D5 fixture',
    })),
  });
}

function addBranch(db: ScopedDb, id: string) {
  const address = { addressLine: 'Synthetic', city: 'Synthetic', provinceCode: 'PB' };
  return db.pharmacyBranch.create({ data: { id, code: id, name: 'D5 fixture', ...address } });
}

async function addAttempt(
  db: ScopedDb,
  target: Site,
  actorId: string,
  state: 'CREATED' | 'UNKNOWN' | 'REVIEW' | 'REVERSED'
) {
  await db.pharmacySale.create({
    data: { id: target.saleId, branchId: target.branchId, createdByUserId: actorId },
  });
  const draft = { ...target, actorId, amountMinor, currency: 'PKR', businessDate: date };
  await db.pharmacyCardTerminalAttempt.create({
    data: { ...draft, terminalId, provider: 'FAKE_TERMINAL' },
  });
  if (state === 'CREATED') return;
  const where = { id: target.id };
  const sentAt = new Date();
  await db.pharmacyCardTerminalAttempt.update({ where, data: { status: 'SENT', sentAt } });
  await db.pharmacyCardTerminalAttempt.update({ where, data: { status: 'UNKNOWN' } });
  if (state === 'UNKNOWN') return;
  await db.pharmacyCardTerminalAttempt.update({
    where,
    data: { status: 'MANUAL_REVIEW', reviewReason: 'No synthetic terminal answer' },
  });
  if (state === 'REVERSED') {
    await db.pharmacyCardTerminalAttempt.update({
      where,
      data: {
        status: 'REVERSED',
        providerRef: 'D5-HISTORICAL-SLIP',
        resolvedById: actorId,
        resolutionReason: 'Synthetic historical review',
        resolutionRef: 'D5-HISTORICAL-SLIP',
        resolvedAt: date,
      },
    });
  }
}

async function seed(db: ScopedDb, f: Fixture) {
  for (const org of [f.home, f.away]) {
    const identity = { id: org, slug: org, displayName: 'D5 fixture', legalName: 'D5 fixture' };
    await db.organization.create({
      data: {
        ...identity,
        vertical: 'PHARMACY',
        status: 'ACTIVE',
        requireApprovalAuthenticator: false,
      },
    });
    await tenantDb.withOrganizationDefaults(db, org, (tx) =>
      seedDepartments(tx, [org], ['LEADERSHIP'])
    );
  }
  await tenantDb.withOrganizationDefaults(db, f.home, async (tx) => {
    for (const site of [f.main, f.other]) await addBranch(tx, site.branchId);
    await addActor(tx, f.staff, f.main.branchId);
    // OW3: the reviewer works across branches by the personal grant, not by role ADMIN.
    await tx.userPermissionOverride.create({
      data: {
        userId: f.staff.id,
        capability: 'pharmacy:all-branches',
        effect: 'ALLOW',
        reason: 'OW3 personal all-branches grant',
      },
    });
    await addActor(tx, f.cashier, f.main.branchId, 'pharmacy:manage');
    await addActor(tx, f.branchStaff, f.other.branchId);
    await addActor(tx, f.plainAdmin, f.other.branchId);
    for (const right of permissions) await addActor(tx, f.denied[right], f.main.branchId, right);
    const credential = { type: 'PIN' as const, credentialHash: pinHash };
    await tx.restaurantStaffProfile.create({
      data: { userId: f.staff.id, displayName: 'D5 reviewer', credentials: { create: credential } },
    });
    await addAttempt(tx, f.main, f.cashier.id, 'REVIEW');
    await addAttempt(tx, f.other, f.cashier.id, 'REVERSED');
    await addAttempt(tx, f.freshCharge, f.staff.id, 'CREATED');
    await addAttempt(tx, f.pending, f.cashier.id, 'UNKNOWN');
  });
  await tenantDb.withOrganizationDefaults(db, f.away, async (tx) => {
    await addBranch(tx, f.visitorSite.branchId);
    await addActor(tx, f.visitor, f.visitorSite.branchId);
  });
}

const rollback = new Error('D5 fixture rollback');
function withFixture(run: (db: ScopedDb, f: Fixture) => Promise<void>) {
  return tenantDb
    .withPlatformDb(
      async (db) => {
        const f = fixtureIds();
        await seed(db, f);
        await run(db, f);
        throw rollback;
      },
      { timeout: 30_000 }
    )
    .catch((error: unknown) => {
      if (error !== rollback) throw error;
    });
}

async function request<T>(
  db: ScopedDb,
  actor: Actor,
  run: (caller: Caller) => Promise<T>,
  support = false,
  wrapDb: (db: ScopedDb) => ScopedDb = (tx) => tx
) {
  const organizationId = actor.organizationId;
  return tenantDb.withOrganizationDefaults(db, organizationId, async (tx) => {
    await tx.$queryRaw`SELECT set_config('app.current_user_id', ${actor.id}, true)`;
    hooks.request = { db: wrapDb(tx), organizationId, userId: actor.id };
    hooks.fenceSupport = support;
    const identity = { organizationSlug: organizationId, organizationStatus: 'ACTIVE' };
    try {
      const ctx: TRPCContext = {
        db: tx,
        session: {
          user: { ...actor, ...actorFields(actor), ...identity, isSupportSession: support },
          expires: '2099-01-01',
        },
        entitlements: {
          organizationId,
          enabledModules: ['pharmacy-core', 'pharmacy-counter', 'pharmacy-finance'],
          modules: [],
          limits: {},
          seatLimit: 10,
          activeSeats: 1,
        },
        organization: await tx.organization.findUniqueOrThrow({ where: { id: organizationId } }),
        support: null,
        requestMeta: { ip: null, userAgent: null },
        audit: { detail: {} },
      };
      return await run(createCaller(ctx).pharmacyCardTerminal);
    } finally {
      hooks.request = null;
      hooks.fenceSupport = false;
    }
  });
}

function snapshot(db: ScopedDb, organizationId: string, skipAuthAudits = false) {
  return tenantDb.withOrganizationDefaults(db, organizationId, async (tx) => {
    const where = { organizationId };
    const orderBy = { id: 'asc' } as const;
    return {
      sales: await tx.pharmacySale.findMany({ where, orderBy }),
      attempts: await tx.pharmacyCardTerminalAttempt.findMany({ where, orderBy }),
      events: await tx.pharmacyTerminalRefundEvent.findMany({ where, orderBy }),
      tenders: await tx.pharmacyTender.findMany({ where, orderBy }),
      journals: await tx.financeJournalEntry.findMany({ where, orderBy, include: { lines: true } }),
      audit: await tx.auditLog.findMany({
        where: { ...where, ...(skipAuthAudits && { category: { not: 'AUTH' } }) },
        orderBy,
      }),
    };
  });
}

const intake = (t: Site) => ({
  branchId: t.branchId,
  saleId: t.saleId,
  deviceId: t.deviceId,
  attemptKey: t.attemptKey,
  businessDate: date,
  amountMinor,
});
const evidence = { resolutionReason: 'Checked synthetic slip', managerPin: pin };
const review = (t: Site, outcome: 'DECLINED' | 'REVERSED' = 'DECLINED') => ({
  branchId: t.branchId,
  attemptKey: t.attemptKey,
  outcome,
  ...evidence,
  slipRef: 'D5-REVIEW-SLIP',
});
const refund = (t: Site) => ({
  branchId: t.branchId,
  previousId: 'review:' + t.id,
  commandKey: 'd5-command-' + t.id,
  kind: 'SETTLED' as const,
  ...evidence,
  settlementAmountMinor: amountMinor,
  settledOn: '2026-11-18',
  slipRef: 'D5-SETTLEMENT-SLIP',
});

const procedure = {
  availability: (c, t) => c.availability({ branchId: t.branchId, deviceId: t.deviceId }),
  attempt: (c, t) => c.attempt({ branchId: t.branchId, saleId: t.saleId }),
  providerRefunds: (c, t) => c.providerRefunds({ branchId: t.branchId }),
  reviewHistory: (c, t) => c.reviewHistory({ branchId: t.branchId, attemptKey: t.attemptKey }),
  charge: (c, t) => c.charge(intake(t)),
  checkStatus: (c, t) => c.checkStatus({ branchId: t.branchId, attemptKey: t.attemptKey }),
  resolveReview: (c, t) => c.resolveReview(review(t)),
  recordRefundAction: (c, t) => c.recordRefundAction(refund(t)),
} satisfies Record<keyof Caller, (caller: Caller, target: Site) => Promise<unknown>>;
type Procedure = keyof typeof procedure;
const rightsByProcedure: Record<Procedure, readonly (typeof permissions)[number][]> = {
  availability: ['pharmacy:counter'],
  attempt: ['pharmacy:counter'],
  providerRefunds: ['pharmacy:counter', 'pharmacy:manage', 'finance:read'],
  reviewHistory: ['pharmacy:counter', 'pharmacy:manage', 'finance:read'],
  charge: ['pharmacy:counter'],
  checkStatus: ['pharmacy:counter'],
  resolveReview: ['pharmacy:counter', 'pharmacy:manage'],
  recordRefundAction: permissions,
};

function makeTerminal(
  answer: TerminalResponse = { kind: 'DECLINED', declineCode: 'TEST_DECLINED' }
) {
  const adapter = {
    name: 'FAKE_TERMINAL',
    simulated: true,
    startCharge: vi.fn(async () => answer),
    queryStatus: vi.fn(async () => answer),
  } satisfies CardTerminalAdapter;
  hooks.resolve.mockResolvedValue({
    adapter,
    terminalId,
    admission: { admittedProviders: ['FAKE_TERMINAL'] },
  });
  return adapter;
}

const scopeForbidden = { code: 'FORBIDDEN', message: 'Branch is outside your scope.' };
describe.skipIf(!runtimeUrl)('D5 card terminal caller on restricted PostgreSQL', () => {
  beforeAll(async () => {
    if (!runtimeUrl || !ownerUrl) throw new Error('Set PHARMACY_TEST_OWNER_DATABASE_URL for D5.');
    const roles: string[] = [];
    for (const url of [ownerUrl, runtimeUrl]) {
      assertDisposableRlsDatabase(url);
      const client = new pg.Client({ connectionString: url });
      await client.connect();
      try {
        const { rows } = await client.query<{ rolname: string }>(
          `SELECT rolname FROM pg_roles WHERE rolname = current_user AND NOT rolsuper
           AND NOT rolbypassrls AND current_setting('server_version_num')::int / 10000 = 16`
        );
        expect(rows).toHaveLength(1);
        roles.push(rows[0].rolname);
      } finally {
        await client.end();
      }
    }
    expect(roles[0]).not.toBe(roles[1]);
    process.env.DATABASE_URL = runtimeUrl;
    tenantDb = await import('@/lib/tenancy/scoped-db');
    ({ seedDepartments } = await import('@/lib/test-support/departments'));
    createCaller = await loadCaller();
    const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
    pinHash = await hashOperatorCredential('PIN', pin);
  }, 30_000);

  for (const key of Object.keys(procedure) as Procedure[]) {
    describe(key, () => {
      const invoke = (db: ScopedDb, actor: Actor, site: Site) =>
        request<unknown>(db, actor, (caller) => procedure[key](caller, site));

      it('refuses the other business without disclosing the record or changing either business', () =>
        withFixture(async (db, f) => {
          const terminal = makeTerminal();
          const before = [await snapshot(db, f.home), await snapshot(db, f.away)];
          await expect(invoke(db, f.visitor, f.main)).rejects.toMatchObject(scopeForbidden);
          await expect(invoke(db, f.visitor, f.site('absent'))).rejects.toMatchObject(
            scopeForbidden
          );
          expect([await snapshot(db, f.home), await snapshot(db, f.away)]).toEqual(before);
          expect(terminal.startCharge).not.toHaveBeenCalled();
          expect(terminal.queryStatus).not.toHaveBeenCalled();
        }));

      it('refuses the unassigned same-business branch without disclosing or changing its records', () =>
        withFixture(async (db, f) => {
          const terminal = makeTerminal();
          const before = await snapshot(db, f.home);
          await expect(invoke(db, f.branchStaff, f.main)).rejects.toMatchObject(scopeForbidden);
          await expect(
            invoke(db, f.branchStaff, { ...f.site('absent'), branchId: f.main.branchId })
          ).rejects.toMatchObject(scopeForbidden);
          expect(await snapshot(db, f.home)).toEqual(before);
          expect(terminal.startCharge).not.toHaveBeenCalled();
          expect(terminal.queryStatus).not.toHaveBeenCalled();
        }));

      it('refuses a role ADMIN with every permission at a branch they are not assigned to (no all-branches grant)', () =>
        withFixture(async (db, f) => {
          const terminal = makeTerminal();
          const before = await snapshot(db, f.home);
          await expect(invoke(db, f.plainAdmin, f.main)).rejects.toMatchObject(scopeForbidden);
          expect(await snapshot(db, f.home)).toEqual(before);
          expect(terminal.startCharge).not.toHaveBeenCalled();
          expect(terminal.queryStatus).not.toHaveBeenCalled();
        }));

      for (const right of rightsByProcedure[key]) {
        it(`refuses an assigned actor denied ${right}`, () =>
          withFixture(async (db, f) => {
            makeTerminal();
            const before = await snapshot(db, f.home);
            await expect(invoke(db, f.denied[right], f.main)).rejects.toMatchObject({
              code: 'FORBIDDEN',
              message: right.startsWith('finance:')
                ? 'Finance permission is required.'
                : right === 'pharmacy:manage'
                  ? 'Only a manager or owner can resolve a card terminal payment under review.'
                  : 'You do not have permission for this action.',
            });
            expect(await snapshot(db, f.home)).toEqual(before);
          }));
      }
    });
  }

  it('lists only the assigned branch and hides other attempts under that branch', () =>
    withFixture(async (db, f) => {
      await request(db, f.branchStaff, async (c) => {
        expect(await procedure.providerRefunds(c, f.other)).toMatchObject({
          historical: [expect.objectContaining({ attemptKey: f.other.attemptKey })],
        });
        const blind = { ...f.main, branchId: f.other.branchId };
        await expect(procedure.attempt(c, blind)).resolves.toBeNull();
        await expect(procedure.reviewHistory(c, blind)).rejects.toMatchObject({
          code: 'NOT_FOUND',
        });
      });
    }));

  const supportMutations = {
    charge: procedure.charge,
    checkStatus: procedure.checkStatus,
    resolveReview: procedure.resolveReview,
    recordRefundAction: procedure.recordRefundAction,
    'resolveReview posting': (c: Caller, t: Site) => c.resolveReview(review(t, 'REVERSED')),
  };
  for (const [name, invoke] of Object.entries(supportMutations)) {
    // Intended: support may run every pharmacyCardTerminal mutation (tests/fixtures/support-session-mutation-policy.ts:253).
    it(`${name} lets a support session reach its resolver`, () =>
      withFixture(async (db, f) => {
        const before = await snapshot(db, f.home);
        const result = await request<unknown>(db, f.staff, (c) => invoke(c, f.main), true).catch(
          (error: unknown) => error
        );
        expect(await snapshot(db, f.home)).toEqual(before);
        expect(result).toMatchObject({ code: 'PRECONDITION_FAILED', message: 'D5 fence' });
        expect(result).not.toMatchObject({ message: SUPPORT_SESSION_REFUSED_MESSAGE });
      }));
  }

  for (const right of ['admin:access', 'finance:manage', 'finance:read'] as const) {
    it(`resolveReview posting refuses an assigned actor denied ${right}`, () =>
      withFixture(async (db, f) => {
        const before = await snapshot(db, f.home);
        await expect(
          request(db, f.denied[right], (c) => c.resolveReview(review(f.main, 'REVERSED')))
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(await snapshot(db, f.home)).toEqual(before);
      }));
  }

  // Intended (owner ruling D5): the charge replay lookup is organisation-wide, keyed by organizationId and attemptKey only.
  it('charge looks its replay up by the organization-wide attempt key', () =>
    withFixture(async (db, f) => {
      makeTerminal();
      const read = vi.fn(async () => {
        // No lookups of another branch's keys. Stop before the intercepted read or any writes.
        throw new TRPCError({ code: 'PRECONDITION_FAILED', message: 'D5 lookup fence' });
      });
      const wrap = (tx: ScopedDb) =>
        new Proxy(tx, {
          get(target, prop, receiver) {
            return prop === 'pharmacyCardTerminalAttempt'
              ? { findFirst: read }
              : Reflect.get(target, prop, receiver);
          },
        });
      await expect(
        request(db, f.staff, (c) => c.charge(intake(f.freshCharge)), false, wrap)
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: 'D5 lookup fence' });
      expect(read).toHaveBeenCalledExactlyOnceWith({
        where: {
          organizationId: f.home,
          attemptKey: f.freshCharge.attemptKey,
        },
      });
    }));

  it('charge dispatches a durable attempt once on two identical requests', () =>
    withFixture(async (db, f) => {
      const terminal = makeTerminal();
      const charge = () => request(db, f.staff, (c) => c.charge(intake(f.freshCharge)));
      const first = await charge();
      expect(first).toMatchObject({ phase: 'DECLINED', attemptKey: f.freshCharge.attemptKey });
      const once = await snapshot(db, f.home);
      expect(await charge()).toEqual(first);
      expect(await snapshot(db, f.home)).toEqual(once);
      expect(terminal.startCharge).toHaveBeenCalledTimes(1);
    }));

  it('checkStatus moves a recovered attempt once when the response is final', () =>
    withFixture(async (db, f) => {
      const terminal = makeTerminal();
      const check = () => request(db, f.staff, (c) => procedure.checkStatus(c, f.pending));
      const first = await check();
      expect(first).toMatchObject({ phase: 'DECLINED', attemptKey: f.pending.attemptKey });
      const once = await snapshot(db, f.home);
      expect(await check()).toEqual(first);
      expect(await snapshot(db, f.home)).toEqual(once);
      expect(terminal.queryStatus).toHaveBeenCalledTimes(1);
      expect(terminal.startCharge).not.toHaveBeenCalled();
    }));

  // Intended (owner ruling D5): every pending status check increments the durable statusChecks counter.
  it('checkStatus counts every pending status check on an identical retry', () =>
    withFixture(async (db, f) => {
      makeTerminal({ kind: 'PENDING' });
      const check = () => request(db, f.staff, (c) => procedure.checkStatus(c, f.pending));
      await expect(check()).resolves.toMatchObject({ phase: 'UNKNOWN', statusChecks: 1 });
      const once = await snapshot(db, f.home);
      await expect(check()).resolves.toMatchObject({ phase: 'UNKNOWN', statusChecks: 2 });
      expect(await snapshot(db, f.home)).not.toEqual(once);
    }));

  it('resolveReview changes the attempt once on an identical retry', () =>
    withFixture(async (db, f) => {
      const resolve = () => request(db, f.staff, (c) => c.resolveReview(review(f.main)));
      await expect(resolve()).resolves.toMatchObject({ phase: 'DECLINED' });
      const once = await snapshot(db, f.home, true);
      await expect(resolve()).rejects.toMatchObject({
        code: 'CONFLICT',
        message: 'REVIEW_NOT_OPEN',
      });
      expect(await snapshot(db, f.home, true)).toEqual(once);
    }));

  it('recordRefundAction records one settlement for an identical command replay', () =>
    withFixture(async (db, f) => {
      const record = () => request(db, f.staff, (c) => procedure.recordRefundAction(c, f.other));
      const first = await record();
      expect(first).toMatchObject({
        kind: 'SETTLED',
        previousId: 'review:' + f.other.id,
        amountMinor,
      });
      const once = await snapshot(db, f.home, true);
      expect(once.events.filter((event) => event.kind === 'SETTLED')).toHaveLength(1);
      expect(await record()).toEqual(first);
      expect(await snapshot(db, f.home, true)).toEqual(once);
    }));
});
