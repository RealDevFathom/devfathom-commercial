import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fetchRequestHandler } from '@trpc/server/adapters/fetch';

const mocks = vi.hoisted(() => ({
  branchReach: vi.fn(),
  repeatRead: vi.fn().mockResolvedValue({ horizons: [] }),
  marketingRead: vi.fn().mockResolvedValue({}),
  can: vi.fn<typeof import('@/lib/abac').can>(async () => false),
  branchFindMany: vi.fn(),
  supplierFindMany: vi.fn(),
  ingredientFindMany: vi.fn(),
  batchFindMany: vi.fn(),
  settingUpsert: vi.fn(),
  userFindUnique: vi.fn(),
  branchFindFirst: vi.fn(),
  assignmentFindMany: vi.fn(async (): Promise<{ branchId: string }[]> => []),
  userFindFirst: vi.fn(),
  userCount: vi.fn(),
  credentialFindFirst: vi.fn(),
  credentialUpdate: vi.fn(),
  verifyPin: vi.fn(),
  queryRaw: vi.fn(),
  executeRaw: vi.fn(),
  auditCreate: vi.fn(),
  reportFindFirst: vi.fn(),
  reportFindMany: vi.fn(),
  reportCreate: vi.fn(),
  reportUpdate: vi.fn(),
  reportUpdateManyAndReturn: vi.fn(),
  replenishment: vi.fn(),
  stockDashboard: vi.fn(),
  stockDigest: vi.fn(),
  anomalyRead: vi.fn(),
  anomalyAcknowledge: vi.fn(),
  anomalySnooze: vi.fn(),
  expiryRead: vi.fn(),
  packRead: vi.fn(),
  returnsRead: vi.fn(),
  creditsRead: vi.fn(),
  refresh: vi.fn(),
  createDraft: vi.fn(),
  comparisonRead: vi.fn(),
  annotateAudit: vi.fn(),
  recordAudit: vi.fn(),
  comparisonTx: {},
  transaction: vi.fn(),
  windowCreate: vi.fn(),
  windowFindFirst: vi.fn(),
  windowCount: vi.fn(),
  windowFindMany: vi.fn(),
  windowDeleteMany: vi.fn(),
  saleFindMany: vi.fn(),
}));
// DEV-879: these fixtures model an approver with no approval authenticator, so the PIN is
// checked exactly as before. approval-authenticator.test.ts covers the authenticator path.
vi.mock('@/lib/approval-authenticator', async () => {
  const { verifyOperatorCredential } = await import('@/lib/restaurant/operator-credentials');
  return {
    verifyApprovalSecret: async (
      _db: unknown,
      input: { secret: string; credentialHash: string }
    ) =>
      (await verifyOperatorCredential('PIN', input.secret, input.credentialHash)) ? 'PIN' : null,
  };
});
vi.mock('@/lib/pharmacy/replenishment-report', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/replenishment-report')>()),
  readPharmacyReplenishmentReport: mocks.replenishment,
}));

vi.mock('@/lib/pharmacy/owner-watch', async (load) => ({
  ...(await load<typeof import('@/lib/pharmacy/owner-watch')>()),
  readCustomerPosition: vi.fn().mockResolvedValue({ total: 1500, overdue: 200, count: 1 }),
  readSupplierPosition: vi.fn().mockResolvedValue({
    balances: [{ currency: 'AED', total: 1200, overdue: 400 }],
    due: 1,
    complete: true,
  }),
}));
vi.mock('@/lib/pharmacy/branch-comparison', () => ({
  readPharmacyBranchComparison: mocks.comparisonRead,
}));

vi.mock('@/lib/restaurant/operator-credentials', async () => ({
  ...(await vi.importActual<typeof import('@/lib/restaurant/operator-credentials')>(
    '@/lib/restaurant/operator-credentials'
  )),
  verifyOperatorCredential: mocks.verifyPin,
}));

vi.mock('@/lib/pharmacy/stock-signals-operations', () => ({
  roleDashboard: mocks.stockDashboard,
  ownerDigest: mocks.stockDigest,
  refreshStockSignals: mocks.refresh,
  createDraftAction: mocks.createDraft,
}));
vi.mock('@/lib/pharmacy/anomaly-signals-operations', () => ({
  readPharmacyAnomalySignals: mocks.anomalyRead,
  refreshPharmacyAnomalySignals: mocks.refresh,
  acknowledgePharmacyAnomalySignal: mocks.anomalyAcknowledge,
  snoozePharmacyAnomalySignal: mocks.anomalySnooze,
}));
vi.mock('@/lib/pharmacy/pack-authentication-operations', () => ({
  readPackAuthenticationFlags: mocks.packRead,
  acknowledgePackAuthenticationFlag: vi.fn(),
}));
vi.mock('@/lib/pharmacy/expiry-advisor-operations', () => ({
  readExpiryAdvice: mocks.expiryRead,
  proposeExpiryReturn: mocks.createDraft,
}));
vi.mock('@/lib/pharmacy/purchasing-console', () => ({
  listPurchaseReturns: mocks.returnsRead,
  listSupplierCredits: mocks.creditsRead,
}));

vi.mock('@/lib/pharmacy/repeat-purchasing', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/repeat-purchasing')>(
    '@/lib/pharmacy/repeat-purchasing'
  )),
  readRepeatPurchasing: mocks.repeatRead,
}));

vi.mock('@/lib/pharmacy/marketing-report', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/marketing-report')>(
    '@/lib/pharmacy/marketing-report'
  )),
  readPharmacyMarketingReport: mocks.marketingRead,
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
  annotateAudit: mocks.annotateAudit,
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn((path: string) => path !== 'exportCsv'),
  recordTrpcAudit: mocks.recordAudit,
}));

/**
 * OW4: the reports in this file are tested for what they do with the branches a person reaches;
 * the resolver itself has its own tests and database tests. Here the person is the owner
 * (organisation-wide) unless a test says otherwise with `reachOnly(...)`.
 */
vi.mock('@/lib/pharmacy/branch-admission', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/branch-admission')>()),
  branchReach: mocks.branchReach,
}));
const EVERY_BRANCH = ['branch_1', 'branch_2', 'assigned', 'other', 'branch-a', 'branch-b'];
function reachOnly(...branchIds: string[]) {
  mocks.branchReach.mockResolvedValue({ organisationWide: false, reason: null, branchIds });
}
function reachEverything() {
  mocks.branchReach.mockResolvedValue({
    organisationWide: true,
    reason: 'owner',
    branchIds: EVERY_BRANCH,
  });
}

import { hasModule } from '@/lib/entitlements';
import type { TRPCContext } from '../trpc';
import * as ownerTrading from '@/lib/pharmacy/owner-trading';
import * as dashboardTrade from '@/lib/pharmacy/dashboard-trade';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import { pharmacyReportAccessDetail, pharmacyReportsRouter } from './pharmacy-reports';

function context(role = 'ADMIN', audit: TRPCContext['audit'] = { detail: {} }) {
  const db = {
    $queryRaw: mocks.queryRaw,
    $executeRaw: mocks.executeRaw,
    auditLog: { create: mocks.auditCreate },
    user: {
      findFirst: mocks.userFindFirst,
      findUnique: mocks.userFindUnique,
      count: mocks.userCount,
    },
    pharmacyBranchAssignment: { findMany: mocks.assignmentFindMany },
    restaurantOperatorCredential: {
      findFirst: mocks.credentialFindFirst,
      update: mocks.credentialUpdate,
    },
    pharmacyBranch: { findMany: mocks.branchFindMany, findFirst: mocks.branchFindFirst },
    pharmacySupplier: { findMany: mocks.supplierFindMany },
    ingredient: { findMany: mocks.ingredientFindMany },
    pharmacyManufacturingBatch: { findMany: mocks.batchFindMany },
    pharmacyPharmacovigilanceReport: {
      findFirst: mocks.reportFindFirst,
      findMany: mocks.reportFindMany,
      create: mocks.reportCreate,
      update: mocks.reportUpdate,
      updateManyAndReturn: mocks.reportUpdateManyAndReturn,
    },
    pharmacyOwnerDigestSetting: { upsert: mocks.settingUpsert, findMany: async () => [] },
    pharmacyOwnerDigestCapture: { findMany: async () => [] },
    pharmacySeasonalWindow: {
      create: mocks.windowCreate,
      findFirst: mocks.windowFindFirst,
      count: mocks.windowCount,
      findMany: mocks.windowFindMany,
      deleteMany: mocks.windowDeleteMany,
    },
    pharmacySale: { findMany: mocks.saleFindMany },
  };
  // Interactive transactions run against the same mocked client delegates.
  Object.assign(mocks.comparisonTx, db);
  return {
    db: { ...db, $transaction: mocks.transaction },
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
    audit,
  } as unknown as TRPCContext;
}

function caller(role = 'ADMIN', audit: TRPCContext['audit'] = { detail: {} }) {
  return pharmacyReportsRouter.createCaller(context(role, audit));
}

function pvCaller() {
  mocks.branchFindFirst.mockResolvedValue({ id: 'branch_1' });
  return caller();
}

describe('normal Reports daily work pack', () => {
  const input = { from: '2026-09-01', to: '2026-09-10', asOf: '2026-09-11T00:00:00Z' };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    mocks.userFindUnique.mockResolvedValue({
      organizationRole: { key: 'finance', isSystem: true },
    });
    vi.mocked(hasModule).mockImplementation(
      (_entitlements, module) => module === 'pharmacy-reports'
    );
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.assignmentFindMany.mockResolvedValue([]);
    mocks.stockDashboard.mockResolvedValue([]);
    mocks.stockDigest.mockImplementation(async (_db, scope, actorId) => ({
      branchId: scope.branchId,
      ownerUserId: actorId,
      overdue: [],
      dueSoon: [],
      stale: [],
      resuming: [],
    }));
    mocks.anomalyRead.mockResolvedValue([]);
    mocks.expiryRead.mockResolvedValue([]);
    mocks.returnsRead.mockResolvedValue([]);
    mocks.creditsRead.mockResolvedValue([]);
  });

  it('includes financial work only for the Finance employee’s admitted branches', async () => {
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'other', name: 'Other' },
    ]);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    const pack = await caller('EMPLOYEE').dailyWorkPack(input);
    expect(pack.permissions.financial).toBe(true);
    expect(pack.scope.branchIds).toEqual(['branch_1']);
    expect(pack.sources.every((source) => source.scope.branchId === 'branch_1')).toBe(true);
    await expect(
      caller('EMPLOYEE').dailyWorkPack({ ...input, branchId: 'other' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
  });

  it('shows replenishment costs only within the financial reader’s admitted branches', async () => {
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'other', name: 'Other' },
    ]);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    const input = {
      branchId: 'branch_1',
      medicineId: 'medicine',
      historyStartDate: '2026-02-01',
      originDate: '2026-02-12',
      horizonDays: 5,
      method: 'RECENT_MEAN' as const,
    };
    reachOnly('branch_1');
    const api = caller('EMPLOYEE');
    await api.replenishment(input);
    expect(mocks.replenishment).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ financial: true, authorizedBranchIds: ['branch_1'] }),
      expect.any(Date)
    );
    await expect(api.replenishment({ ...input, branchId: 'other' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Branch is outside your report scope.',
    });
  });

  it('works with Ask Fathom disabled and repeated normal caller reads create zero actions', async () => {
    const api = caller();
    const first = await api.dailyWorkPack(input);
    const second = await api.dailyWorkPack(input);
    expect(first.sources).toHaveLength(5);
    expect(second.sources).toHaveLength(5);
    expect(first.permissions.financial).toBe(true);
    expect(first.sources.every((source) => source.status === 'available')).toBe(true);
    expect(mocks.branchFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', active: true } })
    );
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(mocks.createDraft).not.toHaveBeenCalled();
    expect(mocks.settingUpsert).not.toHaveBeenCalled();
    expect(mocks.reportUpdate).not.toHaveBeenCalled();
    expect(vi.mocked(hasModule).mock.calls.every((call) => call[1] === 'pharmacy-reports')).toBe(
      true
    );
  });

  it('returns only operational sources when financial permission is denied', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const pack = await caller().dailyWorkPack(input);
    expect(pack.sources.map((source) => source.kind)).toEqual(['stock-dashboard', 'stock-digest']);
    for (const read of [mocks.anomalyRead, mocks.expiryRead, mocks.returnsRead, mocks.creditsRead])
      expect(read).not.toHaveBeenCalled();
    expect(JSON.stringify(pack)).not.toMatch(/Minor|currency|supplier-credit|anomalies/);
  });

  it('preserves the existing owner gate even when a non-owner has financial capability', async () => {
    const pack = await caller('EMPLOYEE').dailyWorkPack(input);
    expect(pack.permissions.financial).toBe(false);
    expect(mocks.anomalyRead).not.toHaveBeenCalled();
    expect(mocks.expiryRead).not.toHaveBeenCalled();
    expect(mocks.returnsRead).not.toHaveBeenCalled();
  });

  it('denies operational permission before any branch or source reads', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller().dailyWorkPack(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.stockDashboard).not.toHaveBeenCalled();
  });

  it('denies the disabled Reports module before branch or source reads', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().dailyWorkPack(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.stockDashboard).not.toHaveBeenCalled();
  });

  it.each(['outside_branch', 'foreign_tenant_branch'])(
    'denies unauthorized branch %s before source reads',
    async (branchId) => {
      await expect(caller().dailyWorkPack({ ...input, branchId })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mocks.stockDashboard).not.toHaveBeenCalled();
      expect(mocks.anomalyRead).not.toHaveBeenCalled();
    }
  );

  it.each([
    { from: '2026-10-01', to: '2026-10-07', dashboardDemandPeriod: true },
    { from: '2026-02-30' },
    { from: '2026-09-12' },
    { asOf: '2099-01-01T00:00:00Z' },
    { organizationId: 'foreign' },
    { financial: true },
  ])('rejects invalid or client-controlled server scope: %j', async (overrides) => {
    await expect(caller().dailyWorkPack({ ...input, ...overrides })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.stockDashboard).not.toHaveBeenCalled();
  });

  it('returns partial source failure through the normal caller without raw error disclosure', async () => {
    mocks.anomalyRead.mockRejectedValue(new Error('private_user database password'));
    const pack = await caller().dailyWorkPack(input);
    expect(pack.completeness).toMatchObject({ status: 'partial', allClear: false });
    expect(pack.sources.find((source) => source.kind === 'anomalies')!.status).toBe('unavailable');
    expect(JSON.stringify(pack)).not.toContain('password');
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.branchFindFirst.mockReset();
  mocks.assignmentFindMany.mockReset().mockResolvedValue([]);
  mocks.transaction.mockImplementation((run) => run(mocks.comparisonTx));
  reachEverything();
});

describe('pharmacy administrator report bootstrap (#434)', () => {
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.userFindUnique.mockResolvedValue({ preferences: null });
  });

  it('loads branches, catalog and preferences through the shared operational grant', async () => {
    const api = caller();

    await expect(api.branches()).resolves.toMatchObject({
      organizationId: 'org_1',
      branches: [{ id: 'branch_1', name: 'Main' }],
    });
    await expect(api.catalog()).resolves.toMatchObject({
      permissions: { operational: true, financial: true },
    });
    await expect(api.getPreferences()).resolves.toMatchObject({ version: 1 });

    expect(mocks.can).toHaveBeenCalledTimes(4);
    expect(mocks.can.mock.calls.filter((call) => call[1] === 'reports:operational')).toHaveLength(
      3
    );
  });
});

describe('pharmacyReports.branches role scope (DEV-20)', () => {
  beforeEach(() => {
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] },
    ]);
  });

  it('gives an operational-report holder every active branch of the organization', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    await expect(caller().branches()).resolves.toEqual({
      organizationId: 'org_1',
      branches: [{ id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] }],
    });
    expect(mocks.branchFindMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, businessDayEndsAtHistory: true },
    });
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
  });

  // OW5: the grant says what a person may read; the branches they reach say where.
  describe('an operational-report holder reaches only the branches they reach', () => {
    beforeEach(() => {
      mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
      mocks.branchFindMany.mockResolvedValue([
        { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] },
        { id: 'branch_2', name: 'Second', businessDayEndsAtHistory: [] },
      ]);
    });

    it('lists only the assigned branch for a holder who is not organisation-wide', async () => {
      reachOnly('branch_1');
      const { branches } = await caller().branches();
      expect(branches.map((branch) => branch.id)).toEqual(['branch_1']);
    });

    it('lists every active branch for a holder who works at every branch', async () => {
      reachEverything();
      const { branches } = await caller().branches();
      expect(branches.map((branch) => branch.id)).toEqual(['branch_1', 'branch_2']);
    });

    it('refuses a holder who reaches no branch, whatever the grant', async () => {
      reachOnly();
      await expect(caller().catalog()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    });

    it('reads a branch-bound report only for a reached branch', async () => {
      reachOnly('branch_1');
      mocks.saleFindMany.mockResolvedValue([]);
      const staff = { from: '2026-09-01', to: '2026-09-02' };
      await expect(
        caller().staffingSuggestions({ ...staff, branchId: 'branch_2' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      await expect(
        caller().staffingSuggestions({ ...staff, branchId: 'branch_1' })
      ).resolves.toBeDefined();
      await expect(caller().seasonalCalendar({ branchId: 'branch_2' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
    });

    it('agrees with the assistant: the same branches for the same person', async () => {
      // The assistant tool asks `reachedBranchIds` for the branches it may answer about.
      const { reachedBranchIds } = await import('@/lib/pharmacy/finance-branch-reach');
      for (const reached of [['branch_1'], ['branch_1', 'branch_2'], []]) {
        reachOnly(...reached);
        const assistant = await reachedBranchIds(context().db as never, {
          organizationId: 'org_1',
          actorId: 'user_admin',
        });
        const router = reached.length ? await caller().branches() : { branches: [] };
        expect(router.branches.map((branch) => branch.id)).toEqual(assistant);
      }
    });
  });

  it('sends each branch day-end change as a day and an hour, never the member who made it', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    mocks.branchFindMany.mockResolvedValue([
      {
        id: 'branch_1',
        name: 'Main',
        businessDayEndsAtHistory: [
          { from: '2026-11-20', hour: 5, actorId: 'user_owner', at: '2026-11-18T18:30:00.000Z' },
        ],
      },
    ]);
    const result = await caller().branches();
    expect(result.branches).toEqual([
      { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [{ from: '2026-11-20', hour: 5 }] },
    ]);
    expect(JSON.stringify(result)).not.toContain('user_owner');
  });

  it.each(['cashier', 'pharmacist', 'procurement manager'])(
    'gives a %s only the active branches they are assigned to, never an error',
    async () => {
      mocks.can.mockResolvedValue(false);
      mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
      await expect(caller('EMPLOYEE').branches()).resolves.toEqual({
        organizationId: 'org_1',
        branches: [{ id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] }],
      });
      expect(mocks.assignmentFindMany).toHaveBeenCalledWith({
        where: { organizationId: 'org_1', userId: 'user_admin', active: true },
        select: { branchId: true },
      });
      expect(mocks.branchFindMany).toHaveBeenCalledWith({
        where: { organizationId: 'org_1', active: true, id: { in: ['branch_1'] } },
        orderBy: { name: 'asc' },
        select: { id: true, name: true, businessDayEndsAtHistory: true },
      });
    }
  );

  it('returns an empty list for an unassigned member without reading branches', async () => {
    mocks.can.mockResolvedValue(false);
    mocks.assignmentFindMany.mockResolvedValue([]);
    await expect(caller('EMPLOYEE').branches()).resolves.toEqual({
      organizationId: 'org_1',
      branches: [],
    });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('gives a session from another organization nothing, even with the operational grant', async () => {
    mocks.can.mockResolvedValue(true);
    const ctx = context();
    ctx.session!.user.organizationId = 'org_foreign';
    await expect(pharmacyReportsRouter.createCaller(ctx).branches()).resolves.toEqual({
      organizationId: 'org_1',
      branches: [],
    });
    expect(mocks.can).not.toHaveBeenCalled();
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('refuses a cashier saving the command-centre layout on the server', async () => {
    mocks.can.mockImplementation(async (_subject, action) =>
      ['pharmacy:counter', 'pharmacy:orders'].includes(action)
    );
    const { pharmacyDashboardDefault } = await import('@/lib/pharmacy/dashboard');
    await expect(
      caller('EMPLOYEE').updatePreferences(pharmacyDashboardDefault('EMPLOYEE'))
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.userFindUnique).not.toHaveBeenCalled();
  });

  it('still refuses a workspace without Pharmacy Reports before any read', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    mocks.can.mockResolvedValue(true);
    await expect(caller().branches()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
  });
});

describe('Reports supplier filter names', () => {
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] },
    ]);
    mocks.supplierFindMany.mockResolvedValue([{ id: 'sup1', name: 'Acme Distribution' }]);
  });
  afterEach(() => {
    vi.mocked(hasModule).mockReturnValue(true);
  });

  it('reads only names and filter IDs from the authenticated tenant in name order', async () => {
    await expect(caller().suppliers()).resolves.toEqual([
      { id: 'sup1', name: 'Acme Distribution' },
    ]);
    expect(mocks.supplierFindMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1' },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
  });

  it('denies supplier lookup before reading names without Reports permission', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller().suppliers()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.supplierFindMany).not.toHaveBeenCalled();
  });

  it('denies supplier lookup before reading names when Reports is not licensed', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().suppliers()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.supplierFindMany).not.toHaveBeenCalled();
  });
});

describe('Reports ingredient and batch options', () => {
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'branch_2', name: 'Second' },
    ]);
    mocks.ingredientFindMany.mockReset().mockResolvedValue([]);
    mocks.batchFindMany.mockReset().mockResolvedValue([]);
  });
  afterEach(() => {
    vi.mocked(hasModule).mockReturnValue(true);
  });

  it('limits the tenant catalogue search and resolves a selected ingredient outside the results', async () => {
    mocks.ingredientFindMany
      .mockResolvedValueOnce(
        Array.from({ length: 21 }, (_, i) => ({ id: 'i' + i, name: 'Salt ' + i }))
      )
      .mockResolvedValueOnce([{ id: 'retained', name: 'Other ingredient' }]);
    const result = await caller().filterOptions({
      dimension: 'ingredient',
      search: '  Salt  ',
      selectedId: 'retained',
    });
    expect(mocks.ingredientFindMany).toHaveBeenNthCalledWith(1, {
      where: { organizationId: 'org_1', name: { contains: 'Salt', mode: 'insensitive' } },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
      take: 21,
    });
    expect(mocks.ingredientFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { organizationId: 'org_1', id: 'retained' },
        take: 1,
      })
    );
    expect(result.more).toBe(true);
    expect(result.options).toHaveLength(21);
    expect(result.options[0]).toEqual({ id: 'retained', label: 'Other ingredient' });
    expect(result.options.at(-1)?.id).toBe('i19');
    expect(mocks.batchFindMany).not.toHaveBeenCalled();
  });

  it('searches medicine or literal batch text across historical lots in the chosen branch', async () => {
    const medicine = { productName: 'Tablet' };
    mocks.batchFindMany.mockResolvedValue([
      {
        id: 'historic',
        batchNumber: 'B_5%',
        expiresAt: new Date('2022-10-08T00:00:00Z'),
        medicine,
      },
      { id: 'opening', batchNumber: null, expiresAt: null, medicine },
    ]);
    const result = await caller().filterOptions({
      dimension: 'batch',
      branchId: 'branch_2',
      search: 'B_5%',
      selectedId: 'historic',
    });
    const match = { contains: 'B\\_5\\%', mode: 'insensitive' };
    expect(mocks.batchFindMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: 'org_1',
        lots: { some: { organizationId: 'org_1', branchId: { in: ['branch_2'] } } },
        OR: [{ batchNumber: match }, { medicine: { productName: match } }],
      },
      select: {
        id: true,
        batchNumber: true,
        expiresAt: true,
        medicine: { select: { productName: true } },
      },
      orderBy: [{ medicine: { productName: 'asc' } }, { batchNumber: 'asc' }, { id: 'asc' }],
      take: 21,
    });
    expect(result.options).toEqual([
      { id: 'historic', label: 'Tablet · Batch B_5% · Expires 2022-10-08' },
      { id: 'opening', label: 'Tablet · Batch not recorded · Expiry not recorded' },
    ]);
  });

  it('restricts both search and retained labels to reachable active branches when All is chosen', async () => {
    reachOnly('branch_1', 'inactive');
    const result = await caller().filterOptions({
      dimension: 'batch',
      search: '',
      selectedId: 'outside',
    });
    const where = {
      organizationId: 'org_1',
      lots: { some: { organizationId: 'org_1', branchId: { in: ['branch_1'] } } },
    };
    expect(mocks.batchFindMany).toHaveBeenNthCalledWith(1, expect.objectContaining({ where }));
    expect(mocks.batchFindMany).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({
        where: { ...where, id: 'outside' },
        take: 1,
      })
    );
    expect(result).toEqual({ options: [], more: false, hasMatches: false });
  });

  it.each(['ingredient', 'batch'] as const)(
    'refuses %s before reading names for an inadmissible scope',
    async (dimension) => {
      const lookup = (branchId?: string) =>
        caller().filterOptions({ dimension, branchId, search: '' });
      reachOnly('branch_1');
      await expect(lookup('branch_2')).rejects.toMatchObject({ code: 'FORBIDDEN' });
      reachOnly('inactive');
      await expect(lookup()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      reachEverything();
      vi.mocked(hasModule).mockReturnValue(false);
      await expect(lookup()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      vi.mocked(hasModule).mockReturnValue(true);
      mocks.can.mockResolvedValue(false);
      await expect(lookup()).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.batchFindMany).not.toHaveBeenCalled();
      expect(mocks.ingredientFindMany).not.toHaveBeenCalled();
    }
  );
});

describe('pharmacy owner digest capability boundary', () => {
  it('allows an owner with reports:financial and passes only active tenant branches', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_2', name: 'Second', businessDayEndsAtHistory: [] },
      { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] },
    ]);
    mocks.comparisonRead.mockResolvedValue({ rows: [] });

    await expect(
      caller().branchComparison({ from: '2026-10-01', to: '2026-10-07' })
    ).resolves.toEqual({ rows: [] });

    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_admin' }),
      'reports:financial',
      undefined,
      expect.objectContaining({ source: 'TRPC' })
    );
    expect(mocks.branchFindMany).toHaveBeenCalledWith({
      where: { organizationId: 'org_1', active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true, businessDayEndsAtHistory: true },
    });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(
      mocks.comparisonTx,
      expect.objectContaining({
        branches: [
          { id: 'branch_2', name: 'Second', businessDayEndsAtHistory: [] },
          { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: [] },
        ],
        from: '2026-10-01',
        to: '2026-10-07',
      })
    );
    expect(mocks.transaction).toHaveBeenCalledOnce();
  });

  it('uses dashboard branch scope for selected demand dates', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action !== 'admin:access');
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'branch_2', name: 'Other' },
    ]);
    mocks.userFindFirst.mockResolvedValue(null);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    reachOnly('branch_1');
    mocks.comparisonRead.mockResolvedValue({ rows: [] });
    await caller().branchComparison({
      from: '2026-10-01',
      to: '2026-10-07',
      dashboard: true,
      dashboardDemandPeriod: true,
    });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(
      mocks.comparisonTx,
      expect.objectContaining({
        branches: [expect.objectContaining({ id: 'branch_1' })],
        from: '2026-10-01',
        to: '2026-10-07',
        dashboardAt: expect.any(Date),
        dashboardDemandPeriod: true,
      })
    );
  });

  it('returns the empty comparison for an authorized owner with no active branches', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([]);
    mocks.comparisonRead.mockResolvedValue({ rows: [] });

    await expect(
      caller().branchComparison({ from: '2026-10-01', to: '2026-10-07' })
    ).resolves.toEqual({ rows: [] });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(mocks.comparisonTx, {
      branches: [],
      from: '2026-10-01',
      to: '2026-10-07',
    });
  });

  it.each([
    { from: '2026-02-30', to: '2026-03-01' },
    { from: '2026-10-07', to: '2026-10-01' },
    { from: '2026-01-01', to: '2026-04-01' },
    { from: '2026-10-01', to: '2026-10-07', branchId: 'foreign' },
    { from: '2026-10-01', to: '2026-10-07', organizationId: 'foreign' },
  ])('rejects invalid comparison filters before data access: %j', async (input) => {
    mocks.can.mockResolvedValue(true);
    await expect(caller().branchComparison(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.comparisonRead).not.toHaveBeenCalled();
  });

  it('sanitizes unexpected comparison failures in production transport responses', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    const internalMessage = 'private database host and password';
    mocks.comparisonRead.mockRejectedValueOnce(new Error(internalMessage));
    vi.stubEnv('NODE_ENV', 'production');
    try {
      const input = encodeURIComponent(
        JSON.stringify({ json: { from: '2026-10-01', to: '2026-10-07' } })
      );
      const response = await fetchRequestHandler({
        endpoint: '/trpc',
        req: new Request(`http://localhost/trpc/branchComparison?input=${input}`),
        router: pharmacyReportsRouter,
        createContext: async () => context(),
      });
      expect(response.status).toBe(500);
      const body = await response.text();
      expect(body).toContain('INTERNAL_SERVER_ERROR');
      expect(body).not.toContain(internalMessage);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('denies branch comparison without financial permission before data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().branchComparison({ from: '2026-10-01', to: '2026-10-07' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
    expect(mocks.comparisonRead).not.toHaveBeenCalled();
  });

  it('compares only assigned branches for a non-administrator with both report permissions', async () => {
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'reports:financial'
    );
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'other', name: 'Sibling' },
    ]);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    reachOnly('branch_1');
    await caller('EMPLOYEE').branchComparison({ from: '2026-10-01', to: '2026-10-07' });
    expect(
      mocks.comparisonRead.mock.calls[0][1].branches.map((branch: { id: string }) => branch.id)
    ).toEqual(['branch_1']);
  });
  it('refuses branch comparison to a financial reader without an admitted branch', async () => {
    reachOnly();
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    await expect(
      caller('EMPLOYEE').branchComparison({ from: '2026-10-01', to: '2026-10-07' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
    expect(mocks.comparisonRead).not.toHaveBeenCalled();
  });
  it('denies digest reads without reports:financial before tenant data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(caller().digestOverview()).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_admin' }),
      'reports:financial',
      undefined,
      expect.objectContaining({ source: 'TRPC' })
    );
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('denies digest setting writes without reports:financial before tenant data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().updateDigestSetting({ branchId: 'branch_1', enabled: true, time: '08:00' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_admin' }),
      'reports:financial',
      undefined,
      expect.objectContaining({ source: 'TRPC' })
    );
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.settingUpsert).not.toHaveBeenCalled();
  });

  it('denies anomaly reads without reports:financial before tenant data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().anomalySignals({ from: '2026-09-01', to: '2026-09-04' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('denies anomaly decisions without reports:financial before tenant data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().acknowledgeAnomaly({ branchId: 'branch_1', signalId: 'sig_1', reason: 'Reviewed' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  for (const operation of ['acknowledge', 'snooze'] as const) {
    const service = operation === 'acknowledge' ? mocks.anomalyAcknowledge : mocks.anomalySnooze;
    const input = { branchId: 'branch_1', signalId: 'sig_requested', reason: 'Reviewed' };
    const snoozedUntil = '2026-09-05T12:00:00+05:00';
    const decide = (ctx = context()) => {
      mocks.can.mockResolvedValue(true);
      mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
      const api = pharmacyReportsRouter.createCaller(ctx);
      return operation === 'acknowledge'
        ? api.acknowledgeAnomaly(input)
        : api.snoozeAnomaly({ ...input, snoozedUntil });
    };

    it(`anomaly audit target uses the saved ID for ${operation}`, async () => {
      const ctx = context();
      const updated = {
        id: 'sig_saved',
        status: operation === 'acknowledge' ? 'ACKNOWLEDGED' : 'SNOOZED',
      };
      service.mockResolvedValueOnce(updated);

      await expect(decide(ctx)).resolves.toBe(updated);
      expect(service).toHaveBeenCalledExactlyOnceWith(ctx.db, {
        ...input,
        actorId: 'user_admin',
        ...(operation === 'snooze' ? { snoozedUntil: new Date(snoozedUntil) } : {}),
      });
      expect(mocks.annotateAudit).toHaveBeenCalledTimes(1);
      expect(mocks.annotateAudit).toHaveBeenCalledWith(ctx, {
        targetType: 'PharmacyAnomalySignal',
        targetId: updated.id,
      });
    });

    it(`anomaly audit target stays unset when ${operation} fails`, async () => {
      service.mockRejectedValueOnce(new Error('Anomaly update failed'));
      await expect(decide()).rejects.toThrow('Anomaly update failed');
      expect(service).toHaveBeenCalledTimes(1);
      expect(mocks.annotateAudit).not.toHaveBeenCalled();
    });

    it(`anomaly audit target stays unset when ${operation} is outside branch scope`, async () => {
      reachOnly('branch_2');
      await expect(decide()).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'Branch is outside your report scope.',
      });
      expect(mocks.anomalyAcknowledge).not.toHaveBeenCalled();
      expect(mocks.anomalySnooze).not.toHaveBeenCalled();
      expect(mocks.annotateAudit).not.toHaveBeenCalled();
    });
  }

  it('denies expiry advice and proposal without reports:financial before tenant data access', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().expiryAdvice({ from: '2026-09-01', to: '2026-09-04' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();

    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().proposeExpiryReturn({ branchId: 'branch_1', lotId: 'lot_1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('scopes expiry advice and proposals to the server-resolved tenant and owner branch', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.expiryRead.mockResolvedValue([]);
    mocks.createDraft.mockResolvedValue({ id: 'return_1' });
    await caller().expiryAdvice({ from: '2026-09-01', to: '2026-09-04' });
    expect(mocks.expiryRead).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      branchIds: ['branch_1'],
    });
    await caller().proposeExpiryReturn({ branchId: 'branch_1', lotId: 'lot_1' });
    expect(mocks.createDraft).toHaveBeenCalledWith(
      expect.anything(),
      { organizationId: 'org_1', branchId: 'branch_1', actorId: 'user_admin' },
      'lot_1'
    );
  });

  it('forwards supplier, ingredient and batch filters to the expiry advisor and pack flags (DEV-256)', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.expiryRead.mockResolvedValue([]);
    mocks.packRead.mockResolvedValue([]);
    const input = {
      from: '2026-09-01',
      to: '2026-09-04',
      supplierId: 'sup_1',
      ingredientId: 'ing_1',
      batchId: 'batch_1',
    };
    await caller().expiryAdvice(input);
    expect(mocks.expiryRead).toHaveBeenLastCalledWith(expect.anything(), {
      organizationId: 'org_1',
      branchIds: ['branch_1'],
      supplierId: 'sup_1',
      ingredientId: 'ing_1',
      batchId: 'batch_1',
    });
    await caller().packAuthenticationFlags(input);
    expect(mocks.packRead).toHaveBeenLastCalledWith(expect.anything(), ['branch_1'], {
      organizationId: 'org_1',
      supplierId: 'sup_1',
      ingredientId: 'ing_1',
      batchId: 'batch_1',
    });
  });
});

describe('RX-08 pharmacovigilance state boundaries', () => {
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
  });

  const filing = {
    branchId: 'branch_1',
    kind: 'ADVERSE_DRUG_REACTION' as const,
    occurredAt: new Date('2026-09-15'),
    assertedDescription: 'Patient reported nausea.',
  };

  it('requires pharmacy:safety or pharmacy:dispense before tenant data access to file a report', async () => {
    mocks.can.mockResolvedValue(false);

    await expect(pvCaller().createPharmacovigilanceReport(filing)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });

    expect(mocks.can.mock.calls.map((call) => call[1])).toEqual([
      'pharmacy:safety',
      'pharmacy:dispense',
    ]);
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(mocks.reportCreate).not.toHaveBeenCalled();
  });

  it('lets an assigned pharmacist with only pharmacy:dispense file but not review a report', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'pharmacy:dispense');
    mocks.branchFindFirst.mockResolvedValue({ id: 'branch_1' });
    mocks.reportCreate.mockResolvedValue({ id: 'pv_1' });

    await expect(caller('EMPLOYEE').createPharmacovigilanceReport({ ...filing })).resolves.toEqual({
      id: 'pv_1',
    });
    expect(mocks.reportCreate).toHaveBeenCalledOnce();

    await expect(
      caller('EMPLOYEE').transitionPharmacovigilanceReport({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'UNDER_REVIEW',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.reportFindFirst).not.toHaveBeenCalled();
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it.each([
    [
      'transitionPharmacovigilanceReport',
      () =>
        pvCaller().transitionPharmacovigilanceReport({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'UNDER_REVIEW',
        }),
    ],
    [
      'recordPharmacovigilanceSubmission',
      () =>
        pvCaller().recordPharmacovigilanceSubmission({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'PENDING',
        }),
    ],
    [
      'exportPharmacovigilanceDrap',
      () =>
        pvCaller().exportPharmacovigilanceDrap({
          branchId: 'branch_1',
          from: new Date('2026-09-01'),
          to: new Date('2026-09-30'),
        }),
    ],
  ])('requires pharmacy:safety before tenant data access for %s', async (_procedure, invoke) => {
    mocks.can.mockResolvedValue(false);

    await expect(invoke()).rejects.toMatchObject({ code: 'FORBIDDEN' });

    expect(mocks.can).toHaveBeenCalledTimes(1);
    expect(mocks.can).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'user_admin' }),
      'pharmacy:safety',
      undefined,
      expect.objectContaining({ source: 'TRPC' })
    );
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(mocks.reportFindFirst).not.toHaveBeenCalled();
    expect(mocks.reportFindMany).not.toHaveBeenCalled();
    expect(mocks.reportCreate).not.toHaveBeenCalled();
    expect(mocks.reportUpdate).not.toHaveBeenCalled();
  });

  it.each([
    [
      'createPharmacovigilanceReport',
      mocks.reportCreate,
      () => pvCaller().createPharmacovigilanceReport(filing),
    ],
    [
      'transitionPharmacovigilanceReport',
      mocks.reportFindFirst,
      () =>
        pvCaller().transitionPharmacovigilanceReport({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'UNDER_REVIEW',
        }),
    ],
    [
      'recordPharmacovigilanceSubmission',
      mocks.reportFindFirst,
      () =>
        pvCaller().recordPharmacovigilanceSubmission({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'PENDING',
        }),
    ],
    [
      'exportPharmacovigilanceDrap',
      mocks.reportFindMany,
      () =>
        pvCaller().exportPharmacovigilanceDrap({
          branchId: 'branch_1',
          from: new Date('2026-09-01'),
          to: new Date('2026-09-30'),
        }),
    ],
  ])(
    'binds the authorized branch for row-level security before %s touches reports (#1244)',
    async (_procedure, reportCall, invoke) => {
      mocks.reportCreate.mockResolvedValue({ id: 'pv_1' });
      mocks.reportFindMany.mockResolvedValue([]);
      mocks.reportFindFirst.mockResolvedValue({
        id: 'pv_1',
        state: 'READY',
        externalSubmissionState: 'NOT_SUBMITTED',
        createdByUserId: 'maker',
        externalReference: null,
        externalFailureReason: null,
      });
      mocks.reportUpdateManyAndReturn.mockResolvedValue([{ id: 'pv_1' }]);

      await invoke();

      expect(mocks.transaction).toHaveBeenCalledOnce();
      expect(mocks.executeRaw).toHaveBeenCalledOnce();
      const [sql, branchId] = mocks.executeRaw.mock.calls[0];
      expect((sql as TemplateStringsArray).join('?')).toBe(
        "SELECT set_config('app.current_branch_id', ?, true)"
      );
      expect(branchId).toBe('branch_1');
      expect(reportCall).toHaveBeenCalled();
      expect(mocks.executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        reportCall.mock.invocationCallOrder[0]
      );
    }
  );

  // DEV-832 (F08 sibling): the DRAP safety export must not carry a seeded
  // patient's CNIC, phone or address, nor the prescriber's phone.
  it('exports only the minimal patient and prescriber fields', async () => {
    const fullPatient = {
      id: 'patient_1',
      displayName: 'Synthetic Patient',
      cnic: '35202-1234567-1',
      phone: '+923001234567',
      address: '12 Synthetic Road, Lahore',
      dateOfBirth: new Date('1980-02-03'),
    };
    const fullPrescriber = {
      id: 'doc_1',
      name: 'Dr Synthetic',
      registrationNumber: 'PMDC-1',
      phone: '+923009999999',
      facility: 'Synthetic Clinic',
    };
    const pick = (row: Record<string, unknown>, spec: unknown) =>
      spec === true
        ? row
        : Object.fromEntries(
            Object.keys((spec as { select: Record<string, true> }).select).map((key) => [
              key,
              row[key],
            ])
          );
    mocks.reportFindMany.mockImplementation(
      async ({ include }: { include: { patient: unknown; prescriber: unknown } }) => [
        {
          id: 'pv_1',
          state: 'READY',
          externalSubmissionState: 'NOT_SUBMITTED',
          patient: pick(fullPatient, include.patient),
          prescriber: pick(fullPrescriber, include.prescriber),
        },
      ]
    );

    const exported = await pvCaller().exportPharmacovigilanceDrap({
      branchId: 'branch_1',
      from: new Date('2026-09-01'),
      to: new Date('2026-09-30'),
    });

    const body = JSON.stringify(exported);
    for (const raw of [fullPatient.cnic, fullPatient.phone, fullPatient.address, '+923009999999'])
      expect(body).not.toContain(raw);
    expect(exported.reports[0]).toMatchObject({
      patient: {
        id: 'patient_1',
        displayName: 'Synthetic Patient',
        dateOfBirth: fullPatient.dateOfBirth,
      },
      prescriber: { id: 'doc_1', name: 'Dr Synthetic', registrationNumber: 'PMDC-1' },
    });
  });

  it('completing internal review does not mark the report externally submitted', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'UNDER_REVIEW',
      externalSubmissionState: 'NOT_SUBMITTED',
    });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([
      {
        id: 'pv_1',
        state: 'READY',
        externalSubmissionState: 'NOT_SUBMITTED',
      },
    ]);
    const result = await pvCaller().transitionPharmacovigilanceReport({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'READY',
    });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({
          state: 'UNDER_REVIEW',
          externalSubmissionState: 'NOT_SUBMITTED',
        }),
        data: expect.not.objectContaining({ externalSubmissionState: expect.anything() }),
      })
    );
    expect(result).toMatchObject({ externalSubmissionState: 'NOT_SUBMITTED' });
  });

  it('records a failed submission without changing or deleting the report', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'NOT_SUBMITTED',
      externalReference: null,
      externalFailureReason: null,
    });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([
      {
        id: 'pv_1',
        state: 'READY',
        externalSubmissionState: 'FAILED',
      },
    ]);
    await pvCaller().recordPharmacovigilanceSubmission({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'FAILED',
      failureReason: 'DRAP endpoint unavailable',
    });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ externalSubmissionState: 'NOT_SUBMITTED' }),
        data: expect.not.objectContaining({ state: expect.anything() }),
      })
    );
    expect(mocks.reportUpdateManyAndReturn.mock.calls[0]?.[0].data.externalSubmissionState).toBe(
      'FAILED'
    );
  });

  it('rejects a second failure with a different reason and returns an exact retry without writing', async () => {
    const failed = {
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'FAILED',
      externalReference: null,
      externalFailureReason: 'DRAP endpoint unavailable',
    };
    mocks.reportFindFirst.mockResolvedValue(failed);
    mocks.reportUpdateManyAndReturn.mockClear();

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'FAILED',
        failureReason: 'Different failure reason',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'FAILED',
        failureReason: 'DRAP endpoint unavailable',
      })
    ).resolves.toEqual(failed);
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it('rejects a lifecycle transition when a concurrent writer changed the source state', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'NOT_SUBMITTED',
    });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([]);

    await expect(
      pvCaller().transitionPharmacovigilanceReport({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'CLOSED',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'pv_1',
          branchId: 'branch_1',
          organizationId: 'org_1',
          state: 'READY',
          externalSubmissionState: 'NOT_SUBMITTED',
        },
      })
    );
  });

  it('rejects a stale lifecycle regression when submission wins the cross-state race', async () => {
    const row = {
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'PENDING',
      externalReference: null as string | null,
      externalFailureReason: null as string | null,
    };
    let lifecycleUpdateStarted!: () => void;
    const lifecycleStarted = new Promise<void>((resolve) => {
      lifecycleUpdateStarted = resolve;
    });
    let finishLifecycle!: () => void;
    const submissionFinished = new Promise<void>((resolve) => {
      finishLifecycle = resolve;
    });

    mocks.reportFindFirst.mockImplementation(async () => ({ ...row }));
    mocks.reportUpdateManyAndReturn.mockImplementation(async ({ where, data }) => {
      if (data.state === 'UNDER_REVIEW') {
        lifecycleUpdateStarted();
        await submissionFinished;
      }
      if (
        where.state !== row.state ||
        where.externalSubmissionState !== row.externalSubmissionState
      )
        return [];
      Object.assign(row, data);
      if (data.externalSubmissionState === 'SUBMITTED') finishLifecycle();
      return [{ ...row }];
    });

    const lifecycle = pvCaller().transitionPharmacovigilanceReport({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'UNDER_REVIEW',
    });
    const lifecycleResult = expect(lifecycle).rejects.toMatchObject({ code: 'CONFLICT' });
    await lifecycleStarted;
    await pvCaller().recordPharmacovigilanceSubmission({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'SUBMITTED',
      externalReference: 'DRAP-1',
    });

    await lifecycleResult;
    expect(row).toMatchObject({ state: 'READY', externalSubmissionState: 'SUBMITTED' });
  });

  it('rejects a lifecycle regression after an external submission completes', async () => {
    const report = {
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'NOT_SUBMITTED',
      externalReference: null as string | null,
      externalFailureReason: null as string | null,
    };
    mocks.reportFindFirst.mockImplementation(async () => ({ ...report }));
    mocks.reportUpdateManyAndReturn.mockImplementation(async ({ data }) => {
      Object.assign(report, data);
      return [{ ...report }];
    });

    await pvCaller().recordPharmacovigilanceSubmission({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'SUBMITTED',
      externalReference: 'DRAP-1',
    });

    await expect(
      pvCaller().transitionPharmacovigilanceReport({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'UNDER_REVIEW',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledOnce();
    expect(report).toMatchObject({ state: 'READY', externalSubmissionState: 'SUBMITTED' });
  });

  it('does not allow external submission state to regress after submission', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'SUBMITTED',
      externalSubmissionState: 'SUBMITTED',
      externalReference: 'DRAP-1',
      externalFailureReason: null,
    });

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'PENDING',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it('does not overwrite a completed submission reference', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'SUBMITTED',
      externalSubmissionState: 'SUBMITTED',
      externalReference: 'DRAP-1',
      externalFailureReason: null,
    });

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'SUBMITTED',
        externalReference: 'DRAP-2',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it('returns an exact completed-submission retry without writing again', async () => {
    const submitted = {
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'SUBMITTED',
      externalReference: 'DRAP-1',
      externalFailureReason: null,
    };
    mocks.reportFindFirst.mockResolvedValue(submitted);

    const result = await pvCaller().recordPharmacovigilanceSubmission({
      id: 'pv_1',
      branchId: 'branch_1',
      state: 'SUBMITTED',
      externalReference: 'DRAP-1',
    });

    expect(result).toEqual(submitted);
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it('does not record a submission for a draft report', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'DRAFT',
      externalSubmissionState: 'NOT_SUBMITTED',
      externalReference: null,
      externalFailureReason: null,
    });

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'SUBMITTED',
        externalReference: 'DRAP-1',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });

  it('rejects a submission update when its source state changed concurrently', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'PENDING',
      externalReference: null,
      externalFailureReason: null,
    });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([]);

    await expect(
      pvCaller().recordPharmacovigilanceSubmission({
        id: 'pv_1',
        branchId: 'branch_1',
        state: 'SUBMITTED',
        externalReference: 'DRAP-1',
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          id: 'pv_1',
          branchId: 'branch_1',
          organizationId: 'org_1',
          state: 'READY',
          externalSubmissionState: 'PENDING',
        },
      })
    );
  });

  it('exports every report in range with internal and external states distinguished', async () => {
    mocks.reportFindMany.mockResolvedValue([
      { id: 'pv_1', state: 'READY', externalSubmissionState: 'NOT_SUBMITTED' },
      { id: 'pv_2', state: 'CLOSED', externalSubmissionState: 'FAILED' },
    ]);
    const result = await pvCaller().exportPharmacovigilanceDrap({
      branchId: 'branch_1',
      from: new Date('2026-09-01'),
      to: new Date('2026-09-30'),
    });
    expect(result.reports).toHaveLength(2);
    expect(result.reports[0]).toMatchObject({
      reportState: 'READY',
      externalSubmissionState: 'NOT_SUBMITTED',
    });
    expect(result.reports[1]).toMatchObject({
      reportState: 'CLOSED',
      externalSubmissionState: 'FAILED',
    });
  });

  it('denies an out-of-tenant branch before reading reports', async () => {
    const api = pvCaller();
    mocks.branchFindFirst.mockResolvedValueOnce(null);
    await expect(
      api.exportPharmacovigilanceDrap({
        branchId: 'branch_other',
        from: new Date('2026-09-01'),
        to: new Date('2026-09-30'),
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.reportFindMany).not.toHaveBeenCalled();
  });
});

describe('repeat purchasing authorization', () => {
  const input = { from: '2026-01-01', to: '2026-01-31', asOf: '2026-05-01T00:00:00Z' };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
  });
  it('requires financial permission before data reads', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(caller().repeatPurchasing(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.repeatRead).not.toHaveBeenCalled();
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });
  it('requires operational permission before data reads', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller().repeatPurchasing(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.repeatRead).not.toHaveBeenCalled();
  });
  it('denies non-admin role despite capabilities', async () => {
    reachOnly();
    await expect(caller('EMPLOYEE').repeatPurchasing(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.repeatRead).not.toHaveBeenCalled();
  });
  it('denies module access and foreign/omitted branch scope', async () => {
    await expect(
      caller().repeatPurchasing({ ...input, branchId: 'other-tenant-branch' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().repeatPurchasing(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.repeatRead).not.toHaveBeenCalled();
  });
  it('passes only active tenant branches and fixed cutoff to read-only helper', async () => {
    await caller().repeatPurchasing(input);
    expect(mocks.branchFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', active: true } })
    );
    expect(mocks.repeatRead).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      {
        ...input,
        branchIds: ['branch_1'],
      },
      undefined
    );
  });
  it('rejects future cutoff and irrelevant item filters', async () => {
    await expect(
      caller().repeatPurchasing({ ...input, asOf: '2999-01-01T00:00:00Z' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller().repeatPurchasing({ ...input, supplierId: 'supplier' } as typeof input)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.repeatRead).not.toHaveBeenCalled();
  });
});

describe('DEV-943 marketing report zone', () => {
  const input = { from: '2026-11-13', to: '2026-11-19' };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.marketingRead.mockClear();
  });
  it.each([
    ['Asia/Karachi', 'Asia/Karachi'],
    ['UTC', 'UTC'],
    [undefined, undefined],
  ])('reads the days in the session organisation zone %s', async (stored, zone) => {
    const ctx = context();
    (ctx as { organization: unknown }).organization = {
      id: 'org_1',
      ...(stored ? { timezone: stored } : {}),
    };
    await pharmacyReportsRouter.createCaller(ctx).marketing(input);
    expect(mocks.marketingRead).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      { ...input, branchIds: ['branch_1'] },
      zone
    );
  });
  it('takes no zone from input', async () => {
    await expect(
      caller().marketing({ ...input, timezone: 'Asia/Karachi' } as typeof input)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.marketingRead).not.toHaveBeenCalled();
  });
});

describe('staffing suggestions (DEV-14)', () => {
  const input = { branchId: 'branch_1', from: '2026-09-01', to: '2026-09-02' };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.saleFindMany.mockReset();
    mocks.saleFindMany.mockResolvedValue([
      { completedAt: new Date('2026-09-01T04:10:00Z') },
      { completedAt: new Date('2026-09-01T04:20:00Z') },
      { completedAt: new Date('2026-09-02T04:30:00Z') },
    ]);
  });
  it('computes hourly footfall (UTC when no workspace zone is set) and suggests staff', async () => {
    const report = await caller().staffingSuggestions({ ...input, receiptsPerStaffHour: 1 });
    expect(report.totalReceipts).toBe(3);
    expect(report.hours[4]).toMatchObject({
      receipts: 3,
      averagePerDay: 1.5,
      busiestDay: 2,
      suggestedStaff: 2,
    });
    expect(report.hours.filter((row) => row.suggestedStaff !== null)).toHaveLength(1);
    expect(report.config).toEqual({ receiptsPerStaffHour: 1, minimumStaff: 1 });
    expect(mocks.saleFindMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: 'org_1', branchId: 'branch_1' }),
      })
    );
  });
  it('requires operational permission, the module and an in-scope branch before reading', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller().staffingSuggestions(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    mocks.can.mockResolvedValue(true);
    await expect(
      caller().staffingSuggestions({ ...input, branchId: 'other-tenant-branch' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().staffingSuggestions(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.saleFindMany).not.toHaveBeenCalled();
  });
  it('rejects out-of-bounds assumptions and windows', async () => {
    await expect(
      caller().staffingSuggestions({ ...input, receiptsPerStaffHour: 0 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller().staffingSuggestions({ ...input, minimumStaff: 21 })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      caller().staffingSuggestions({ ...input, from: '2026-01-01', to: '2026-12-31' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.saleFindMany).not.toHaveBeenCalled();
  });
});

describe('PV safety capability, assignment and licence boundary', () => {
  const operations = [
    [
      'capture',
      (api: ReturnType<typeof caller>) =>
        api.createPharmacovigilanceReport({
          branchId: 'branch_1',
          kind: 'ADVERSE_DRUG_REACTION',
          occurredAt: new Date(),
          assertedDescription: 'Human report',
        }),
    ],
    [
      'transition',
      (api: ReturnType<typeof caller>) =>
        api.transitionPharmacovigilanceReport({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'UNDER_REVIEW',
        }),
    ],
    [
      'submission',
      (api: ReturnType<typeof caller>) =>
        api.recordPharmacovigilanceSubmission({
          id: 'pv_1',
          branchId: 'branch_1',
          state: 'PENDING',
        }),
    ],
    [
      'export',
      (api: ReturnType<typeof caller>) =>
        api.exportPharmacovigilanceDrap({
          branchId: 'branch_1',
          from: new Date('2026-09-01'),
          to: new Date('2026-09-30'),
        }),
    ],
  ] as const;
  beforeEach(() => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'pharmacy:safety');
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    mocks.branchFindFirst.mockResolvedValue({ id: 'branch_1' });
    // READY permits both UNDER_REVIEW and a PENDING submission under #480 rules.
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'READY',
      externalSubmissionState: 'NOT_SUBMITTED',
      externalReference: null,
      externalFailureReason: null,
      createdByUserId: 'other',
    });
    mocks.reportFindMany.mockResolvedValue([]);
    mocks.reportCreate.mockResolvedValue({ id: 'pv_1' });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([{ id: 'pv_1' }]);
  });
  function expectNoReports() {
    for (const read of [
      mocks.reportFindFirst,
      mocks.reportFindMany,
      mocks.reportCreate,
      mocks.reportUpdate,
      mocks.reportUpdateManyAndReturn,
    ])
      expect(read).not.toHaveBeenCalled();
  }
  it.each(operations)(
    'allows safety without operational reports permission: %s',
    async (_name, invoke) => {
      await invoke(caller('EMPLOYEE'));
      expect(mocks.can).toHaveBeenCalledWith(
        expect.anything(),
        'pharmacy:safety',
        undefined,
        expect.anything()
      );
      expect(mocks.assignmentFindMany).toHaveBeenCalledWith({
        where: { organizationId: 'org_1', userId: 'user_admin', active: true },
        select: { branchId: true },
      });
    }
  );
  it.each(operations)('denies reports-only before DB access: %s', async (_name, invoke) => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    await expect(invoke(caller('EMPLOYEE'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expectNoReports();
  });
  it.each(operations)('denies another assigned tenant branch: %s', async (_name, invoke) => {
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_2' }]);
    await expect(invoke(caller('EMPLOYEE'))).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindFirst).not.toHaveBeenCalled();
    expectNoReports();
  });
  it.each(operations)(
    'denies absent reports licence before DB access: %s',
    async (_name, invoke) => {
      vi.mocked(hasModule).mockReturnValue(false);
      await expect(invoke(caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.assignmentFindMany).not.toHaveBeenCalled();
      expect(mocks.branchFindFirst).not.toHaveBeenCalled();
      expectNoReports();
    }
  );
  it.each(operations)(
    'denies inactive, foreign or nonexistent assigned branch: %s',
    async (_name, invoke) => {
      mocks.branchFindFirst.mockResolvedValue(null);
      await expect(invoke(caller())).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expectNoReports();
    }
  );
});

describe('PV maker/checker approval', () => {
  const input = { id: 'pv_1', branchId: 'branch_1', state: 'READY' as const };
  const credential = {
    id: 'cred_1',
    credentialHash: 'stored-hash',
    failedAttempts: 0,
    lockedUntil: null,
  };
  let audit: TRPCContext['audit'];
  beforeEach(() => {
    audit = { detail: {} };
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'branch_1' }]);
    mocks.branchFindFirst.mockResolvedValue({ id: 'branch_1' });
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'UNDER_REVIEW',
      externalSubmissionState: 'NOT_SUBMITTED',
      createdByUserId: 'user_admin',
    });
    mocks.reportUpdateManyAndReturn.mockResolvedValue([{ id: 'pv_1', state: 'READY' }]);
    mocks.userFindFirst.mockResolvedValue({ role: 'ADMIN', organizationRole: { key: 'owner' } });
    mocks.userCount.mockResolvedValue(0);
    mocks.credentialFindFirst.mockResolvedValue(credential);
    mocks.verifyPin.mockResolvedValue(true);
    mocks.auditCreate.mockResolvedValue({ id: 'audit_1' });
  });
  it('requires fresh PIN for solo owner approval, without changing the report', async () => {
    await expect(
      caller('ADMIN', audit).transitionPharmacovigilanceReport(input)
    ).resolves.toMatchObject({ blocked: expect.any(String) });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
    expect(mocks.verifyPin).not.toHaveBeenCalled();
    expect(audit.detail).toMatchObject({
      skipInput: true,
      metadata: { policy: 'PV:SOLO_OWNER_PIN', reauthenticated: false },
    });
  });
  it('permits solo owner with a verified PIN and audits server reauthentication evidence', async () => {
    await caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' });
    expect(mocks.verifyPin).toHaveBeenCalledWith('PIN', '1234', 'stored-hash');
    expect(mocks.credentialFindFirst).toHaveBeenCalledWith({
      where: {
        organizationId: 'org_1',
        type: 'PIN',
        revokedAt: null,
        deviceId: null,
        staffProfile: { organizationId: 'org_1', userId: 'user_admin', status: 'ACTIVE' },
      },
    });
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalledWith({
      where: {
        id: 'pv_1',
        branchId: 'branch_1',
        organizationId: 'org_1',
        state: 'UNDER_REVIEW',
        externalSubmissionState: 'NOT_SUBMITTED',
      },
      data: { state: 'READY', reviewedByUserId: 'user_admin' },
    });
    // The organization lock is taken only on the solo-owner readiness path.
    expect(mocks.queryRaw).toHaveBeenCalledTimes(2);
    expect(mocks.credentialUpdate).toHaveBeenCalledWith({
      where: { id: 'cred_1' },
      data: { failedAttempts: 0, lockedUntil: null },
    });
    expect(audit.detail).toMatchObject({
      skipInput: true,
      metadata: {
        policy: 'PV:SOLO_OWNER_PIN',
        actorId: 'user_admin',
        reportId: 'pv_1',
        reauthenticated: true,
        reauthenticatedAt: expect.any(String),
      },
    });
    expect(JSON.stringify(audit)).not.toContain('1234');
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        organizationId: 'org_1',
        actorId: 'user_admin',
        action: 'pv_solo_owner_approval',
        targetId: 'pv_1',
        input: '[skipped]',
        metadata: expect.objectContaining({ policy: 'PV:SOLO_OWNER_PIN', branchId: 'branch_1' }),
      }),
    });
  });
  it.each([1, 2])(
    'requires a second approver with %s other active staff even with owner PIN',
    async (count) => {
      mocks.userCount.mockResolvedValue(count);
      await expect(
        caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.userCount).toHaveBeenCalledWith({
        where: {
          organizationId: 'org_1',
          id: { not: 'user_admin' },
          status: { in: ['ACTIVE', 'ON_LEAVE'] },
        },
      });
      expect(mocks.verifyPin).not.toHaveBeenCalled();
      expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
    }
  );
  it('allows a different safety-capable reviewer without owner PIN', async () => {
    mocks.reportFindFirst.mockResolvedValue({
      id: 'pv_1',
      state: 'UNDER_REVIEW',
      externalSubmissionState: 'NOT_SUBMITTED',
      createdByUserId: 'maker',
    });
    await caller('EMPLOYEE', audit).transitionPharmacovigilanceReport(input);
    expect(mocks.reportUpdateManyAndReturn).toHaveBeenCalled();
    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.userCount).not.toHaveBeenCalled();
    expect(mocks.verifyPin).not.toHaveBeenCalled();
  });
  it('rejects solo non-owner self approval despite safety capability', async () => {
    mocks.userFindFirst.mockResolvedValue({
      role: 'EMPLOYEE',
      organizationRole: { key: 'pharmacist' },
    });
    await expect(
      caller('EMPLOYEE', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });
  it('refuses approval if durable solo audit evidence cannot be written', async () => {
    mocks.auditCreate.mockRejectedValueOnce(new Error('audit unavailable'));
    await expect(
      caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' })
    ).rejects.toThrow('audit unavailable');
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
  });
  it('commits a failed PIN strike without approving', async () => {
    mocks.verifyPin.mockResolvedValue(false);
    await expect(
      caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '0000' })
    ).resolves.toHaveProperty('blocked');
    expect(mocks.credentialUpdate).toHaveBeenCalledWith({
      where: { id: 'cred_1' },
      data: { failedAttempts: 1, lockedUntil: null },
    });
    expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
    expect(audit.detail).toMatchObject({ skipInput: true, metadata: { reauthenticated: false } });
  });
  it.each([null, { ...credential, lockedUntil: new Date('2099-01-01') }])(
    'denies missing/revoked/device-bound or locked PIN: %j',
    async (record) => {
      mocks.credentialFindFirst.mockResolvedValue(record);
      await expect(
        caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' })
      ).resolves.toHaveProperty('blocked');
      expect(mocks.verifyPin).not.toHaveBeenCalled();
      expect(mocks.reportUpdateManyAndReturn).not.toHaveBeenCalled();
    }
  );
  it('rolls back solo approval evidence when a concurrent lifecycle change wins', async () => {
    mocks.reportUpdateManyAndReturn.mockResolvedValue([]);
    await expect(
      caller('ADMIN', audit).transitionPharmacovigilanceReport({ ...input, pin: '1234' })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });
});

describe('category growth report input boundaries', () => {
  const input = { from: '2026-02-01', to: '2026-02-01', configuration: [] };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.queryRaw.mockResolvedValue([]);
  });

  it.each([
    { from: '2026-02-30', to: '2026-03-04' },
    { to: '2026-02-30' },
    { to: '2026-13-01' },
    { from: '2026-02-02' },
    { to: '2026-05-02' }, // 91 inclusive days.
    { from: '2000-01-01', to: '2026-10-08' },
  ])('rejects invalid public dates with BAD_REQUEST before SQL: %j', async (overrides) => {
    await expect(caller().categoryGrowth({ ...input, ...overrides })).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it('rejects more than 100 authorized branches before SQL', async () => {
    const many = Array.from({ length: 101 }, (_, i) => ({ id: `b${i}`, name: `Branch ${i}` }));
    mocks.branchFindMany.mockResolvedValue(many);
    mocks.branchReach.mockResolvedValue({
      organisationWide: true,
      reason: 'owner',
      branchIds: many.map((branch) => branch.id),
    });
    await expect(caller().categoryGrowth(input)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it.each(['2026-02-01', '2026-05-01'])(
    'accepts an inclusive range ending %s and converts the cutoff once',
    async (to) => {
      await caller().categoryGrowth({ ...input, to });
      const query = mocks.queryRaw.mock.calls[0][0];
      expect(query.values.slice(-2)).toEqual([
        new Date('2026-02-01T00:00:00.000Z'),
        new Date(new Date(`${to}T00:00:00.000Z`).getTime() + 86_400_000),
      ]);
    }
  );
});

describe('DEV-944 category growth reads the session organisation days', () => {
  const input = { from: '2026-10-01', to: '2026-10-07', configuration: [] };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.queryRaw.mockReset();
    mocks.queryRaw.mockResolvedValue([]);
  });
  it.each([
    ['Asia/Karachi', '2026-09-30T19:00:00.000Z', '2026-10-07T19:00:00.000Z'],
    ['UTC', '2026-10-01T00:00:00.000Z', '2026-10-08T00:00:00.000Z'],
    [undefined, '2026-10-01T00:00:00.000Z', '2026-10-08T00:00:00.000Z'],
  ])('bounds the inclusive range on the %s clock', async (stored, from, to) => {
    const ctx = context();
    (ctx as { organization: unknown }).organization = {
      id: 'org_1',
      ...(stored ? { timezone: stored } : {}),
    };
    await pharmacyReportsRouter.createCaller(ctx).categoryGrowth(input);
    expect(mocks.queryRaw.mock.calls[0][0].values.slice(-2)).toEqual([
      new Date(from),
      new Date(to),
    ]);
  });
  it('takes no zone from input', async () => {
    await expect(
      caller().categoryGrowth({ ...input, timeZone: 'Asia/Karachi' } as typeof input)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });
});

describe('DEV-74 branch seasonal calendar', () => {
  const window = {
    branchId: 'branch_1',
    kind: 'DENGUE' as const,
    label: 'Dengue season',
    startDate: '2026-09-01',
    endDateExclusive: '2026-11-01',
  };

  beforeEach(() => {
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.windowCount.mockResolvedValue(0);
    mocks.windowCreate.mockResolvedValue({
      id: 'win_1',
      branchId: 'branch_1',
      kind: 'DENGUE',
      label: 'Dengue season',
      startDate: new Date('2026-09-01T00:00:00Z'),
      endDate: new Date('2026-11-01T00:00:00Z'),
    });
  });

  it('lets the owner add a window for an authorized branch, recording the actor', async () => {
    mocks.can.mockResolvedValue(true);
    await expect(caller().saveSeasonalWindow(window)).resolves.toEqual({
      id: 'win_1',
      branchId: 'branch_1',
      kind: 'DENGUE',
      label: 'Dengue season',
      startDate: '2026-09-01',
      endDateExclusive: '2026-11-01',
    });
    expect(mocks.windowCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          organizationId: 'org_1',
          branchId: 'branch_1',
          createdByUserId: 'user_admin',
          updatedByUserId: 'user_admin',
          startDate: new Date('2026-09-01T00:00:00Z'),
          endDate: new Date('2026-11-01T00:00:00Z'),
        }),
      })
    );
  });

  it('denies calendar edits without reports:financial before any tenant write', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(caller().saveSeasonalWindow(window)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(
      caller().deleteSeasonalWindow({ branchId: 'branch_1', id: 'win_1' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.windowCreate).not.toHaveBeenCalled();
    expect(mocks.windowDeleteMany).not.toHaveBeenCalled();
  });

  it('denies calendar edits to a non-owner even with every capability', async () => {
    mocks.can.mockResolvedValue(true);
    await expect(caller('MEMBER').saveSeasonalWindow(window)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.windowCreate).not.toHaveBeenCalled();
  });

  it('refuses a branch outside report scope and an inverted window on the server', async () => {
    mocks.can.mockResolvedValue(true);
    await expect(
      caller().saveSeasonalWindow({ ...window, branchId: 'branch_other' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(
      caller().saveSeasonalWindow({ ...window, endDateExclusive: '2026-08-01' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.windowCreate).not.toHaveBeenCalled();
  });

  it('scopes deletes and reads to the server-resolved tenant and branch', async () => {
    mocks.can.mockResolvedValue(true);
    mocks.windowDeleteMany.mockResolvedValue({ count: 1 });
    mocks.windowFindMany.mockResolvedValue([]);
    await expect(
      caller().deleteSeasonalWindow({ branchId: 'branch_1', id: 'win_1' })
    ).resolves.toEqual({ deleted: true });
    expect(mocks.windowDeleteMany).toHaveBeenCalledWith({
      where: { id: 'win_1', organizationId: 'org_1', branchId: 'branch_1' },
    });
    await expect(caller('MEMBER').seasonalCalendar({ branchId: 'branch_1' })).resolves.toEqual({
      windows: [],
      canEdit: false,
    });
    expect(mocks.windowFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', branchId: 'branch_1' } })
    );
  });
});

describe('owner dashboard effective access', () => {
  beforeEach(() => {
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    mocks.userFindFirst.mockResolvedValue({
      role: 'ADMIN',
      status: 'ACTIVE',
      organizationRole: null,
      permissionOverrides: [],
    });
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'assigned' }]);
    mocks.branchFindMany.mockResolvedValue(
      ['assigned', 'other'].map((id) => ({ id, name: id, businessDayEndsAtHistory: [] }))
    );
  });
  it.each([
    [true, true, 3],
    [true, false, 0],
    [false, true, 0],
  ] as const)(
    'requires both report finance %s and finance read %s for an employee’s supplier balances',
    async (financial, read, count) => {
      mocks.can.mockImplementation(
        async (_subject, action) =>
          action === 'reports:operational' ||
          (financial && action === 'reports:financial') ||
          (read && action === 'finance:read')
      );
      const rows = await caller('EMPLOYEE').ownerWatch({
        section: 'suppliers',
        branchId: 'assigned',
      });
      expect(rows).toHaveLength(count);
      if (count)
        expect(rows[0]).toMatchObject({ label: 'Owed to suppliers', currency: 'AED', value: 1200 });
    }
  );
  it('uses the organization currency on both customer balance figures', async () => {
    mocks.can.mockImplementation(async (_subject, action) =>
      ['reports:operational', 'reports:financial'].includes(action)
    );
    const ctx = context('EMPLOYEE');
    const api = pharmacyReportsRouter.createCaller({
      ...ctx,
      organization: { ...ctx.organization!, currency: 'AED' },
    });
    const rows = await api.ownerWatch({ section: 'customers', branchId: 'assigned' });
    expect(rows.filter((r) => r.group === 'owed').map((r) => [r.value, r.currency])).toEqual([
      [1500, 'AED'],
      [200, 'AED'],
    ]);
  });
  it('limits a Finance employee with delegated dashboard administration to admitted branches', async () => {
    reachOnly('assigned');
    mocks.can.mockImplementation(async (_subject, action) =>
      ['reports:operational', 'reports:financial', 'admin:access'].includes(action)
    );
    const api = caller('EMPLOYEE');
    expect((await api.branches({ dashboard: true })).branches.map((branch) => branch.id)).toEqual([
      'assigned',
    ]);
    await expect(api.ownerTrading({ section: 'profits', branchId: 'other' })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    await expect(
      api.commandCentre({
        dashboard: true,
        branchId: 'other',
        from: '2026-12-01',
        to: '2026-12-01',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it.each(['owner', 'holder', 'administrator', 'employee'] as const)(
    'requests whole-business stock only for an unfiltered owner or all-branches holder (%s)',
    async (role) => {
      if (role === 'owner') {
        mocks.userFindFirst.mockResolvedValue({
          role: 'ADMIN',
          status: 'ACTIVE',
          organizationRole: { key: 'owner', isSystem: true, permissions: [] },
          permissionOverrides: [],
        });
      }
      // OW4: only organisation-wide reach (the owner, or the all-branches grant) is the whole
      // business. A mere administrator (admin:access) and an employee reach only what they are
      // assigned to.
      if (role === 'owner')
        mocks.branchReach.mockResolvedValue({
          organisationWide: true,
          reason: 'owner',
          branchIds: EVERY_BRANCH,
        });
      else if (role === 'holder')
        mocks.branchReach.mockResolvedValue({
          organisationWide: true,
          reason: 'all-branches-holder',
          branchIds: EVERY_BRANCH,
        });
      else reachOnly('assigned');
      mocks.can.mockImplementation(
        async (_subject, action) =>
          ['reports:operational', 'reports:financial'].includes(action) ||
          (role !== 'employee' && action === 'admin:access')
      );
      const ctx = context(role === 'employee' ? 'EMPLOYEE' : 'ADMIN');
      const api = pharmacyReportsRouter.createCaller({
        ...ctx,
        organization: { ...ctx.organization!, timezone: 'Asia/Karachi' },
      });
      const read = vi.spyOn(ownerTrading, 'readOwnerTrading').mockResolvedValue([]);
      try {
        await api.ownerTrading({ section: 'stock' });
        await api.ownerTrading({ section: 'stock', branchId: 'assigned' });
        const [all, selected] = read.mock.calls;
        const wholeBusiness = role === 'owner' || role === 'holder';
        expect(all[2].map((b) => b.id)).toEqual(
          wholeBusiness ? ['assigned', 'other'] : ['assigned']
        );
        expect(all[5]).toEqual(
          wholeBusiness ? { timeZone: 'Asia/Karachi', at: expect.any(Date) } : undefined
        );
        expect(selected[2].map((b) => b.id)).toEqual(['assigned']);
        expect(selected[5]).toBeUndefined();
      } finally {
        read.mockRestore();
      }
    }
  );
  it('admits an all-branches holder to all active tenant branches without conferring ownership or finance', async () => {
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'admin:access'
    );
    mocks.branchReach.mockResolvedValue({
      organisationWide: true,
      reason: 'all-branches-holder',
      branchIds: EVERY_BRANCH,
    });
    const api = caller('EMPLOYEE');
    expect(await api.branches({ dashboard: true })).toMatchObject({
      organizationId: 'org_1',
      owner: false,
      branches: [{ id: 'assigned' }, { id: 'other' }],
    });
    await expect(api.ownerTrading({ section: 'profits', branchId: 'other' })).resolves.toEqual([]);
    expect(mocks.branchFindMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { organizationId: 'org_1', active: true } })
    );
  });
  it('OW4b: the dashboard administrator flag is admin:access, not reach', async () => {
    mocks.branchReach.mockResolvedValue({
      organisationWide: true,
      reason: 'all-branches-holder',
      branchIds: EVERY_BRANCH,
    });
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    expect(await caller('EMPLOYEE').branches({ dashboard: true })).toMatchObject({
      administrator: false,
      branches: [{ id: 'assigned' }, { id: 'other' }],
    });
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'admin:access'
    );
    expect(await caller('EMPLOYEE').branches({ dashboard: true })).toMatchObject({
      administrator: true,
    });
  });
  it('shows a mere admin:access holder only the branches they reach, never the whole business', async () => {
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'admin:access'
    );
    reachOnly('assigned');
    const api = caller('EMPLOYEE');
    expect((await api.branches({ dashboard: true })).branches.map((b) => b.id)).toEqual([
      'assigned',
    ]);
    await expect(api.ownerTrading({ section: 'summary', branchId: 'other' })).rejects.toMatchObject(
      { code: 'FORBIDDEN' }
    );
    reachOnly();
    expect((await api.branches({ dashboard: true })).branches).toEqual([]);
  });
  it('restricts a titled administrator to assignments and returns operational sections without monetary values', async () => {
    reachOnly('assigned');
    const dashboard = caller();
    const scope = await dashboard.branches({ dashboard: true });
    expect(scope.branches.map((b) => b.id)).toEqual(['assigned']);
    await expect(
      dashboard.ownerTrading({ section: 'profits', branchId: 'assigned' })
    ).resolves.toEqual([]);
    await expect(
      dashboard.ownerWatch({ section: 'customers', branchId: 'assigned' })
    ).resolves.toEqual([]);
    await expect(
      dashboard.ownerTrading({ section: 'summary', branchId: 'other' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });
  it('admits the live system owner to every branch and a finance employee only to their assignment', async () => {
    mocks.userFindFirst.mockResolvedValueOnce({
      role: 'ADMIN',
      status: 'ACTIVE',
      organizationRole: { key: 'owner', isSystem: true, permissions: [] },
      permissionOverrides: [],
    });
    expect((await caller().branches({ dashboard: true })).branches.map((b) => b.id)).toEqual([
      'assigned',
      'other',
    ]);
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'reports:financial'
    );
    mocks.queryRaw.mockResolvedValue([{ label: 'Medicine', value: 250 }]);
    reachOnly('assigned');
    const employee = caller('EMPLOYEE');
    expect((await employee.branches({ dashboard: true })).branches.map((b) => b.id)).toEqual([
      'assigned',
    ]);
    expect(await employee.ownerTrading({ section: 'profits', branchId: 'assigned' })).toEqual([
      { label: 'Medicine', value: 250 },
    ]);
  });
});

describe('dashboard sales authorization', () => {
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'assigned', name: 'Main' }]);
    mocks.userFindUnique.mockResolvedValue({ id: 'user_admin' });
  });
  it('denies financial access before any dashboard or imported trade reader', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action !== 'reports:financial');
    const read = vi.spyOn(dashboardTrade, 'readDashboardTrade');
    await expect(caller().dashboardTrade({ view: 'all-time' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(read).not.toHaveBeenCalled();
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    read.mockRestore();
  });
  it('denies an outside branch before the financial reader', async () => {
    const read = vi.spyOn(dashboardTrade, 'readDashboardTrade');
    await expect(caller().dashboardTrade({ branchId: 'outside' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
  it('does not read data when the module is unavailable', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    const read = vi.spyOn(dashboardTrade, 'readDashboardTrade');
    await expect(caller().dashboardTrade({})).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(read).not.toHaveBeenCalled();
    read.mockRestore();
  });
  it('limits non-administrators to assigned dashboard branches', async () => {
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'reports:operational' || action === 'reports:financial'
    );
    mocks.userFindFirst.mockResolvedValue({
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      organizationRole: null,
      permissionOverrides: [],
    });
    mocks.assignmentFindMany.mockResolvedValue([{ branchId: 'assigned' }]);
    reachOnly('assigned');
    mocks.branchFindMany.mockResolvedValue([
      { id: 'assigned', name: 'Main' },
      { id: 'other', name: 'Other' },
    ]);
    const read = vi.spyOn(dashboardTrade, 'readDashboardTrade').mockResolvedValue({} as never);
    await caller('EMPLOYEE').dashboardTrade({});
    expect(read.mock.calls[0][2].map((branch) => branch.id)).toEqual(['assigned']);
    await expect(caller('EMPLOYEE').dashboardTrade({ branchId: 'other' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    read.mockRestore();
  });
  it('passes only admitted tenant branches to the financial reader', async () => {
    const read = vi.spyOn(dashboardTrade, 'readDashboardTrade').mockResolvedValue({} as never);
    await caller().dashboardTrade({ view: 'live', from: '2026-11-01', to: '2026-11-30' });
    expect(read).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      [expect.objectContaining({ id: 'assigned' })],
      expect.objectContaining({ view: 'live' })
    );
    read.mockRestore();
  });
});

describe('OW4 owner-level report gates reach only the branches the person reaches', () => {
  const period = { from: '2026-11-13', to: '2026-11-19' };
  beforeEach(() => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'branch_2', name: 'Other' },
    ]);
    mocks.marketingRead.mockClear();
  });

  it('an unfiltered owner-level report covers only the reached branches for a mere administrator', async () => {
    reachOnly('branch_1');
    await caller().marketing(period);
    expect(mocks.marketingRead).toHaveBeenCalledWith(
      expect.anything(),
      'org_1',
      { ...period, branchIds: ['branch_1'] },
      undefined
    );
  });

  it('the owner and an all-branches holder read every branch', async () => {
    for (const reason of ['owner', 'all-branches-holder'] as const) {
      mocks.marketingRead.mockClear();
      mocks.branchReach.mockResolvedValue({
        organisationWide: true,
        reason,
        branchIds: ['branch_1', 'branch_2'],
      });
      await caller().marketing(period);
      expect(mocks.marketingRead).toHaveBeenCalledWith(
        expect.anything(),
        'org_1',
        { ...period, branchIds: ['branch_1', 'branch_2'] },
        undefined
      );
    }
  });

  it('an owner-level report for a branch the administrator is not assigned to is refused before any read', async () => {
    reachOnly('branch_1');
    await expect(caller().marketing({ ...period, branchId: 'branch_2' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
      message: 'Branch is outside your report scope.',
    });
    expect(mocks.marketingRead).not.toHaveBeenCalled();
  });

  it('an administrator with no assignment gets no owner-level report at all', async () => {
    reachOnly();
    await expect(caller().marketing(period)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.marketingRead).not.toHaveBeenCalled();
  });

  it('winBackPreview, the anomaly decisions and the seasonal edits need the branch to be reached', async () => {
    reachOnly('branch_1');
    const api = caller();
    const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your report scope.' };
    await expect(api.winBackPreview({ branchId: 'branch_2', page: 1 })).rejects.toMatchObject(
      refusal
    );
    await expect(
      api.acknowledgeAnomaly({ branchId: 'branch_2', signalId: 's1', reason: 'seen it' })
    ).rejects.toMatchObject(refusal);
    await expect(
      api.deleteSeasonalWindow({ branchId: 'branch_2', id: 'w1' })
    ).rejects.toMatchObject(refusal);
  });

  it('the digest settings list only reached branches and refuse an unreached one', async () => {
    reachOnly('branch_1');
    const api = caller();
    const overview = await api.digestOverview();
    expect(overview.branches.map((branch) => branch.id)).toEqual(['branch_1']);
    await expect(
      api.updateDigestSetting({ branchId: 'branch_2', enabled: true, time: '08:00' })
    ).rejects.toMatchObject({ code: 'FORBIDDEN', message: 'Branch is outside your report scope.' });
    expect(mocks.settingUpsert).not.toHaveBeenCalled();
  });

  it('the branch comparison covers only reached branches', async () => {
    reachOnly('branch_1');
    mocks.comparisonRead.mockResolvedValue({ rows: [] });
    await caller().branchComparison({ from: '2026-10-01', to: '2026-10-07' });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(
      mocks.comparisonTx,
      expect.objectContaining({ branches: [expect.objectContaining({ id: 'branch_1' })] })
    );
  });
});

describe('visual chart read boundary', () => {
  const input = { chart: 'salesDay' as const, preset: 'today' as const };

  function karachiReportCaller() {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([
      { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: 5 },
    ]);
    mocks.queryRaw.mockResolvedValue([]);
    const ctx = context();
    ctx.organization = { ...ctx.organization!, timezone: 'Asia/Karachi' };
    return pharmacyReportsRouter.createCaller(ctx);
  }

  it('keeps expanded rankings on the displayed business day across the Karachi branch cutoff', async () => {
    const api = karachiReportCaller();
    const request = { ...input, chart: 'returnMedicine' as const, branchId: 'branch_1' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-24T23:59:59.999Z');
      const chart = await api.visualChart(request);
      expect(chart.period).toEqual({ from: '2026-11-24', to: '2026-11-24' });

      vi.setSystemTime('2026-11-25T00:00:00.000Z');
      const full = { ...request, allRankedFigures: true as const, previous: false };
      await expect(api.visualChart(full)).resolves.toMatchObject({
        period: { from: '2026-11-25', to: '2026-11-25' },
      });
      const pinned = { ...full, periodAnchor: chart.periodAnchor };
      await expect(api.visualChart(pinned)).resolves.toMatchObject({
        period: chart.period,
        periodAnchor: chart.periodAnchor,
      });
      expect(mocks.queryRaw.mock.calls[2][0].values.slice(0, 5)).toEqual([
        'branch_1',
        '2026-11-24',
        '2026-11-25',
        '2026-11-24T00:00:00.000Z',
        '2026-11-25T00:00:00.000Z',
      ]);

      for (const invalid of [
        { ...request, periodAnchor: chart.periodAnchor },
        { ...pinned, chart: input.chart },
        { ...pinned, preset: 'custom' as const, custom: chart.period },
        { ...pinned, periodAnchor: 'not-a-date' },
        { ...pinned, periodAnchor: '2026-11-25T00:00:00.001Z' },
      ])
        await expect(api.visualChart(invalid)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      reachOnly('branch_2');
      await expect(api.visualChart(pinned)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.queryRaw).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps the previous summary paired across the Karachi branch cutoff', async () => {
    const api = karachiReportCaller();
    const request = { ...input, branchId: 'branch_1' };
    const today = { from: '2026-11-24', to: '2026-11-24' };
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime('2026-11-24T23:59:59.999Z');
      const current = await api.visualChart(request);
      expect(current.period).toEqual(today);

      vi.setSystemTime('2026-11-25T00:00:00.000Z');
      const previous = { ...request, previous: true };
      await expect(api.visualChart(previous)).resolves.toMatchObject({ period: today });
      const paired = { ...previous, periodAnchor: current.periodAnchor };
      await expect(api.visualChart(paired)).resolves.toMatchObject({
        periodAnchor: current.periodAnchor,
        period: { from: '2026-11-23', to: '2026-11-23' },
      });

      for (const invalid of [
        { ...paired, previous: false },
        { ...paired, periodAnchor: 'not-a-date' },
        { ...paired, periodAnchor: '2026-11-25T00:00:00.001Z' },
      ])
        await expect(api.visualChart(invalid)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      reachOnly('branch_2');
      await expect(api.visualChart(paired)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.queryRaw).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps details on their displayed business day while rechecking access', async () => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'b1', name: 'Main' }]);
    mocks.queryRaw.mockResolvedValue([]);
    const request = { ...input, periodAnchor: '2025-11-24T12:00:00.000Z', bucket: '2025-11-24' };
    await expect(caller().visualChart(request)).resolves.toMatchObject({
      periodAnchor: request.periodAnchor,
      period: { from: '2025-11-24', to: '2025-11-24' },
    });
    await expect(caller().visualChart({ ...request, branchId: 'foreign' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    for (const invalid of [
      { ...request, bucket: undefined },
      { ...request, periodAnchor: 'not-a-date' },
      { ...request, periodAnchor: '9999-12-31T00:00:00.000Z' },
    ])
      await expect(caller().visualChart(invalid)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.queryRaw).toHaveBeenCalledOnce();
  });

  describe('Purchasing comparison (#2399)', () => {
    const request = { chart: 'purchaseDay', preset: 'today' } as const;
    const anchor = '2026-11-24T23:59:59.999Z';
    const period = { from: '2026-11-24', to: '2026-11-24' };
    const main = { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: 5 };
    const other = { id: 'branch_2', name: 'Other' };

    function grouped(key: string, amount: number, base = 0, currencies: string[] | null = ['PKR']) {
      return {
        key,
        label: key,
        amount: BigInt(amount),
        base: BigInt(base),
        currencies,
        included: BigInt(1),
        excluded: BigInt(0),
      };
    }

    function purchasingCaller() {
      const ctx = context('EMPLOYEE');
      ctx.organization = { ...ctx.organization!, timezone: 'Asia/Karachi', currency: 'PKR' };
      return pharmacyReportsRouter.createCaller(ctx);
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(anchor);
      mocks.can.mockResolvedValue(true);
      vi.mocked(hasModule).mockReturnValue(true);
      mocks.branchFindMany.mockResolvedValue([main, other]);
      reachOnly(main.id);
      mocks.queryRaw.mockResolvedValue([]);
    });

    afterEach(() => {
      vi.useRealTimers();
    });

    it('reuses all three complete charts in one authorized snapshot across the branch cutoff', async () => {
      const query = vi
        .fn()
        .mockImplementationOnce(async () => {
          vi.setSystemTime('2026-11-25T00:00:00.000Z');
          return [grouped(period.to, 550, 1000)];
        })
        .mockResolvedValueOnce([grouped('a', 600), grouped('b', -50)])
        .mockResolvedValueOnce([grouped('a', 75, 0, null)]);
      const api = purchasingCaller();
      const tx = { ...mocks.comparisonTx, $queryRaw: query };
      mocks.transaction.mockImplementationOnce((run) => run(tx));
      const result = await api.visualChart(request);
      expect(mocks.transaction).toHaveBeenCalledExactlyOnceWith(expect.any(Function), {
        isolationLevel: 'RepeatableRead',
      });
      expect(mocks.branchReach.mock.calls[0][0]).toBe(tx);
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(query).toHaveBeenCalledTimes(3);
      for (const [statement] of query.mock.calls) {
        expect(statement.values.slice(0, 5)).toEqual([
          main.id,
          period.from,
          '2026-11-25',
          '2026-11-24T00:00:00.000Z',
          '2026-11-25T00:00:00.000Z',
        ]);
        expect(statement.values).not.toContain(other.id);
      }
      expect(result.purchasingComparison).toEqual({
        branchId: main.id,
        period,
        periodAnchor: anchor,
        currency: 'PKR',
        netPurchasesMinor: 550,
        completedSalesMinor: 1000,
        expectedReturnCreditMinor: 75,
        purchasesComparedWithSales: 'below',
      });
      expect(result.purchasingCharts).toMatchObject({
        purchaseSupplier: {
          period,
          periodAnchor: anchor,
          rows: [{ amount: 600 }, { amount: -50 }],
        },
        supplierReturn: {
          period,
          periodAnchor: anchor,
          rows: [{ amount: 75 }],
          supplierCreditCurrency: 'PKR',
          postedCurrencies: [],
        },
      });
      expect(result).not.toHaveProperty('snapshot');
    });

    it('withholds a comparison when supplier and daily postings do not reconcile', async () => {
      mocks.queryRaw
        .mockResolvedValueOnce([grouped(period.to, 550, 1000)])
        .mockResolvedValueOnce([grouped('a', 551)])
        .mockResolvedValueOnce([]);
      const api = purchasingCaller();
      const result = await api.visualChart({
        ...request,
        branchId: main.id,
        preset: 'custom',
        custom: period,
      });
      expect(result.purchasingComparison).toMatchObject({
        netPurchasesMinor: null,
        completedSalesMinor: 1000,
        expectedReturnCreditMinor: 0,
        purchasesComparedWithSales: null,
      });
    });

    it('never bundles another branch, prior period, or drill into the comparison', async () => {
      reachEverything();
      const api = purchasingCaller();
      for (const selection of [
        {},
        { branchId: main.id, previous: true, periodAnchor: anchor },
        { branchId: main.id, bucket: period.to, periodAnchor: anchor },
      ]) {
        await expect(api.visualChart({ ...request, ...selection })).resolves.toMatchObject({
          purchasingCharts: null,
          purchasingComparison: null,
        });
      }
      expect(mocks.queryRaw).toHaveBeenCalledTimes(3);
    });

    it('rejects unauthorized, unlicensed and client-pinned summaries before reading rows', async () => {
      const api = purchasingCaller();
      await expect(api.visualChart({ ...request, branchId: other.id })).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      await expect(api.visualChart({ ...request, periodAnchor: anchor })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      for (const missing of ['pharmacy-finance', 'pharmacy-procurement']) {
        vi.mocked(hasModule).mockImplementation((_, key) => key !== missing);
        await expect(api.visualChart(request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      vi.mocked(hasModule).mockReturnValue(true);
      for (const denied of ['reports:financial', 'finance:read']) {
        mocks.can.mockImplementation(async (_, action) => action !== denied);
        await expect(api.visualChart(request)).rejects.toMatchObject({ code: 'FORBIDDEN' });
      }
      expect(mocks.queryRaw).not.toHaveBeenCalled();
    });
  });

  describe('visual report role templates (#2399)', () => {
    beforeEach(async () => {
      // Exercise the real policy with a single assigned branch and all source modules licensed.
      const abac = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
      mocks.can.mockImplementation(abac.can);
      vi.mocked(hasModule).mockReturnValue(true);
      reachOnly('branch_1');
      mocks.branchFindMany.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    });

    afterEach(() => {
      mocks.can.mockReset();
      mocks.userFindUnique.mockReset();
    });

    function employee(key: string) {
      const template = PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!;
      mocks.userFindUnique.mockResolvedValue({
        role: 'EMPLOYEE',
        status: 'ACTIVE',
        organization: { vertical: 'PHARMACY' },
        organizationRole: {
          key,
          isSystem: template.isSystem,
          permissions: template.capabilities.map((capability) => ({ capability, effect: 'ALLOW' })),
        },
        permissionOverrides: [],
      });
      return context('EMPLOYEE');
    }

    it.each(['cashier', 'pharmacist'])(
      'keeps %s out of visual reports before any chart read',
      async (key) => {
        const ctx = employee(key);
        await expect(pharmacyReportAccessDetail(ctx)).resolves.toEqual({
          granted: false,
          branches: [],
        });
        const api = pharmacyReportsRouter.createCaller(ctx);
        await expect(api.catalog()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(api.visualChart(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
        expect(mocks.branchFindMany).not.toHaveBeenCalled();
        expect(mocks.queryRaw).not.toHaveBeenCalled();
      }
    );

    it('admits finance to purchasing and counter reports but keeps stock ledger charts private', async () => {
      const ctx = employee('finance');
      ctx.organization = { ...ctx.organization!, timezone: 'Asia/Karachi', currency: 'PKR' };
      const api = pharmacyReportsRouter.createCaller(ctx);
      await expect(api.catalog()).resolves.toMatchObject({
        permissions: { operational: true, financial: true, owner: false },
        visualModules: {
          Purchasing: true,
          Stock: false,
          'Cash and shifts': true,
          'Customers and credit': true,
        },
      });
      await expect(api.visualChart({ ...input, chart: 'stockExpiry' })).rejects.toMatchObject({
        code: 'FORBIDDEN',
        message: 'This report requires additional access.',
      });
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      mocks.queryRaw.mockResolvedValueOnce([]);
      await expect(api.visualChart({ ...input, chart: 'purchaseSupplier' })).resolves.toMatchObject(
        { rows: [] }
      );
      expect(mocks.queryRaw).toHaveBeenCalledOnce();
      mocks.queryRaw.mockResolvedValue([]);
      await expect(api.visualChart({ ...input, chart: 'purchaseDay' })).resolves.toMatchObject({
        purchasingComparison: {
          branchId: 'branch_1',
          netPurchasesMinor: 0,
          completedSalesMinor: 0,
        },
      });
      expect(mocks.queryRaw).toHaveBeenCalledTimes(4);
    });
  });

  it('refuses money and drilldown records without reports:financial', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    for (const selection of [{}, { bucket: '2026-11-26' }]) {
      await expect(
        caller('EMPLOYEE').visualChart({ ...input, ...selection })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
  });
  it('refuses a branch outside the available active branches', async () => {
    mocks.can.mockResolvedValue(true);
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockResolvedValue([{ id: 'b1', name: 'Main' }]);
    await expect(caller().visualChart({ ...input, branchId: 'foreign' })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
  it.each(['creditCustomer', 'cashShift', 'purchaseSupplier', 'stockDay'] as const)(
    'requires source module access for %s and its details',
    async (chart) => {
      mocks.can.mockResolvedValue(true);
      vi.mocked(hasModule).mockImplementation((_, key) => key === 'pharmacy-reports');
      mocks.branchFindMany.mockResolvedValue([{ id: 'b1', name: 'Main' }]);
      for (const bucket of [undefined, 'other'])
        await expect(caller().visualChart({ ...input, chart, bucket })).rejects.toMatchObject({
          code: 'FORBIDDEN',
          message: 'This report requires additional access.',
        });
    }
  );
  it('rejects a mismatched workspace before reading report evidence', async () => {
    const ctx = context();
    ctx.organization = { ...ctx.organization!, id: 'other' };
    mocks.can.mockResolvedValue(true);
    await expect(pharmacyReportsRouter.createCaller(ctx).visualChart(input)).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
  });
});

describe('Reports CSV export (reports:financial, organization scoped, audited)', () => {
  const range = { from: '2026-10-01', to: '2026-10-07' };
  const branchesByOrganization: Record<string, { id: string; name: string }[]> = {
    org_1: [
      { id: 'branch_1', name: 'Main' },
      { id: 'branch_2', name: 'Second' },
    ],
    org_2: [{ id: 'branch_other', name: 'Other organization branch' }],
  };
  const comparison = {
    estimateMethod: 'Sum of non-null values recorded on explicit POS unmet-demand events.',
    estimateExclusions: [],
    rows: [
      {
        branchId: 'branch_1',
        branchName: 'Main',
        salesMinor: 100_000,
        marginMinor: 25_000,
        lostDemandEstimateMinor: 1_200,
        lostDemandRecordedEvents: 3,
        expiryAtRiskMinor: 900,
        khataAgingMinor: 400,
      },
      {
        branchId: 'branch_2',
        branchName: 'Second',
        salesMinor: 50_050,
        marginMinor: -1_000,
        lostDemandEstimateMinor: null,
        lostDemandRecordedEvents: 0,
        expiryAtRiskMinor: 100,
        khataAgingMinor: 0,
      },
    ],
  };

  function exportContext(organizationId = 'org_1', role = 'ADMIN') {
    const ctx = context(role) as unknown as {
      entitlements: { organizationId: string };
      organization: { id: string; currency?: string; timezone?: string };
      session: { user: { organizationId: string } };
    };
    ctx.entitlements.organizationId = organizationId;
    ctx.organization = { id: organizationId, currency: 'PKR', timezone: 'Asia/Karachi' };
    ctx.session.user.organizationId = organizationId;
    return ctx as unknown as TRPCContext;
  }

  beforeEach(() => {
    mocks.userFindUnique.mockResolvedValue({ organizationRole: null });
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.can.mockResolvedValue(true);
    mocks.branchFindMany.mockImplementation(
      async ({ where }: { where: { organizationId: string } }) =>
        branchesByOrganization[where.organizationId] ?? []
    );
    mocks.comparisonRead.mockResolvedValue(comparison);
    mocks.expiryRead.mockResolvedValue([]);
  });

  it('refuses downloads without the operational grant even for a financial reader', async () => {
    mocks.can.mockImplementation(async (_subject, action) => action !== 'reports:operational');
    await expect(
      pharmacyReportsRouter
        .createCaller(exportContext())
        .exportCsv({ report: 'period-summary', ...range })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.recordAudit).toHaveBeenCalledWith(
      expect.objectContaining({ path: 'exportCsv', outcome: 'FAILURE' })
    );
  });

  it('requires the pharmacy reports module before reading branch data', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(
      pharmacyReportsRouter.createCaller(exportContext()).exportCsv({ report: 'expiry', ...range })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
    expect(mocks.expiryRead).not.toHaveBeenCalled();
  });

  it.each(['period-summary', 'branch-comparison', 'expiry'] as const)(
    'denies the %s export without reports:financial before any report read',
    async (report) => {
      mocks.can.mockImplementation(async (_subject, action) => action !== 'reports:financial');
      const ctx = exportContext();
      await expect(
        pharmacyReportsRouter.createCaller(ctx).exportCsv({ report, ...range })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.can).toHaveBeenCalledWith(
        expect.anything(),
        'reports:financial',
        undefined,
        expect.objectContaining({ source: 'TRPC' })
      );
      expect(mocks.branchFindMany).not.toHaveBeenCalled();
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.comparisonRead).not.toHaveBeenCalled();
      expect(mocks.expiryRead).not.toHaveBeenCalled();
      // The denied attempt is still described for the audit entry.
      expect(mocks.annotateAudit).toHaveBeenCalledWith(
        ctx,
        expect.objectContaining({
          action: 'report_csv_export',
          metadata: expect.objectContaining({ report }),
        })
      );
    }
  );

  it.each(['period-summary', 'expiry'] as const)(
    'denies a %s export for a branch belonging to another organization',
    async (report) => {
      const ctx = exportContext('org_2');
      await expect(
        pharmacyReportsRouter
          .createCaller(ctx)
          .exportCsv({ report, branchId: 'branch_1', ...range })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.branchFindMany).toHaveBeenCalledWith(
        expect.objectContaining({ where: { organizationId: 'org_2', active: true } })
      );
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.expiryRead).not.toHaveBeenCalled();
    }
  );

  it.each(['period-summary', 'expiry'] as const)(
    'denies an administrator a %s for an unassigned branch in the same organization',
    async (report) => {
      reachOnly('branch_1');
      await expect(
        pharmacyReportsRouter
          .createCaller(exportContext())
          .exportCsv({ report, branchId: 'branch_2', ...range })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mocks.queryRaw).not.toHaveBeenCalled();
      expect(mocks.expiryRead).not.toHaveBeenCalled();
      expect(mocks.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'exportCsv', outcome: 'FAILURE' })
      );
    }
  );

  const dimensions = { supplierId: 's-x', ingredientId: 'ing-9', batchId: 'batch-3' };
  const history = [{ from: '2026-09-01', hour: 4 }];

  it('limits comparison to active assigned branches and retains their business clocks', async () => {
    reachOnly('branch_1');
    const branch = { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: history };
    mocks.branchFindMany.mockResolvedValue([branch, branchesByOrganization.org_1[1]]);
    mocks.comparisonRead.mockResolvedValue({ ...comparison, rows: comparison.rows.slice(0, 1) });
    await pharmacyReportsRouter
      .createCaller(exportContext())
      .exportCsv({ report: 'branch-comparison', ...range });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(mocks.comparisonTx, {
      branches: [branch],
      timeZone: 'Asia/Karachi',
      ...range,
    });
  });

  it.each([true, false])(
    'respects branch clocks, filters and organization-wide safety queue reach (%s)',
    async (wholeBusiness) => {
      if (!wholeBusiness) reachOnly('branch_1');
      mocks.branchFindMany.mockResolvedValue([
        { id: 'branch_1', name: 'Main', businessDayEndsAtHistory: history },
      ]);
      const ctx = exportContext();
      const query = vi.fn(async (statement: { sql: string; values: unknown[] }) =>
        statement.sql.includes('pharmacy_pharmacist_review_items') ? [{ value: 371 }] : []
      );
      Object.assign(mocks.comparisonTx, { $queryRaw: query });
      const file = await pharmacyReportsRouter
        .createCaller(ctx)
        .exportCsv({ report: 'period-summary', branchId: 'branch_1', ...dimensions, ...range });
      const values = query.mock.calls[0][0].values;
      expect(values).toEqual(
        expect.arrayContaining([
          'branch_1',
          ...Object.values(dimensions),
          new Date('2026-09-30T23:00:00Z'),
          new Date('2026-10-07T23:00:00Z'),
        ])
      );
      expect(file.content).toContain(
        'Organization-wide safety queue,' + (wholeBusiness ? '371' : '') + ',Current snapshot'
      );
      expect(file.content).toContain('Cash,,Selected branch');
      expect(file.content).toContain('Open stock signals,,Selected branch');
      expect(mocks.recordAudit).toHaveBeenCalledWith(
        expect.objectContaining({ path: 'exportCsv', outcome: 'SUCCESS' })
      );
    }
  );

  it('surfaces a period-summary reader failure as INTERNAL_SERVER_ERROR, not BAD_REQUEST', async () => {
    const ctx = exportContext();
    const count = { count: vi.fn().mockResolvedValue(0) };
    Object.assign(mocks.comparisonTx, {
      $queryRaw: vi.fn().mockRejectedValue(new Error('private database host')),
      pharmacyRecallNotice: count,
      pharmacySupplierClaim: count,
      pharmacyReceivingException: count,
      branchRegulatoryProfile: count,
    });
    await expect(
      pharmacyReportsRouter.createCaller(ctx).exportCsv({ report: 'period-summary', ...range })
    ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
  });

  it('keeps the period-summary branch limit a BAD_REQUEST before SQL', async () => {
    mocks.branchFindMany.mockResolvedValue(
      Array.from({ length: 101 }, (_, i) => ({ id: `b${i}`, name: `Branch ${i}` }))
    );
    await expect(
      pharmacyReportsRouter
        .createCaller(exportContext())
        .exportCsv({ report: 'period-summary', ...range })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'Too many pharmacy branches for one report.',
    });
    expect(mocks.queryRaw).not.toHaveBeenCalled();
  });

  it('reads the branch comparison only for the caller organization branches', async () => {
    const ctx = exportContext('org_2');
    await pharmacyReportsRouter
      .createCaller(ctx)
      .exportCsv({ report: 'branch-comparison', ...range });
    expect(mocks.comparisonRead).toHaveBeenCalledWith(mocks.comparisonTx, {
      branches: branchesByOrganization.org_2.map((branch) => ({
        ...branch,
        businessDayEndsAtHistory: [],
      })),
      timeZone: 'Asia/Karachi',
      ...range,
    });
  });

  it('denies owner-only exports to non-owners even with reports:financial', async () => {
    for (const report of ['branch-comparison', 'expiry'] as const) {
      await expect(
        pharmacyReportsRouter
          .createCaller(exportContext('org_1', 'EMPLOYEE'))
          .exportCsv({ report, ...range })
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    }
    expect(mocks.comparisonRead).not.toHaveBeenCalled();
    expect(mocks.expiryRead).not.toHaveBeenCalled();
  });

  it('rejects invalid or oversized periods before data access', async () => {
    for (const bad of [
      { from: '2026-02-30', to: '2026-03-01' },
      { from: '2026-10-07', to: '2026-10-01' },
      { from: '2026-01-01', to: '2026-04-01' },
    ]) {
      await expect(
        pharmacyReportsRouter
          .createCaller(exportContext())
          .exportCsv({ report: 'branch-comparison', ...bad })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    }
    expect(mocks.branchFindMany).not.toHaveBeenCalled();
  });

  it('exports the branch comparison with readable columns, currency, range and totals', async () => {
    const ctx = exportContext();
    const file = await pharmacyReportsRouter
      .createCaller(ctx)
      .exportCsv({ report: 'branch-comparison', ...range });

    expect(file.filename).toBe('pharmacy-branch-comparison-2026-10-01-to-2026-10-07.csv');
    expect(file.contentType).toBe('text/csv; charset=utf-8');
    const lines = file.content.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines).toContain(
      'Currency,PKR (current organization setting; historical transaction currency is not verified)'
    );
    expect(lines).toContain('Date range,2026-10-01 to 2026-10-07 (inclusive business dates)');
    expect(lines).toContain(
      'Branch,Sales (PKR),Margin (PKR),Lost demand estimate (PKR),Lost demand events,Expiry at risk (PKR),Khata overdue (PKR)'
    );
    expect(lines).toContain('Main,1000.00,250.00,12.00,3,9.00,4.00');
    expect(lines).toContain('Second,500.50,-10.00,,0,1.00,0.00');
    expect(lines).toContain('Total,1500.50,240.00,12.00,3,10.00,4.00');
    expect(mocks.annotateAudit).toHaveBeenLastCalledWith(ctx, {
      metadata: { branchIds: ['branch_1', 'branch_2'], rowCount: 2 },
    });
  });

  it('rejects a branch filter on the all-branch comparison', async () => {
    await expect(
      pharmacyReportsRouter
        .createCaller(exportContext())
        .exportCsv({ report: 'branch-comparison', branchId: 'branch_1', ...range })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.comparisonRead).not.toHaveBeenCalled();
  });

  it('exports expiry advice for the selected in-scope branch only', async () => {
    mocks.expiryRead.mockResolvedValue([
      {
        lotId: 'lot_1',
        branchId: 'branch_2',
        medicineName: '=HYPERLINK("http://x")',
        batchNumber: 'B-1',
        supplierName: 'Supplier, Ltd',
        stockLocationId: 'loc_1',
        classification: 'AT_RISK',
        coldChain: true,
        onHandUnits: 12,
        valueAtRiskMinor: 4_500,
        expiresAt: new Date('2026-12-01T00:00:00Z'),
      },
    ]);
    const file = await pharmacyReportsRouter
      .createCaller(exportContext())
      .exportCsv({ report: 'expiry', branchId: 'branch_2', ...dimensions, ...range });
    expect(mocks.expiryRead).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org_1',
      branchIds: ['branch_2'],
      timeZone: 'Asia/Karachi',
      ...dimensions,
    });
    const lines = file.content.replace(/^\uFEFF/, '').split('\r\n');
    expect(lines).toContain('Branch scope,Second');
    expect(lines).toEqual(
      expect.arrayContaining(['Supplier ID,s-x', 'Ingredient ID,ing-9', 'Batch ID,batch-3'])
    );
    expect(lines).toContain(
      `"'=HYPERLINK(""http://x"")",B-1,Second,"Supplier, Ltd",AT RISK,Yes,2026-12-01,12,45.00`
    );
    expect(lines).toContain('Total,,,,,,,12,45.00');
  });
});
