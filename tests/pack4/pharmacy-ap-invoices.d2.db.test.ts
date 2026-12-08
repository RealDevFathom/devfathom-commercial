// @vitest-environment node
import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { TRPCError } from '@trpc/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import type { pharmacyApInvoicesRouter } from '@/server/routers/pharmacy-ap-invoices';
import { SUPPORT_SESSION_REFUSED_MESSAGE } from '@/lib/tenancy/support-session-rule';

const runtime = process.env.TEST_DATABASE_URL;
if (runtime) process.env.DATABASE_URL = runtime;
const prefix = 'd2-' + randomUUID();
const org = prefix + '-org';
const foreign = prefix + '-other';
const branch = org + '-branch';
const missing = prefix + '-missing';
const supplier = 'D2 synthetic supplier';
const pin = '246810';
const paidAt = new Date(Date.now() - 60_000).toISOString();
const day = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
const bill = {
  branchId: branch,
  createKey: prefix + '-record',
  reference: 'D2 bill',
  payeeName: supplier,
  supplierInvoiceRef: 'D2 supplier bill',
  invoiceDate: day,
  dueDate: day,
  amountMinor: 1000,
  description: 'Test supplies',
  evidenceReference: 'D2 synthetic receipt',
};
const payment = {
  branchId: branch,
  commandKey: prefix + '-pay',
  reference: 'D2 payment',
  amountMinor: 100,
  paidAt,
  fundingAccount: 'CASH' as const,
};
const reason = 'D2 correction';
type Targets = {
  invoiceId: string;
  settlementId: string;
  supplierCreditId: string;
  setOffId: string;
};
const absent: Targets = {
  invoiceId: missing,
  settlementId: missing,
  supplierCreditId: missing,
  setOffId: missing,
};
type Caller = ReturnType<typeof pharmacyApInvoicesRouter.createCaller>;
const operations = {
  list: (api, branchId) => api.list({ branchId }),
  aging: (api, branchId) => api.aging({ branchId, asOf: day }),
  payablesDrafts: (api, branchId) => api.payablesDrafts({ branchId, asOf: day }),
  creditSetOffs: (api, branchId) => api.creditSetOffs({ branchId }),
  reversalSearch: (api, branchId) => api.reversalSearch({ branchId }),
  reversalAccess: (api, branchId) => api.reversalAccess({ branchId }),
  record: (api, branchId) =>
    api.record({
      ...bill,
      branchId,
      createKey: prefix + '-second',
      reference: 'Second bill',
      supplierInvoiceRef: 'Second supplier bill',
    }),
  pay: (api, branchId, targets) => api.pay({ ...payment, branchId, invoiceId: targets.invoiceId }),
  requestCreditSetOff: (api, branchId, targets) =>
    api.requestCreditSetOff({
      branchId,
      invoiceId: targets.invoiceId,
      supplierCreditId: targets.supplierCreditId,
      requestKey: prefix + '-request',
      amountMinor: 200,
    }),
  approveCreditSetOff: (api, branchId, targets) =>
    api.approveCreditSetOff({
      branchId,
      setOffId: targets.setOffId,
      decisionKey: prefix + '-approve',
      pin,
    }),
  rejectCreditSetOff: (api, branchId, targets) =>
    api.rejectCreditSetOff({
      branchId,
      setOffId: targets.setOffId,
      decisionKey: prefix + '-reject',
      reason,
    }),
  reverseCreditSetOff: (api, branchId, targets) =>
    api.reverseCreditSetOff({
      branchId,
      setOffId: targets.setOffId,
      commandKey: prefix + '-reverse-credit',
      reason,
      pin,
    }),
  reverseInvoice: (api, branchId, targets) =>
    api.reverseInvoice({
      branchId,
      invoiceId: targets.invoiceId,
      commandKey: prefix + '-reverse-bill',
      reason,
      pin,
    }),
  reverseSettlement: (api, branchId, targets) =>
    api.reverseSettlement({
      branchId,
      settlementId: targets.settlementId,
      commandKey: prefix + '-reverse-pay',
      reason,
      pin,
    }),
} satisfies Record<
  keyof Caller,
  (api: Caller, branchId: string, targets: Targets) => Promise<unknown>
>;
type Procedure = keyof typeof operations;
const names = Object.keys(operations) as Procedure[];
const managerOnly = new Set<Procedure>([
  'approveCreditSetOff',
  'rejectCreditSetOff',
  'reverseCreditSetOff',
  'reverseInvoice',
  'reverseSettlement',
]);
const mutations = new Set<Procedure>(['record', 'pay', 'requestCreditSetOff', ...managerOnly]);

let scoped: typeof import('@/lib/tenancy/scoped-db');
let ap: typeof pharmacyApInvoicesRouter;
let makeCaller: (ctx: TRPCContext) => Caller;
const owner = new pg.Client({
  connectionString:
    process.env.M8_TEST_OWNER_DATABASE_URL ?? process.env.PHARMACY_TEST_OWNER_DATABASE_URL,
});
let connected = false;
let seeded = false;
const rollback = new Error('D2 fixture complete');

function caller(db: ScopedDb, organizationId: string, actor: string, support = false) {
  const user = {
    id: organizationId + '-' + actor,
    organizationId,
    organizationSlug: organizationId,
    organizationStatus: 'ACTIVE',
    name: 'D2 ' + actor,
    email: actor + '@example.invalid',
    role: 'ADMIN',
    status: 'ACTIVE',
    department: 'D2',
    title: 'D2',
    isSupportSession: support,
    ...(support
      ? { supportSessionId: prefix + '-session', platformUserId: prefix + '-operator' }
      : {}),
  };
  return makeCaller({
    db,
    session: { user, expires: new Date(Date.now() + 3600000).toISOString() },
    organization: {
      id: organizationId,
      slug: organizationId,
      displayName: 'D2',
      legalName: 'D2',
      status: 'ACTIVE',
      deploymentMode: 'SHARED',
      timezone: 'UTC',
      locale: 'en',
      currency: 'PKR',
      seatLimit: 20,
      isDemo: false,
      vertical: 'PHARMACY',
    },
    entitlements: {
      organizationId,
      enabledModules: ['pharmacy-core', 'pharmacy-finance'],
      modules: [],
      limits: {},
      seatLimit: 20,
      activeSeats: 2,
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {}, db },
  });
}

async function seedMembers(db: ScopedDb, organizationId: string) {
  // OW4 fixture decision: the three working actors are mere administrators with only the grants
  // these procedures name. A `*` grant on a role ADMIN is the owner (organisation-wide), which
  // would hide the branch rule, so it is given to `owner` alone.
  const role = await db.organizationRole.create({
    data: { organizationId, key: 'd2', name: 'D2 synthetic role' },
  });
  await db.organizationRolePermission.createMany({
    data: ['admin:access', 'finance:read', 'finance:manage', 'pharmacy:manage'].map(
      (capability) => ({ organizationId, organizationRoleId: role.id, capability, effect: 'ALLOW' })
    ),
  });
  const ownerRole = await db.organizationRole.create({
    data: { organizationId, key: 'd2-owner', name: 'D2 owner role' },
  });
  await db.organizationRolePermission.create({
    data: { organizationId, organizationRoleId: ownerRole.id, capability: '*', effect: 'ALLOW' },
  });
  await db.organizationDepartment.create({ data: { organizationId, key: 'D2', name: 'D2' } });
  for (const suffix of ['-branch', '-alternative']) {
    await db.pharmacyBranch.create({
      data: {
        id: organizationId + suffix,
        organizationId,
        code: suffix,
        name: 'D2 branch',
        addressLine: 'D2',
        city: 'D2',
        provinceCode: 'PB',
      },
    });
  }
  for (const actor of ['writer', 'manager', 'unassigned', 'owner', 'holder']) {
    const userId = organizationId + '-' + actor;
    await db.user.create({
      data: {
        id: userId,
        organizationId,
        organizationRoleId: actor === 'owner' ? ownerRole.id : role.id,
        name: 'D2 ' + actor,
        email: userId + '@example.invalid',
        department: 'D2',
        title: 'D2',
        role: 'ADMIN',
      },
    });
    await db.pharmacyBranchAssignment.create({
      data: {
        organizationId,
        // `owner` and `holder` are assigned elsewhere only: their reach at `-branch` comes from
        // being the owner and from the all-branches grant.
        branchId:
          organizationId +
          (['unassigned', 'owner', 'holder'].includes(actor) ? '-alternative' : '-branch'),
        userId,
      },
    });
  }
  await db.userPermissionOverride.create({
    data: {
      organizationId,
      userId: organizationId + '-holder',
      capability: 'pharmacy:all-branches',
      effect: 'ALLOW',
      reason: 'D2 owner-given all-branches access',
    },
  });
}

// Roll back even on assertion failure, including immutable financial entries and their audits.
async function fixture(run: (db: ScopedDb) => Promise<void>) {
  try {
    await scoped.withTenantDb(
      org,
      async (db) => {
        await seedMembers(db, org);
        await run(db);
        throw rollback;
      },
      { timeout: 30000, userId: org + '-writer' }
    );
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

async function snapshot(db: ScopedDb) {
  const orderBy = { id: 'asc' as const };
  return Promise.all([
    db.pharmacyApInvoice.findMany({ orderBy }),
    db.pharmacyApInvoiceSettlement.findMany({ orderBy }),
    db.pharmacyApCreditSetOff.findMany({ orderBy }),
    db.pharmacySupplierCredit.findMany({ orderBy }),
    db.pharmacyBookkeepingTransaction.findMany({ orderBy }),
    db.financeJournalEntry.findMany({ orderBy }),
    db.financeJournalLine.findMany({ orderBy }),
  ]);
}

async function prepare(db: ScopedDb) {
  const c = caller(db, org, 'writer');
  const invoice = await c.record(bill);
  const settlement = await c.pay({ ...payment, invoiceId: invoice.id });
  const vendor = await db.pharmacySupplier.create({
    data: { organizationId: org, name: supplier },
  });
  const credit = await db.pharmacySupplierCredit.create({
    data: {
      organizationId: org,
      branchId: branch,
      supplierId: vendor.id,
      reference: 'D2 credit',
      amountMinor: 500,
      receivedAt: new Date(day),
      recordedByUserId: org + '-writer',
    },
  });
  const t = {
    invoiceId: invoice.id,
    settlementId: settlement.id,
    supplierCreditId: credit.id,
    setOffId: '',
  };
  const setOff = await operations.requestCreditSetOff(c, branch, t);
  return { ...t, setOffId: setOff.id };
}

async function refusal(call: () => Promise<unknown>) {
  try {
    await call();
    return null;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
}

const scopeError = { code: 'FORBIDDEN', message: 'Branch is outside your finance scope.' };
const financeError = { code: 'FORBIDDEN', message: 'Finance permission is required.' };

describe.skipIf(!runtime)('D2 pharmacy AP invoices', () => {
  beforeAll(async () => {
    if (!process.env.M8_TEST_OWNER_DATABASE_URL && !process.env.PHARMACY_TEST_OWNER_DATABASE_URL)
      throw new Error('D2 needs the restricted fixture owner URL.');
    await owner.connect();
    connected = true;
    const roleSql =
      "SELECT current_user AS name, rolsuper, rolbypassrls, current_setting('server_version_num')::int / 10000 AS major FROM pg_roles WHERE rolname=current_user";
    const ownerRole = (await owner.query(roleSql)).rows[0];
    expect(ownerRole).toMatchObject({ rolsuper: false, rolbypassrls: false, major: 16 });
    scoped = await import('@/lib/tenancy/scoped-db');
    const liveRole = await scoped.withTenantDb(org, (db) =>
      db.$queryRawUnsafe<{ name: string }[]>(roleSql)
    );
    expect(liveRole[0]).toMatchObject({ rolsuper: false, rolbypassrls: false, major: 16 });
    expect(liveRole[0]?.name).not.toBe(ownerRole.name);
    ap = (await import('@/server/routers/pharmacy-ap-invoices')).pharmacyApInvoicesRouter;
    const { router } = await import('@/server/trpc');
    const root = router({ pharmacyApInvoices: ap });
    makeCaller = (ctx) =>
      root.createCaller(async () => {
        await ctx.db
          .$queryRaw`SELECT set_config('app.current_user_id', ${ctx.session!.user.id},true)`;
        return ctx;
      }).pharmacyApInvoices;
    await owner.query("SET app.is_platform_admin = 'true'");
    await owner.query(
      `INSERT INTO organizations(id,slug,"legalName","displayName",vertical,status,"requireApprovalAuthenticator","updatedAt") SELECT id,id,'D2','D2','PHARMACY','ACTIVE',false,now() FROM unnest($1::text[]) AS id`,
      [[org, foreign]]
    );
    seeded = true;
  }, 60000);
  afterAll(async () => {
    try {
      if (seeded)
        await owner.query('DELETE FROM organizations WHERE id=ANY($1::text[])', [[org, foreign]]);
    } finally {
      if (connected) await owner.end();
    }
  });
  it('covers the registered procedures and their actual kinds', () => {
    expect(names.sort()).toEqual(Object.keys(ap._def.procedures).sort());
    for (const name of names)
      expect(ap._def.procedures[name]._def.type).toBe(mutations.has(name) ? 'mutation' : 'query');
  });

  for (const name of names) {
    describe(name, () => {
      const invoke = (c: Caller, b: string, t: Targets) => operations[name](c, b, t);
      it('refuses a foreign tenant identically to missing records and preserves both ledgers', async () => {
        await fixture(async (db) => {
          const t = await prepare(db);
          const before = await snapshot(db);
          await scoped.withOrganizationDefaults(db, foreign, async (other) => {
            await seedMembers(other, foreign);
            const c = caller(other, foreign, 'writer');
            const localBefore = await snapshot(other);
            expect(await refusal(() => invoke(c, branch, t))).toEqual(scopeError);
            expect(await refusal(() => invoke(c, branch, absent))).toEqual(scopeError);
            expect(await refusal(() => invoke(c, missing, absent))).toEqual(scopeError);
            expect(await snapshot(other)).toEqual(localBefore);
          });
          expect(await snapshot(db)).toEqual(before);
        });
      });

      type Refusal = Awaited<ReturnType<typeof refusal>>;
      let unknown: Refusal, known: Refusal, supportResult: Refusal;
      // Keep fixture, RLS and state checks outside expected-failure assertions.
      beforeAll(async () => {
        await fixture(async (db) => {
          const t = await prepare(db);
          const before = await snapshot(db);
          const c = caller(db, org, 'unassigned');
          unknown = await refusal(() => invoke(c, missing, absent));
          // Fence the known unscoped lookup before SQL can resolve the synthetic protected branch.
          const guarded = new Proxy(db, {
            get(target, key) {
              if (key !== 'pharmacyBranch') return Reflect.get(target, key);
              return new Proxy(db.pharmacyBranch, {
                get(delegate, op) {
                  if (op !== 'findFirst') return Reflect.get(delegate, op);
                  return (args: Parameters<typeof delegate.findFirst>[0]) => {
                    if (args?.where?.id === branch && !args.where.branchAssignments)
                      throw new Error('D2 unscoped branch lookup fenced');
                    return delegate.findFirst(args);
                  };
                },
              });
            },
          });
          known = await refusal(() => invoke(caller(guarded, org, 'unassigned'), branch, t));
          expect(await snapshot(db)).toEqual(before);
          expect(unknown).toEqual(scopeError);
          expect([unknown?.message, 'D2 unscoped branch lookup fenced']).toContain(known?.message);
          expect(known).toEqual(scopeError);
          if (mutations.has(name)) {
            // A missing branch guarantees that a missing support check cannot reach a write.
            supportResult = await refusal(() =>
              invoke(caller(db, org, 'writer', true), missing, absent)
            );
            expect(supportResult?.code).toBe('FORBIDDEN');
            expect(await snapshot(db)).toEqual(before);
          }
        });
      });

      // OW4: a mere administrator assigned to another branch is refused before any branch lookup,
      // exactly like an absent branch (the old pin asserted the unscoped organisation-wide lookup).
      it('refuses an unassigned administrator exactly like an absent branch', () => {
        expect(known).toEqual(scopeError);
        expect(unknown).toEqual(scopeError);
      });

      // The owner and the all-branches holder are admitted at a branch they are not assigned to.
      it.each(['owner', 'holder'] as const)(
        'reaches the branch for the %s who is not assigned to it',
        async (who) => {
          await fixture(async (db) => {
            const c = caller(db, org, who);
            if (name === 'list' || name === 'aging')
              await expect(invoke(c, branch, {} as Targets)).resolves.toBeDefined();
            else {
              const refused = await refusal(() => invoke(c, branch, absent));
              expect(refused).not.toEqual(scopeError);
            }
          });
        }
      );

      const rights = [
        'admin:access',
        'finance:read',
        ...(mutations.has(name) ? ['finance:manage'] : []),
        ...(managerOnly.has(name) ? ['pharmacy:manage'] : []),
      ];
      it.each(rights)(
        'returns identical refusals and preserves the ledger under an isolated %s DENY',
        async (right) => {
          await fixture(async (db) => {
            const t = await prepare(db);
            const before = await snapshot(db);
            await db.userPermissionOverride.create({
              data: {
                organizationId: org,
                userId: org + '-manager',
                capability: right,
                effect: 'DENY',
                reason: 'D2 isolated right',
              },
            });
            const c = caller(db, org, 'manager');
            const expected = right.startsWith('finance:')
              ? financeError
              : {
                  code: 'FORBIDDEN',
                  message:
                    right === 'admin:access'
                      ? 'You do not have permission for this action.'
                      : name === 'reverseSettlement' || name === 'reverseInvoice'
                        ? 'Only a manager or owner can reverse a supplier expense invoice or payment.'
                        : 'Only a manager or owner can approve, reject or reverse a set-off.',
                };
            expect(await refusal(() => invoke(c, branch, t))).toEqual(expected);
            expect(await refusal(() => invoke(c, branch, absent))).toEqual(expected);
            expect(await snapshot(db)).toEqual(before);
          });
        }
      );
      if (mutations.has(name)) {
        // Intended: support may run every pharmacyApInvoices mutation (tests/fixtures/support-session-mutation-policy.ts:250-251), so it reaches branch resolution.
        it('lets a support session reach branch resolution and refuses only on branch scope', () => {
          expect(supportResult).toEqual(scopeError);
          expect(supportResult?.message).not.toBe(SUPPORT_SESSION_REFUSED_MESSAGE);
        });
      }
    });
  }

  it('applies each of the eight commands once through the caller on replay', async () => {
    await fixture(async (db) => {
      const writer = caller(db, org, 'writer');
      const manager = caller(db, org, 'manager');
      const auth = await import('@/lib/pharmacy/refund-authorization');
      const { hashOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
      const profile = await db.restaurantStaffProfile.create({
        data: { organizationId: org, userId: org + '-manager', displayName: 'D2 manager' },
      });
      await db.restaurantOperatorCredential.create({
        data: {
          organizationId: org,
          staffProfileId: profile.id,
          type: 'PIN',
          credentialHash: await hashOperatorCredential('PIN', pin),
        },
      });
      // The credential lives in the rollback fixture. Run the real verifier on its connection.
      const verify = vi
        .spyOn(auth, 'authenticateRefundPin')
        .mockImplementation((input) => auth.verifyRefundPin(db, input));
      async function twice<T extends { id: string }>(name: Procedure, call: () => Promise<T>) {
        const before = await snapshot(db);
        const first = await call();
        const once = await snapshot(db);
        expect(once, name).not.toEqual(before);
        expect(await call(), name).toEqual(first);
        expect(await snapshot(db), name).toEqual(once);
        return first;
      }
      try {
        const invoice = await twice('record', () => writer.record(bill));
        const settlement = await twice('pay', () =>
          writer.pay({ ...payment, invoiceId: invoice.id })
        );
        const vendor = await db.pharmacySupplier.create({
          data: { organizationId: org, name: supplier },
        });
        const credit = await db.pharmacySupplierCredit.create({
          data: {
            organizationId: org,
            branchId: branch,
            supplierId: vendor.id,
            reference: 'D2 credit',
            amountMinor: 500,
            receivedAt: new Date(day),
            recordedByUserId: org + '-writer',
          },
        });
        const t = {
          invoiceId: invoice.id,
          settlementId: settlement.id,
          supplierCreditId: credit.id,
          setOffId: '',
        };
        const requested = await twice('requestCreditSetOff', () =>
          operations.requestCreditSetOff(writer, branch, t)
        );
        t.setOffId = requested.id;
        await twice('approveCreditSetOff', () =>
          operations.approveCreditSetOff(manager, branch, t)
        );
        await twice('reverseCreditSetOff', () =>
          operations.reverseCreditSetOff(manager, branch, t)
        );
        const second = await writer.requestCreditSetOff({
          branchId: branch,
          invoiceId: invoice.id,
          supplierCreditId: credit.id,
          requestKey: prefix + '-another',
          amountMinor: 50,
        });
        t.setOffId = second.id;
        await twice('rejectCreditSetOff', () => operations.rejectCreditSetOff(manager, branch, t));
        await twice('reverseSettlement', () => operations.reverseSettlement(manager, branch, t));
        await twice('reverseInvoice', () => operations.reverseInvoice(manager, branch, t));
      } finally {
        verify.mockRestore();
      }
    });
  }, 30000);
});
