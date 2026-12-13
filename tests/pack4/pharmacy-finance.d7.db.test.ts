// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { TRPCError } from '@trpc/server';
import { aroundEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PHARMACY_PROCEDURE_GATES } from '@/lib/abac/pharmacy-procedure-gates';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '@/server/trpc';
import type { pharmacyFinanceRouter } from '@/server/routers/pharmacy-finance';

// Keep the independent audit writer out of the rollback fixture. Gates, parsers,
// tenant queries and finance writes all use the production implementation.
vi.mock('@/server/audit', async (original) => ({
  ...(await original<typeof import('@/server/audit')>()),
  recordTrpcAudit: vi.fn(),
}));

const runtime = process.env.TEST_DATABASE_URL;
const cases = describe.skipIf(!runtime);
const prefix = 'd7_' + randomUUID();
const tenant = prefix + '_tenant';
const foreign = prefix + '_foreign';
const assigned = tenant + '_main';
const sibling = tenant + '_second';
const outside = foreign + '_main';
const absent = prefix + '_absent';
const actor = tenant + '_admin';
// OW4: the owner and an all-branches holder, neither assigned to any branch.
const owner = tenant + '_owner';
const holder = tenant + '_holder';
const at = new Date('2024-06-04T12:00:00Z');
const period = { from: '2024-06-01T00:00:00Z', to: '2024-06-08T00:00:00Z' };
const rights = [
  'admin:access',
  'reports:operational',
  'reports:financial',
  'finance:read',
  'finance:manage',
] as const;
type Right = (typeof rights)[number];
type Router = typeof pharmacyFinanceRouter;
type Caller = ReturnType<Router['createCaller']>;
let finance: Router;
let application: ReturnType<typeof makeRouter>;
let tenancy: typeof import('@/lib/tenancy/scoped-db');
let db: ScopedDb;

function makeRouter(trpc: typeof import('@/server/trpc'), finance: Router) {
  return trpc.router({ pharmacyFinance: finance });
}

let organization: NonNullable<TRPCContext['organization']>;
const entitlements = {
  organizationId: tenant,
  activeSeats: 1,
  seatLimit: 10,
  limits: {},
  modules: [],
  enabledModules: ['pharmacy-core', 'pharmacy-finance', 'pharmacy-reports'],
};
const operator = {
  id: actor,
  role: 'ADMIN',
  status: 'ACTIVE',
  organizationId: tenant,
  organizationSlug: tenant,
  organizationStatus: 'ACTIVE',
  name: 'D7 operator',
  email: actor + '@example.invalid',
  department: 'PHARMACY',
  title: 'D7',
};

function caller(client = db, support = false, as = actor) {
  const user = {
    ...operator,
    id: as,
    email: as + '@example.invalid',
    isSupportSession: support,
    ...(support
      ? {
          supportSessionId: prefix + '_support',
          platformUserId: prefix + '_operator',
        }
      : {}),
  };
  const ctx: TRPCContext = {
    db: client,
    session: { user, expires: '2099-01-01T00:00:00Z' },
    organization,
    entitlements,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  };
  return application.createCaller(ctx).pharmacyFinance;
}

const post = (branchId: string) => ({
  branchId,
  reference: 'D7 journal',
  kind: 'EXPENSE' as const,
  amountMinor: 100,
  occurredAt: at,
  idempotencyKey: 'd7-post',
});
const bank = (branchId: string) => ({
  branchId,
  statementRef: 'D7 statement',
  lineReference: 'D7 line',
  bookedAt: at,
  amountMinor: 100,
  description: 'D7 fixture',
});
const close = (branchId: string) => ({ branchId, startsAt: '2024-05-01', endsAt: '2024-06-01' });
const tax = (branchId: string) => ({
  branchId,
  name: 'D7 tax',
  effectiveFrom: '2024-06-01',
  approvalReference: 'D7 fixture',
  idempotencyKey: 'd7-tax',
  rules: [
    {
      productClass: 'MEDICINE' as const,
      pctHsCode: 'D7',
      priceMode: 'INCLUSIVE' as const,
      rate: '0.05',
    },
  ],
});
type Targets = {
  transactionId: string;
  statementLineId: string;
  periodId: string;
  tenderId: string;
  settlementBatchId?: string;
};
const missing: Targets = {
  transactionId: absent,
  statementLineId: absent,
  periodId: absent,
  tenderId: absent,
};

const queries = {
  cashFlowForecast: (c, branchId) =>
    c.cashFlowForecast({
      branchId,
      asOfDate: '2024-06-04',
      openingCashMinor: 100,
      minimumCashReserveMinor: 0,
      annualCashValueBps: 0,
      salesCashEstimates: [],
      khataCollectionEstimates: [],
      payables: [],
    }),
  financialStatements: (c, branchId) => c.financialStatements({ branchId, ...period }),
  perpetualValuation: (c, branchId) => c.perpetualValuation({ branchId, at: period.to }),
  grossMargin: (c, branchId) => c.grossMargin({ branchId, ...period, by: 'branch' }),
  trueProfit: (c, branchId) => c.trueProfit({ branchId, ...period, by: 'category' }),
  leakageReport: (c, branchId) => c.leakageReport({ branchId, ...period }),
  deliveryRadiusProfitability: (c, branchId) =>
    c.deliveryRadiusProfitability({
      branchId,
      ...period,
      bandEdgesMeters: [1000],
      costPerKmMinor: 10,
      fixedCostPerOrderMinor: 1,
    }),
  marginComparison: (c, branchId) => c.marginComparison({ branchId, ...period }),
  workspace: (c, branchId) => c.workspace({ branchId }),
} satisfies Record<string, (c: Caller, branchId: string) => Promise<unknown>>;

const batchInput = (branchId: string, tenderId: string) => ({
  branchId,
  reference: 'D7 batch',
  provider: 'D7 fixture',
  tenderType: 'CARD' as const,
  businessDate: at,
  tenderIds: [tenderId],
});
const mutations = {
  post: (c, b) => c.post(post(b)),
  reverse: (c, branchId, t) =>
    c.reverse({
      branchId,
      transactionId: t.transactionId,
      reason: 'D7 correction',
      at,
      idempotencyKey: 'd7-reverse',
    }),
  closePeriod: (c, b) => c.closePeriod(close(b)),
  reopenPeriod: (c, branchId, t) =>
    c.reopenPeriod({ branchId, periodId: t.periodId, reason: 'D7 correction' }),
  importBankLine: (c, b) => c.importBankLine(bank(b)),
  reconcile: (c, branchId, t) =>
    c.reconcile({
      branchId,
      statementLineId: t.statementLineId,
      ...(t.settlementBatchId
        ? { settlementBatchId: t.settlementBatchId }
        : { transactionId: t.transactionId }),
      amountMinor: 40,
    }),
  createSettlementBatch: (c, branchId, t) =>
    c.createSettlementBatch(batchInput(branchId, t.tenderId)),
  publishTaxProfile: (c, b) => c.publishTaxProfile(tax(b)),
} satisfies Record<
  string,
  (c: Caller, branchId: string, target: Targets) => Promise<{ id: string }>
>;
const operations = { ...queries, ...mutations };
const addedOperations = {
  cancelOutflowDraft: (c, branchId) => c.cancelOutflowDraft({ branchId, draftId: absent }),
  postSupplierPaymentDraft: (c, branchId) =>
    c.postSupplierPaymentDraft({ branchId, draftId: absent }),
  setSupplierPaymentLimit: (c, branchId) =>
    c.setSupplierPaymentLimit({ branchId, limitMinor: 100 }),
} satisfies Record<
  Exclude<keyof Caller, keyof typeof operations>,
  (c: Caller, branchId: string) => Promise<unknown>
>;
const allOperations = { ...operations, ...addedOperations } satisfies Record<keyof Caller, unknown>;
type Procedure = keyof typeof operations;

const documents = new Map<string, Targets>();

async function seed(organizationId: string, branches: string[]) {
  const business = await db.organization.create({
    data: {
      id: organizationId,
      slug: organizationId,
      legalName: 'D7 fixture',
      displayName: 'D7 fixture',
      vertical: 'PHARMACY',
      status: 'ACTIVE',
    },
  });
  if (organizationId === tenant) organization = business;
  await tenancy.withOrganizationDefaults(db, organizationId, async () => {
    await db.organizationDepartment.create({ data: { key: 'PHARMACY', name: 'D7 department' } });
    const id = organizationId + '_admin';
    const { name, department, title } = operator;
    await db.user.create({
      data: {
        id,
        name,
        department,
        title,
        email: id + '@example.invalid',
        role: 'ADMIN',
        status: 'ACTIVE',
      },
    });
    await db.pharmacyBranch.createMany({
      data: branches.map((id) => ({
        id,
        organizationId,
        code: id,
        name: 'D7 branch',
        addressLine: 'D7 fixture',
        city: 'D7',
        provinceCode: 'PB',
      })),
    });
    const { postBookkeepingTransaction, closeAccountingPeriod, createSettlementBatch } =
      await import('@/lib/pharmacy/bookkeeping');
    for (const branchId of branches) {
      const line = await db.pharmacyBankStatementLine.create({
        data: { ...bank(branchId), statementRef: branchId },
      });
      const scope = { organizationId, branchId, actorId: organizationId + '_admin' };
      const tx = await postBookkeepingTransaction(db, scope, {
        ...post(branchId),
        reference: branchId,
        idempotencyKey: branchId,
      });
      const accountingPeriod = await closeAccountingPeriod(db, scope, {
        startsAt: '2023-01-01',
        endsAt: '2023-02-01',
      });
      const batch = await createSettlementBatch(db, scope, {
        ...batchInput(branchId, await seedTender(branchId, scope.actorId)),
        reference: branchId,
      });
      documents.set(branchId, {
        transactionId: tx.id,
        statementLineId: line.id,
        periodId: accountingPeriod.id,
        tenderId: await seedTender(branchId, scope.actorId),
        settlementBatchId: batch.id,
      });
    }
    if (organizationId !== tenant) return;
    await db.pharmacyBranchAssignment.create({ data: { branchId: assigned, userId: actor } });
    // OW4: the owner is the system Owner role; the holder is a mere administrator who also holds
    // the all-branches grant. Neither is assigned to a branch.
    const ownerRole = await db.organizationRole.create({
      data: { organizationId, key: 'owner', name: 'Owner', isSystem: true },
    });
    for (const id of [owner, holder]) {
      await db.user.create({
        data: {
          id,
          name: operator.name,
          department: operator.department,
          title: operator.title,
          email: id + '@example.invalid',
          role: 'ADMIN',
          status: 'ACTIVE',
          ...(id === owner ? { organizationRoleId: ownerRole.id } : {}),
        },
      });
    }
    await db.userPermissionOverride.createMany({
      data: [
        ...rights.map((capability) => ({
          userId: holder,
          capability,
          effect: 'ALLOW' as const,
          reason: 'D7 fixture',
        })),
        {
          userId: holder,
          capability: 'pharmacy:all-branches',
          effect: 'ALLOW' as const,
          reason: 'D7 owner-given all-branches access',
        },
      ],
    });
    await db.userPermissionOverride.createMany({
      data: rights.map((capability) => ({
        userId: actor,
        capability,
        effect: 'ALLOW',
        reason: 'D7 fixture',
      })),
    });
  });
}

async function seedTender(branchId: string, actorId = actor) {
  const sale = await db.pharmacySale.create({ data: { branchId, createdByUserId: actorId } });
  const tender = await db.pharmacyTender.create({
    data: {
      branchId,
      saleId: sale.id,
      type: 'CARD',
      amountMinor: 100,
      businessDate: at,
      actorId,
      deviceId: 'D7 fixture',
    },
  });
  return tender.id;
}

const tables = [
  'pharmacy_bookkeeping_transactions',
  'pharmacy_bookkeeping_allocations',
  'finance_journal_entries',
  'finance_journal_lines',
  'pharmacy_accounting_periods',
  'pharmacy_bank_statement_lines',
  'pharmacy_bank_reconciliations',
  'pharmacy_settlement_batches',
  'pharmacy_settlement_tenders',
  'pharmacy_tenders',
  'pharmacy_tax_profile_versions',
  'pharmacy_tax_rule_versions',
] as const;

// Compare complete records, including balances, statuses, journal children and timestamps.
function snapshot() {
  const rows = tables.map(
    (table) =>
      `SELECT '${table}' AS kind, id, to_jsonb(t) AS row FROM "${table}" t WHERE "organizationId" IN ($1, $2)`
  );
  return db.$queryRawUnsafe<{ kind: string; id: string; row: Record<string, unknown> }[]>(
    rows.join(' UNION ALL ') + ' ORDER BY kind, id',
    tenant,
    foreign
  );
}

async function refusal(action: Promise<unknown>) {
  try {
    await action;
  } catch (error) {
    if (!(error instanceof TRPCError)) throw error;
    return { code: error.code, message: error.message };
  }
  throw new Error('Expected the caller to refuse');
}

function branchRefusal(name: Procedure) {
  if (name in mutations)
    return { code: 'BAD_REQUEST', message: 'That record is not in this workspace.' };
  if (name === 'workspace') return { code: 'NOT_FOUND', message: 'Branch not found.' };
  return { code: 'FORBIDDEN', message: 'Branch is outside your report scope.' };
}

// Stop an unqualified, organization-only branch lookup before it reads the
// protected fixture. Assignment-aware filters and actor lookups use PostgreSQL.
function guardedCaller(support = false) {
  const guard = (args: { where?: Record<string, unknown> }) => {
    const where = args.where ?? {};
    if (Object.keys(where).every((key) => ['id', 'organizationId', 'active'].includes(key))) {
      throw new Error('D7 stopped before the protected branch lookup');
    }
  };
  const branch = {
    findFirst: (args: Parameters<ScopedDb['pharmacyBranch']['findFirst']>[0]) => {
      guard(args ?? {});
      return db.pharmacyBranch.findFirst(args);
    },
    findMany: (args: Parameters<ScopedDb['pharmacyBranch']['findMany']>[0]) => {
      guard(args ?? {});
      return db.pharmacyBranch.findMany(args);
    },
  };
  const client = new Proxy(db, {
    get(target, key) {
      if (key === 'pharmacyBranch') return branch;
      if (key === 'user' || key === 'pharmacyBranchAssignment' || key === 'organizationRole')
        return Reflect.get(target, key);
      throw new Error('D7 stopped before finance data access');
    },
  });
  return caller(client, support);
}

cases('D7 pharmacy finance under runtime RLS', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtime!;
    tenancy = await import('@/lib/tenancy/scoped-db');
    finance = (await import('@/server/routers/pharmacy-finance')).pharmacyFinanceRouter;
    application = makeRouter(await import('@/server/trpc'), finance);
    await tenancy.withPlatformDb(async (client) => {
      const roles = await client.$queryRaw<
        { pg16: boolean; restricted: boolean; distinct: boolean }[]
      >`
        SELECT current_setting('server_version_num')::int / 10000 = 16 AS pg16,
          NOT (r.rolsuper OR r.rolbypassrls OR o.rolsuper OR o.rolbypassrls) AS restricted,
          r.oid <> o.oid AS distinct FROM pg_roles r, pg_database d JOIN pg_roles o ON o.oid = d.datdba
          WHERE r.rolname = current_user AND d.datname = current_database()`;
      expect(roles).toEqual([{ pg16: true, restricted: true, distinct: true }]);
    });
  });

  aroundEach(async (run) => {
    const rollback = new Error('D7 roll back fixture');
    try {
      await tenancy.withPlatformDb(async (client) => {
        db = client;
        await seed(tenant, [assigned, sibling]);
        await seed(foreign, [outside]);
        const before = await snapshot();
        await tenancy.withOrganizationDefaults(db, tenant, async () => {
          await db.$queryRaw`SELECT set_config('app.current_user_id', ${actor}, true)`;
          await run();
        });
        if (checkNoChange) expect(await snapshot()).toEqual(before);
        throw rollback;
      });
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      checkNoChange = true;
    }
  });

  let checkNoChange = true;

  it('covers every real procedure and every catalog entry', () => {
    const names = Object.keys(allOperations).sort();
    expect(names).toHaveLength(20);
    expect(Object.keys(finance._def.procedures).sort()).toEqual(names);
    expect(
      Object.keys(PHARMACY_PROCEDURE_GATES)
        .filter((k) => k.startsWith('pharmacyFinance.'))
        .sort()
    ).toEqual(names.map((n) => 'pharmacyFinance.' + n));
  });

  for (const [name, invoke] of Object.entries(addedOperations)) {
    it(name + ' refuses an explicit finance:manage DENY', async () => {
      await db.userPermissionOverride.update({
        where: { userId_capability: { userId: actor, capability: 'finance:manage' } },
        data: { effect: 'DENY' },
      });
      expect(await refusal(invoke(caller(), assigned))).toEqual({
        code: 'FORBIDDEN',
        message: denialMessage('finance:manage'),
      });
    });
  }

  for (const name of Object.keys(operations) as Procedure[]) {
    const call = operations[name];
    const gate = PHARMACY_PROCEDURE_GATES['pharmacyFinance.' + name].gate;
    describe(name, () => {
      it('gives an identical refusal for a foreign and an absent branch', async () => {
        const expected = branchRefusal(name);
        expect(await refusal(call(caller(), outside, missing))).toEqual(expected);
        expect(await refusal(call(caller(), absent, missing))).toEqual(expected);
      });

      for (const capability of rights.filter((right) => gate.includes(right))) {
        it(
          'refuses the actor denied ' + capability + ' before disclosing branch scope',
          async () => {
            await db.userPermissionOverride.update({
              where: { userId_capability: { userId: actor, capability } },
              data: { effect: 'DENY' },
            });
            const expected = { code: 'FORBIDDEN', message: denialMessage(capability) };
            for (const branch of [assigned, outside, absent]) {
              expect(await refusal(call(caller(), branch, missing))).toEqual(expected);
            }
          }
        );
      }

      if (name === 'financialStatements') {
        it('refuses an assigned reader explicitly denied finance:read', async () => {
          await db.userPermissionOverride.update({
            where: { userId_capability: { userId: actor, capability: 'finance:read' } },
            data: { effect: 'DENY' },
          });
          expect(await refusal(call(caller(), assigned, missing))).toEqual({
            code: 'FORBIDDEN',
            message: denialMessage('finance:read'),
          });
        });
      }

      // OW4: the branch must be one the person reaches; an unassigned branch reads like an absent one.
      it('refuses an unassigned branch exactly like an absent branch', async () => {
        const nonexistent = await refusal(call(caller(), absent, missing));
        expect(await refusal(call(guardedCaller(), sibling, missing))).toEqual(nonexistent);
      });

      // OW4: the owner and an all-branches holder reach a branch they are not assigned to; the
      // refusal an assigned administrator gets for it is the absent-branch refusal.
      it.each([
        ['owner', owner],
        ['holder', holder],
      ])('does not refuse the %s at an unassigned branch as out of scope', async (_label, who) => {
        const result = await refusal(call(caller(db, false, who), sibling, missing)).catch(
          () => null
        );
        expect(result).not.toEqual(branchRefusal(name));
      });

      if (name in mutations) {
        // Intended: support may run every pharmacyFinance mutation (tests/fixtures/support-session-mutation-policy.ts:255-256).
        it('lets a support session reach the branch data', async () => {
          const { SUPPORT_SESSION_REFUSED_MESSAGE } =
            await import('@/lib/tenancy/support-session-rule');
          const result = await refusal(call(guardedCaller(true), assigned, missing));
          expect(result).toEqual({
            code: 'INTERNAL_SERVER_ERROR',
            message: 'D7 stopped before the protected branch lookup',
          });
          expect(result?.message).not.toBe(SUPPORT_SESSION_REFUSED_MESSAGE);
        });
      } else {
        it('serves the assigned actor with the documented grants', async () => {
          expect(await call(caller(), assigned, missing)).toBeDefined();
        });
      }
    });
  }

  // OW4: the owner and an all-branches holder are served at a branch they are not assigned to.
  it.each([
    ['owner', owner],
    ['holder', holder],
  ])('serves the bookkeeping workspace of an unassigned branch to the %s', async (_label, who) => {
    await expect(caller(db, false, who).workspace({ branchId: sibling })).resolves.toBeDefined();
  });

  // ...and a mere administrator, with every right but no assignment and no grant, is not.
  it('refuses the bookkeeping workspace of an unassigned branch to a mere administrator', async () => {
    await expect(caller().workspace({ branchId: sibling })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Branch not found.',
    });
  });

  for (const [name, model] of [
    ['post', 'pharmacyBookkeepingTransaction'],
    ['publishTaxProfile', 'pharmacyTaxProfileVersion'],
  ] as const) {
    // D7: the bookkeeping replay lookup is organisation-wide and compares the branch afterwards,
    // so it still omits branchId from the query. publishTaxProfile now scopes it.
    const check = name === 'post' ? it.fails : it;
    check(name + ' scopes its replay lookup to the assigned branch', async () => {
      const stop = vi.fn(() => {
        throw new Error('D7 stopped before reading a replay');
      });
      const scoped = new Proxy(db, {
        get(target, key) {
          if (key === '$transaction')
            return (work: (tx: ScopedDb) => Promise<unknown>) => work(scoped);
          if (key === model) return { findFirst: stop };
          return Reflect.get(target, key);
        },
      });
      await expect(mutations[name](caller(scoped), assigned)).rejects.toThrow(
        'D7 stopped before reading a replay'
      );
      expect(stop).toHaveBeenCalledWith(
        expect.objectContaining({
          where: expect.objectContaining({ organizationId: tenant, branchId: assigned }),
        })
      );
    });
  }

  for (const [name, field] of [
    ['reverse', 'transactionId'],
    ['reopenPeriod', 'periodId'],
    ['createSettlementBatch', 'tenderId'],
    ['reconcile', 'statementLineId'],
    ['reconcile', 'transactionId'],
    ['reconcile', 'settlementBatchId'],
  ] as const) {
    it('hides record existence for ' + name + ' ' + field + ' on an assigned branch', async () => {
      const own = documents.get(assigned)!;
      for (const id of [documents.get(outside)![field], documents.get(sibling)![field], absent]) {
        const targets = { ...own, settlementBatchId: undefined, [field]: id };
        expect(await refusal(mutations[name](caller(), assigned, targets))).toEqual({
          code: 'NOT_FOUND',
          message: 'NOT_FOUND',
        });
      }
    });
  }

  for (const name of Object.keys(mutations) as (keyof typeof mutations)[]) {
    const variants = name === 'reconcile' ? ['transaction', 'batch'] : ['ordinary'];
    for (const variant of variants) {
      it(name + ' changes finance records exactly once on retry (' + variant + ')', async () => {
        checkNoChange = false;
        const c = caller();
        const targets = { ...documents.get(assigned)! };
        if (variant !== 'batch') delete targets.settlementBatchId;
        const invoke = () => mutations[name](c, assigned, targets);
        const before = await snapshot();
        const first = await invoke();
        const once = await snapshot();
        expect(once).not.toEqual(before);
        expect(once.some((row) => row.id === first.id)).toBe(true);
        await db.$executeRawUnsafe('SAVEPOINT d7_retry');
        try {
          const second = await invoke();
          expect(second.id).toBe(first.id);
        } catch (error) {
          if (!(error instanceof TRPCError)) throw error;
          await db.$executeRawUnsafe('ROLLBACK TO SAVEPOINT d7_retry');
          if (name === 'reopenPeriod')
            expect(error).toMatchObject({ code: 'BAD_REQUEST', message: 'INVALID_STATE' });
          else {
            expect([
              'closePeriod',
              'importBankLine',
              'createSettlementBatch',
              'reconcile',
            ]).toContain(name);
            expect(error.code).toBe('CONFLICT');
          }
        }
        expect(await snapshot()).toEqual(once);
      });
    }
  }
});

function denialMessage(right: Right) {
  if (right === 'admin:access') return 'You do not have permission for this action.';
  if (right.startsWith('reports:')) return 'Financial report permission is required.';
  return 'Finance permission is required.';
}
