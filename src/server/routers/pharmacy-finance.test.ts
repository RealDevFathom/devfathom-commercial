import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  branchFindMany: vi.fn(),
  branchFindFirst: vi.fn(),
  reportFindFirst: vi.fn(),
  reportFindMany: vi.fn(),
  reportUpdate: vi.fn(),
  settingUpsert: vi.fn(),
  transaction: vi.fn(),
  bankLineCreate: vi.fn(),
  comparison: vi.fn(),
  valuation: vi.fn(),
  margin: vi.fn(),
  leakage: vi.fn(),
  unallocated: vi.fn(),
  currencies: vi.fn(),
  trueProfit: vi.fn(),
  lotFindMany: vi.fn(),
  batchFindMany: vi.fn(),
  medicineFindMany: vi.fn(),
  locationFindMany: vi.fn(),
}));
vi.mock('@/lib/pharmacy/finance-reports', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/finance-reports')>(
    '@/lib/pharmacy/finance-reports'
  )),
  grossMarginComparison: mocks.comparison,
  perpetualValuation: mocks.valuation,
  grossMargin: mocks.margin,
  leakageReport: mocks.leakage,
  unallocatedInventoryValue: mocks.unallocated,
  ledgerCurrencies: mocks.currencies,
  trueProfit: mocks.trueProfit,
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: mocks.can,
}));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

import type { TRPCContext } from '../trpc';
import { withReach, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { pharmacyFinanceRouter } from './pharmacy-finance';

/**
 * OW4: by default the signed-in person is a role ADMIN assigned to branch_1 only: a role ADMIN
 * reaches no branch on its own. Pass `who` for the owner, an all-branches holder, or another
 * assignment.
 */
function caller(
  role = 'ADMIN',
  context: Partial<TRPCContext> = {},
  who: { kind?: ReachKind; assigned?: string[] } = {}
) {
  return pharmacyFinanceRouter.createCaller({
    db: withReach(
      {
        $transaction: mocks.transaction,
        $queryRaw: async () => [],
        financeJournalEntry: { findMany: async () => [], count: async () => 0 },
        pharmacyBranch: { findMany: mocks.branchFindMany, findFirst: mocks.branchFindFirst },
        pharmacyPharmacovigilanceReport: {
          findFirst: mocks.reportFindFirst,
          findMany: mocks.reportFindMany,
          update: mocks.reportUpdate,
        },
        pharmacyOwnerDigestSetting: { upsert: mocks.settingUpsert },
        pharmacyBankStatementLine: { create: mocks.bankLineCreate },
        pharmacyInventoryLot: { findMany: mocks.lotFindMany },
        pharmacyManufacturingBatch: { findMany: mocks.batchFindMany },
        medicine: { findMany: mocks.medicineFindMany },
        pharmacyStockLocation: { findMany: mocks.locationFindMany },
      } as never,
      who.kind ?? (role === 'ADMIN' ? 'admin' : 'staff'),
      {
        branches: ['branch_1', 'branch_2'],
        assigned: who.assigned ?? (role === 'ADMIN' ? ['branch_1'] : []),
      }
    ),
    entitlements: {
      organizationId: 'org_1',
      enabledModules: ['pharmacy-reports'],
      modules: [],
    },
    session: {
      expires: 'later',
      user: { id: 'user_admin', role, status: 'ACTIVE', organizationId: 'org_1' },
    },
    organization: { id: 'org_1' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
    ...context,
  } as unknown as TRPCContext);
}

import { hasModule } from '@/lib/entitlements';
const input = { branchId: 'branch_1', from: '2026-09-01T00:00:00Z', to: '2026-09-03T00:00:00Z' };
beforeEach(() => {
  vi.resetAllMocks();
  mocks.can.mockResolvedValue(true);
  vi.mocked(hasModule).mockReturnValue(true);
  mocks.branchFindFirst.mockResolvedValue({ id: 'branch_1' });
  mocks.transaction.mockImplementation(async (callback) => callback({ ledger: true }));
  mocks.comparison.mockResolvedValue({ differenceMinor: 42 });
  mocks.unallocated.mockResolvedValue(BigInt(0));
  mocks.currencies.mockResolvedValue([]);
  for (const lookup of [
    mocks.branchFindMany,
    mocks.lotFindMany,
    mocks.batchFindMany,
    mocks.medicineFindMany,
    mocks.locationFindMany,
  ])
    lookup.mockResolvedValue([]);
  mocks.valuation.mockResolvedValue([
    {
      branchId: 'branch_1',
      lotId: 'lot_1',
      locationId: null,
      medicineId: null,
      manufacturingBatchId: null,
      unitCostMinor: null,
      valueMinor: 12345,
    },
  ]);
  mocks.margin.mockResolvedValue([
    { key: null, revenueMinor: -100, discountMinor: -10, cogsMinor: -60, grossMarginMinor: -30 },
  ]);
  mocks.leakage.mockResolvedValue([
    {
      branchId: 'branch_1',
      medicineId: null,
      discountMinor: 10,
      writeOffMinor: 20,
      shrinkageMinor: -40,
      totalMinor: -10,
    },
  ]);
});

type FinanceCaller = ReturnType<typeof caller>;
const ledgerCases = [
  {
    name: 'perpetualValuation',
    reader: mocks.valuation,
    input: { branchId: input.branchId, at: input.to },
    expectedReaderInput: new Date(input.to),
    invoke: (api: FinanceCaller, value: unknown) =>
      api.perpetualValuation(value as Parameters<FinanceCaller['perpetualValuation']>[0]),
    invalid: [
      { at: '2026-09-03' },
      { at: '2026-02-30T00:00:00Z' },
      { at: '2026-09-03T00:00:00' },
      { at: '9999-01-01T00:00:00Z' },
      { at: null },
    ],
  },
  {
    name: 'grossMargin',
    reader: mocks.margin,
    input: { ...input, by: 'branch' },
    expectedReaderInput: { from: new Date(input.from), to: new Date(input.to), by: 'branch' },
    invoke: (api: FinanceCaller, value: unknown) =>
      api.grossMargin(value as Parameters<FinanceCaller['grossMargin']>[0]),
    invalid: [
      { from: '2026-09-01' },
      { to: input.from },
      { to: '2026-08-31T00:00:00Z' },
      { to: '2026-12-02T00:00:00.001Z' },
      { by: 'arbitrary_sql' },
      { by: undefined },
    ],
  },
  {
    name: 'leakageReport',
    reader: mocks.leakage,
    input,
    expectedReaderInput: { from: new Date(input.from), to: new Date(input.to) },
    invoke: (api: FinanceCaller, value: unknown) =>
      api.leakageReport(value as Parameters<FinanceCaller['leakageReport']>[0]),
    invalid: [
      { from: '2026-09-01' },
      { to: input.from },
      { to: '2026-08-31T00:00:00Z' },
      { to: '2026-12-02T00:00:00.001Z' },
      { to: '2026-02-30T00:00:00Z' },
    ],
  },
];

describe.each(ledgerCases)(
  '$name ledger boundary',
  ({ reader, input: valid, invoke, invalid, expectedReaderInput }) => {
    it('delegates once with server organization, active branch and exact dates; preserves raw rows', async () => {
      const result = await invoke(caller(), valid);
      expect(reader).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ pharmacyBranch: expect.any(Object) }),
        { organizationId: 'org_1', branchId: 'branch_1' },
        expectedReaderInput
      );
      expect(mocks.branchFindFirst).toHaveBeenCalledWith({
        where: { organizationId: 'org_1', id: 'branch_1', active: true },
        select: { id: true },
      });
      expect(result.rows).toBe(await reader.mock.results[0].value);
      expect(result).toMatchObject({
        scope: { organizationId: 'org_1', branchId: 'branch_1' },
        timezone: 'UTC',
        moneyUnit: 'integer_minor',
        currency: null,
        currencyStatus: 'not_recorded_by_ledger_reader',
        definition: expect.any(String),
        source: 'finance_journal_lines',
        coverage: {
          completeness: 'unknown',
          costCoverage: 'unknown',
          refunds: 'included_only_when_posted_as_reversals',
        },
        freshness: { retrievedAt: expect.any(Date), latestPostingAt: null },
        period:
          'at' in valid && typeof valid.at === 'string'
            ? { at: new Date(valid.at), bounds: 'through_inclusive' }
            : { from: new Date(input.from), to: new Date(input.to), bounds: '[from,to)' },
      });
      expect(mocks.can.mock.calls.map((call) => call[1])).toEqual([
        'admin:access',
        'reports:operational',
        'reports:financial',
      ]);
    });

    it.each(['admin:access', 'reports:operational', 'reports:financial'])(
      'denies missing %s before scope reads',
      async (action) => {
        mocks.can.mockImplementation(async (_subject, requested) => requested !== action);
        await expect(invoke(caller(), valid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mocks.branchFindFirst).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
      }
    );

    it.each(['EMPLOYEE', 'HR', 'MANAGER'])(
      'denies %s even with allowed capabilities',
      async (role) => {
        await expect(invoke(caller(role), valid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mocks.branchFindFirst).not.toHaveBeenCalled();
        expect(reader).not.toHaveBeenCalled();
      }
    );

    it('denies unauthenticated requests', async () => {
      await expect(invoke(caller('ADMIN', { session: null }), valid)).rejects.toMatchObject({
        code: 'UNAUTHORIZED',
      });
      expect(reader).not.toHaveBeenCalled();
    });

    it('denies missing licensed reports', async () => {
      vi.mocked(hasModule).mockReturnValue(false);
      await expect(invoke(caller(), valid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.branchFindFirst).not.toHaveBeenCalled();
      expect(reader).not.toHaveBeenCalled();
    });

    it('denies mismatched organization context', async () => {
      await expect(
        invoke(
          caller('ADMIN', { organization: { id: 'foreign_org' } as TRPCContext['organization'] }),
          valid
        )
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.branchFindFirst).not.toHaveBeenCalled();
      expect(reader).not.toHaveBeenCalled();
    });

    it('denies foreign, inactive or absent branch', async () => {
      mocks.branchFindFirst.mockResolvedValue(null);
      await expect(invoke(caller(), valid)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(reader).not.toHaveBeenCalled();
    });

    it.each([
      ...invalid,
      { branchId: '' },
      { branchId: 'x'.repeat(129) },
      { organizationId: 'foreign_org' },
    ])('refuses invalid input %j before ledger access', async (change) => {
      await expect(invoke(caller(), { ...valid, ...change })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(reader).not.toHaveBeenCalled();
    });

    it('keeps empty coverage unknown', async () => {
      reader.mockResolvedValue([]);
      const result = await invoke(caller(), valid);
      expect(result.rows).toEqual([]);
      expect(result.coverage).toMatchObject({
        completeness: 'unknown',
        emptyRows: 'no_matching_postings_not_proof_of_zero_activity',
      });
    });

    it('propagates reader failures without fallback results or writes', async () => {
      reader.mockRejectedValue(new Error('ledger unavailable'));
      await expect(invoke(caller(), valid)).rejects.toThrow('ledger unavailable');
      expect(mocks.transaction).not.toHaveBeenCalled();
    });
  }
);

describe('ledger date and dimension delegation', () => {
  it.each(['line', 'batch', 'product', 'branch', 'productClass'] as const)(
    'accepts margin dimension %s and exact 92-day boundary',
    async (by) => {
      const result = await caller().grossMargin({ ...input, to: '2026-12-02T00:00:00Z', by });
      expect(result.by).toBe(by);
      expect(mocks.margin.mock.calls[0][2]).toEqual({
        from: new Date(input.from),
        to: new Date('2026-12-02T00:00:00Z'),
        by,
      });
    }
  );

  it('normalizes offset instants without changing elapsed period bounds', async () => {
    await caller().leakageReport({
      ...input,
      from: '2026-09-01T05:00:00+05:00',
      to: '2026-12-02T05:00:00+05:00',
    });
    expect(mocks.leakage.mock.calls[0][2]).toEqual({
      from: new Date(input.from),
      to: new Date('2026-12-02T00:00:00Z'),
    });
  });

  it('preserves historic valuation instead of substituting current time', async () => {
    await caller().perpetualValuation({ branchId: 'branch_1', at: '2020-01-01T05:00:00+05:00' });
    expect(mocks.valuation.mock.calls[0][2]).toEqual(new Date('2020-01-01T00:00:00Z'));
  });

  it('keeps simultaneous branch requests isolated', async () => {
    mocks.branchFindFirst.mockImplementation(async ({ where }) => ({ id: where.id }));
    await Promise.all([
      caller().grossMargin({ ...input, by: 'branch' }),
      caller('ADMIN', {}, { assigned: ['branch_2'] }).grossMargin({
        ...input,
        branchId: 'branch_2',
        by: 'product',
      }),
    ]);
    expect(mocks.margin.mock.calls.map((call) => [call[1], call[2].by])).toEqual([
      [{ organizationId: 'org_1', branchId: 'branch_1' }, 'branch'],
      [{ organizationId: 'org_1', branchId: 'branch_2' }, 'product'],
    ]);
  });
});
describe('ledger report names and currency', () => {
  const pkr = { organization: { id: 'org_1', currency: 'PKR' } as TRPCContext['organization'] };

  it('reports the organization currency instead of currency unknown', async () => {
    const result = await caller('ADMIN', pkr).grossMargin({ ...input, by: 'batch' });
    expect(result).toMatchObject({ currency: 'PKR', currencyStatus: 'organization_setting' });
  });

  it('labels amounts with the currency their entries were posted in, not the setting', async () => {
    mocks.currencies.mockResolvedValue(['PKR']);
    const usd = { organization: { id: 'org_1', currency: 'USD' } as TRPCContext['organization'] };
    const result = await caller('ADMIN', usd).grossMargin({ ...input, by: 'batch' });
    expect(result).toMatchObject({ currency: 'PKR', currencyStatus: 'posted_entry_currency' });
    expect(mocks.currencies).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org_1', branchId: 'branch_1' },
      {
        accountCodes: ['SALES_REVENUE', 'SALES_DISCOUNT', 'COST_OF_GOODS_SOLD'],
        from: new Date(input.from),
        to: new Date(input.to),
      }
    );
  });

  it('labels true profit with its posted currency', async () => {
    mocks.trueProfit.mockResolvedValue([
      { key: 'TABLET', revenueMinor: 900, discountMinor: 0, cogsMinor: 600, grossMarginMinor: 300 },
    ]);
    mocks.currencies.mockResolvedValue(['PKR']);
    const result = await caller().trueProfit({ ...input, by: 'category' });
    expect(result).toMatchObject({ currency: 'PKR', currencyStatus: 'posted_entry_currency' });
    expect(mocks.currencies).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org_1', branchId: 'branch_1' },
      {
        accountCodes: ['SALES_REVENUE', 'SALES_DISCOUNT', 'COST_OF_GOODS_SOLD'],
        from: new Date(input.from),
        to: new Date(input.to),
      }
    );
  });

  it('never labels summed amounts from mixed currencies with one currency', async () => {
    mocks.currencies.mockResolvedValue(['PKR', 'USD']);
    const result = await caller('ADMIN', pkr).perpetualValuation({
      branchId: 'branch_1',
      at: input.to,
    });
    expect(result).toMatchObject({ currency: null, currencyStatus: 'mixed_posted_currencies' });
    expect(mocks.currencies).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org_1', branchId: 'branch_1' },
      {
        accountCodes: ['INVENTORY', 'INVENTORY_IN_TRANSIT'],
        to: new Date(input.to),
        inclusive: true,
      }
    );
  });

  it('never reports another organization or malformed currency', async () => {
    const malformed = { organization: { id: 'org_1', currency: 'pkr ' } };
    const result = await caller('ADMIN', malformed as Partial<TRPCContext>).leakageReport(input);
    expect(result).toMatchObject({
      currency: null,
      currencyStatus: 'not_recorded_by_ledger_reader',
    });
  });

  it('resolves valuation ids to branch, batch, medicine and location names in the organization', async () => {
    mocks.valuation.mockResolvedValue([
      {
        branchId: 'branch_1',
        lotId: 'lot_1',
        locationId: 'loc_1',
        medicineId: 'med_1',
        manufacturingBatchId: 'batch_1',
        unitCostMinor: 100,
        valueMinor: 500,
      },
    ]);
    mocks.unallocated.mockResolvedValue(BigInt(-725));
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.lotFindMany.mockResolvedValue([
      { id: 'lot_1', batch: { batchNumber: 'B12', medicine: { productName: 'Panadol' } } },
    ]);
    mocks.locationFindMany.mockResolvedValue([{ id: 'loc_1', name: 'Front shelf' }]);
    mocks.medicineFindMany.mockResolvedValue([{ id: 'med_1', productName: 'Panadol' }]);
    mocks.batchFindMany.mockResolvedValue([
      { id: 'batch_1', batchNumber: 'B12', medicine: { productName: 'Panadol' } },
    ]);
    const result = await caller('ADMIN', pkr).perpetualValuation({
      branchId: 'branch_1',
      at: input.to,
    });
    expect(result.unallocatedValueMinor).toBe(BigInt(-725));
    expect(mocks.unallocated).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org_1', branchId: 'branch_1' },
      new Date(input.to)
    );
    expect(result.labels).toEqual({
      branches: { branch_1: 'Main' },
      lots: { lot_1: 'Panadol · batch B12' },
      batches: { batch_1: 'Panadol · batch B12' },
      medicines: { med_1: 'Panadol' },
      locations: { loc_1: 'Front shelf' },
    });
    expect(mocks.lotFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', id: { in: ['lot_1'] } } })
    );
  });

  it('labels margin batches with batch number and medicine name', async () => {
    mocks.margin.mockResolvedValue([
      {
        key: 'batch_1',
        revenueMinor: 900,
        discountMinor: 0,
        cogsMinor: 600,
        grossMarginMinor: 300,
      },
      { key: null, revenueMinor: -354, discountMinor: 0, cogsMinor: 0, grossMarginMinor: -354 },
    ]);
    mocks.batchFindMany.mockResolvedValue([
      { id: 'batch_1', batchNumber: 'B12', medicine: { productName: 'Panadol' } },
    ]);
    const result = await caller().grossMargin({ ...input, by: 'batch' });
    expect(result.labels.batches).toEqual({ batch_1: 'Panadol · batch B12' });
    expect(mocks.batchFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', id: { in: ['batch_1'] } } })
    );
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });
});

describe('finance comparison boundary', () => {
  it('requires ADMIN plus operational and financial capability', async () => {
    await caller().marginComparison(input);
    expect(mocks.can.mock.calls.map((call) => call[1])).toEqual([
      'admin:access',
      'reports:operational',
      'reports:financial',
    ]);
  });
  it.each([0, 1, 2])('denies failed capability %i before branch reads', async (index) => {
    mocks.can.mockImplementation(
      async (_subject, action) =>
        action !== ['admin:access', 'reports:operational', 'reports:financial'][index]
    );
    await expect(caller().marginComparison(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(mocks.comparison).not.toHaveBeenCalled();
  });
  it('enforces owner role even when capability mock allows', async () => {
    await expect(caller('EMPLOYEE').marginComparison(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.comparison).not.toHaveBeenCalled();
  });
  it('requires Pharmacy reports entitlement', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().marginComparison(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });
  it('rejects foreign, inactive or absent branch', async () => {
    mocks.branchFindFirst.mockResolvedValue(null);
    await expect(caller().marginComparison(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', id: 'branch_1', active: true },
      select: { id: true },
    });
    expect(mocks.comparison).not.toHaveBeenCalled();
  });
  it('passes tenant-scoped arguments to the single-statement read', async () => {
    await expect(caller().marginComparison(input)).resolves.toEqual({ differenceMinor: 42 });
    expect(mocks.comparison).toHaveBeenCalledWith(
      expect.objectContaining({ pharmacyBranch: expect.any(Object) }),
      { organizationId: 'org_1', branchId: 'branch_1' },
      { from: new Date(input.from), to: new Date(input.to) }
    );
  });
  it('refuses a bookkeeping write when the branch is missing, inactive, or outside the workspace', async () => {
    mocks.branchFindMany.mockResolvedValue([]);
    await expect(
      caller().post({
        branchId: 'branch_1',
        reference: 'PAY-1',
        kind: 'SUPPLIER_PAYMENT',
        amountMinor: 100,
        occurredAt: new Date('2026-09-01T00:00:00Z'),
        idempotencyKey: 'key-1',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'That record is not in this workspace.',
    });
    expect(mocks.branchFindMany).toHaveBeenCalledWith({
      where: { id: { in: ['branch_1'] }, organizationId: 'org_1', active: true },
      select: { id: true },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
  it('refuses a bank-line import when the branch is missing, inactive, or outside the workspace', async () => {
    mocks.branchFindMany.mockResolvedValue([]);
    await expect(
      caller().importBankLine({
        branchId: 'branch_1',
        statementRef: 'stmt_1',
        lineReference: 'line_1',
        bookedAt: new Date('2026-09-01T00:00:00Z'),
        amountMinor: 100,
        description: 'Deposit',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'That record is not in this workspace.',
    });
    expect(mocks.branchFindMany).toHaveBeenCalledWith({
      where: { id: { in: ['branch_1'] }, organizationId: 'org_1', active: true },
      select: { id: true },
    });
    expect(mocks.bankLineCreate).not.toHaveBeenCalled();
  });

  it.each([
    { from: '2026-09-01' },
    { to: '2027-09-01T00:00:00Z' },
    { to: input.from },
    { branchId: '' },
  ])('rejects invalid bounds/scope %j', async (change) => {
    await expect(caller().marginComparison({ ...input, ...change })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.comparison).not.toHaveBeenCalled();
  });
});

describe('cash-flow forecast boundary', () => {
  const forecastInput = {
    branchId: 'branch_1',
    asOfDate: '2026-10-29',
    openingCashMinor: 1_000,
    minimumCashReserveMinor: 100,
    annualCashValueBps: 1_200,
    salesCashEstimates: [],
    khataCollectionEstimates: [],
    payables: [{ id: 'bill_1', dueDate: '2026-11-08', amountMinor: 200 }],
  };

  it('checks report permissions and active tenant branch without writing to the ledger', async () => {
    const result = await caller().cashFlowForecast(forecastInput);
    expect(result).toMatchObject({
      status: 'ESTIMATE',
      windows: [
        { days: 30, closingCashMinor: 800 },
        { days: 60, closingCashMinor: 800 },
        { days: 90, closingCashMinor: 800 },
      ],
    });
    expect(mocks.can.mock.calls.map((call) => call[1])).toEqual([
      'admin:access',
      'reports:operational',
      'reports:financial',
    ]);
    expect(mocks.branchFindFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', id: 'branch_1', active: true },
      select: { id: true },
    });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it.each(['admin:access', 'reports:operational', 'reports:financial'])(
    'denies a missing %s capability',
    async (action) => {
      mocks.can.mockImplementation(async (_subject, requested) => requested !== action);
      await expect(caller().cashFlowForecast(forecastInput)).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    }
  );

  it.each(['EMPLOYEE', 'HR', 'MANAGER'])('denies the %s role', async (role) => {
    await expect(caller(role).cashFlowForecast(forecastInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it('denies unauthenticated requests', async () => {
    await expect(
      caller('ADMIN', { session: null }).cashFlowForecast(forecastInput)
    ).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
  });

  it('requires a reports license', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().cashFlowForecast(forecastInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it('denies a mismatched organization', async () => {
    await expect(
      caller('ADMIN', {
        organization: { id: 'foreign_org' } as TRPCContext['organization'],
      }).cashFlowForecast(forecastInput)
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it('denies a foreign, inactive or absent branch', async () => {
    mocks.branchFindFirst.mockResolvedValue(null);
    await expect(caller().cashFlowForecast(forecastInput)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });

  it.each([
    { dueDate: '2026-10-29' },
    { dueDate: '2026-10-28' },
    { earlyPayDate: '2026-10-29' },
    { earlyPayDate: '2026-11-08' },
    { earlyPayDate: '2026-11-09' },
  ])('returns BAD_REQUEST for invalid payment dates %j', async (change) => {
    await expect(
      caller().cashFlowForecast({
        ...forecastInput,
        payables: [{ ...forecastInput.payables[0], ...change }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });

  it('returns BAD_REQUEST when forecast totals exceed safe integer precision', async () => {
    await expect(
      caller().cashFlowForecast({
        ...forecastInput,
        openingCashMinor: Number.MAX_SAFE_INTEGER,
        salesCashEstimates: [{ id: 'sales', date: '2026-10-30', amountMinor: 1 }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
  });
});

it('reads an admitted ledger for a Finance employee and refuses an unassigned branch', async () => {
  mocks.can.mockImplementation(async (_subject, action) =>
    ['finance:read', 'reports:operational', 'reports:financial'].includes(action)
  );
  await expect(
    caller('EMPLOYEE', {}, { assigned: [input.branchId] }).marginComparison(input)
  ).resolves.toEqual({
    differenceMinor: 42,
  });
  await expect(
    caller('EMPLOYEE', {}, { assigned: [input.branchId] }).marginComparison({
      ...input,
      branchId: 'other',
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your finance scope.' });
  expect(mocks.comparison).toHaveBeenCalledTimes(1);
});

it('allows a Finance employee to import a bank line only for an assigned branch', async () => {
  mocks.can.mockImplementation(async (_subject, action) =>
    ['finance:read', 'finance:manage'].includes(action)
  );
  mocks.branchFindMany.mockResolvedValue([{ id: input.branchId }]);
  const line = {
    branchId: input.branchId,
    statementRef: 'statement',
    lineReference: 'line',
    bookedAt: new Date(),
    amountMinor: 100,
    description: 'Deposit',
  };
  mocks.bankLineCreate.mockResolvedValue({ id: 'recorded' });
  await expect(
    caller('EMPLOYEE', {}, { assigned: [input.branchId] }).importBankLine(line)
  ).resolves.toMatchObject({ id: 'recorded' });
  await expect(
    caller('EMPLOYEE', {}, { assigned: [input.branchId] }).importBankLine({
      ...line,
      branchId: 'other',
    })
  ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your finance scope.' });
  expect(mocks.bankLineCreate).toHaveBeenCalledTimes(1);
});

it('reserves publishing a tax profile for administrators even at an assigned Finance branch', async () => {
  await expect(
    caller('EMPLOYEE', {}, { assigned: ['branch_1'] }).publishTaxProfile({
      branchId: 'branch_1',
      name: 'Synthetic tax',
      effectiveFrom: '2026-11-01',
      approvalReference: 'review',
      idempotencyKey: 'tax1',
      rules: [{ productClass: 'FRONT_SHOP', pctHsCode: '1234', priceMode: 'EXCLUSIVE', rate: '0' }],
    })
  ).rejects.toMatchObject({
    code: 'FORBIDDEN',
    message: 'Only an administrator can publish a tax profile.',
  });
});

describe('financialStatements', () => {
  it('explains the posting window and internal transfers without exposing account codes', async () => {
    const { definition } = await caller().financialStatements({ ...input, page: 1 });
    expect(definition).toContain('only posted entries for this branch');
    expect(definition).toContain('include the start time and exclude the end time');
    expect(definition).toContain('cash and bank movements within each entry');
    expect(definition).toContain('internal transfers count as neither money in nor money out');
    expect(definition).not.toMatch(/\b(CASH|BANK)\b|\[from,to\)/);
  });

  it('denies missing finance:read before any branch lookup', async () => {
    mocks.can.mockImplementation(async (_subject, requested) => requested !== 'finance:read');
    await expect(caller().financialStatements({ ...input, page: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });
});

describe('branch reach (OW4)', () => {
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your report scope.' };
  const forecast = {
    branchId: 'branch_2',
    openingCashMinor: 1000,
    salesCashEstimates: [],
    payables: [],
  };
  const reads = {
    perpetualValuation: (api: FinanceCaller) =>
      api.perpetualValuation({ branchId: 'branch_2', at: input.to }),
    grossMargin: (api: FinanceCaller) =>
      api.grossMargin({ ...input, branchId: 'branch_2', by: 'branch' }),
    leakageReport: (api: FinanceCaller) => api.leakageReport({ ...input, branchId: 'branch_2' }),
    financialStatements: (api: FinanceCaller) =>
      api.financialStatements({ ...input, branchId: 'branch_2', page: 1 }),
    marginComparison: (api: FinanceCaller) =>
      api.marginComparison({ ...input, branchId: 'branch_2' }),
    cashFlowForecast: (api: FinanceCaller) =>
      api.cashFlowForecast(forecast as unknown as Parameters<FinanceCaller['cashFlowForecast']>[0]),
  } as const;

  it.each(Object.keys(reads) as (keyof typeof reads)[])(
    '%s refuses an administrator assigned to another branch before reading any branch',
    async (name) => {
      await expect(reads[name](caller())).rejects.toMatchObject(refusal);
      expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    }
  );

  it.each(['owner', 'holder'] as const)(
    'a ledger report is served to the %s at a branch they are not assigned to',
    async (kind) => {
      mocks.branchFindFirst.mockResolvedValue({ id: 'branch_2' });
      await expect(
        reads.leakageReport(caller('ADMIN', {}, { kind, assigned: [] }))
      ).resolves.toBeDefined();
    }
  );

  it('an administrator is served at their own assigned branch only', async () => {
    await expect(caller().leakageReport(input)).resolves.toBeDefined();
    await expect(reads.leakageReport(caller())).rejects.toMatchObject(refusal);
  });

  it('the bookkeeping workspace refuses an unassigned administrator and serves the owner', async () => {
    await expect(caller().workspace({ branchId: 'branch_2' })).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Branch not found.',
    });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
  });

  it('a bookkeeping write refuses an unassigned administrator before it writes', async () => {
    await expect(
      caller().importBankLine({
        branchId: 'branch_2',
        statementRef: 'S1',
        lineReference: 'L1',
        bookedAt: new Date('2026-09-01T00:00:00Z'),
        amountMinor: 100,
        description: 'Deposit',
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'That record is not in this workspace.',
    });
    expect(mocks.bankLineCreate).not.toHaveBeenCalled();
  });
});
