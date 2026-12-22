import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  read: vi.fn(),
  branches: vi.fn(),
  transaction: vi.fn(),
  tx: { $queryRaw: vi.fn() },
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
vi.mock('@/lib/pharmacy/reports', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/reports')>('@/lib/pharmacy/reports')),
  readPharmacyOwnerCommandCentre: mocks.read,
}));

import type { TRPCContext } from '../trpc';
import { pharmacyReportsRouter } from './pharmacy-reports';
import { withReach } from '../../../tests/helpers/branch-reach-fakes';

const input = { branchId: 'branch_1', from: '2026-09-01', to: '2026-09-10' };

function caller(role = 'ADMIN') {
  return pharmacyReportsRouter.createCaller({
    // OW4: a role ADMIN assigned to branch_1 only; the dashboard shows the branches they reach.
    db: withReach(
      {
        $transaction: mocks.transaction,
        user: {
          findUnique: vi.fn().mockResolvedValue({ organizationRole: null }),
          findFirst: vi.fn().mockResolvedValue(null),
        },
        pharmacyBranchAssignment: {
          findMany: vi.fn().mockResolvedValue([{ branchId: 'branch_1' }]),
        },
        pharmacyBranch: { findMany: mocks.branches },
      } as never,
      'admin',
      { branches: ['branch_1'], assigned: ['branch_1'] }
    ),
    entitlements: {
      organizationId: 'org_1',
      enabledModules: ['pharmacy-reports'],
      modules: [],
    },
    session: {
      expires: 'later',
      user: { id: 'owner_1', role, status: 'ACTIVE', organizationId: 'org_1' },
    },
    organization: { id: 'org_1', currency: 'PKR', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

describe('command-centre transaction-local Khata context', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.branches.mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
    mocks.transaction.mockImplementation(async (work) => work(mocks.tx));
    mocks.read.mockResolvedValue({ metrics: { khataAgingMinor: 4200, salesMinor: 10000 } });
  });

  it('runs the owner report reader through one transaction client', async () => {
    const result = await caller().commandCentre(input);
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(mocks.read).toHaveBeenCalledWith(mocks.tx, {
      ...input,
      branchIds: ['branch_1'],
      timeZone: 'Asia/Karachi',
    });
    expect(result.permissions).toEqual({ operational: true, financial: true });
    expect(result.metrics.khataAgingMinor).toBe(4200);
  });

  it('keeps operational report expiry values and strips them from the dashboard response', async () => {
    const expiry = {
      expiryValueMinor30: 100,
      expiryValueMinor60: 200,
      expiryValueMinor90: 300,
      expiryValueMinor180: 400,
    };
    mocks.read.mockResolvedValue({ metrics: expiry });
    mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
    expect((await caller().commandCentre(input)).metrics).toMatchObject(expiry);
    expect((await caller().commandCentre({ ...input, dashboard: true })).metrics).toMatchObject({
      expiryValueMinor30: null,
      expiryValueMinor60: null,
      expiryValueMinor90: null,
      expiryValueMinor180: null,
    });
  });
  it('withholds ledger balances from a non-administrator granted finance read', async () => {
    mocks.read.mockImplementation(async (_tx, _scope, _at, ledger) => ({
      metrics: {
        accountsPayableMinor: ledger ? 500 : null,
        accountsReceivableMinor: ledger ? 300 : null,
      },
    }));
    const result = await caller('EMPLOYEE').commandCentre({ ...input, dashboard: true });
    expect(result.metrics).toMatchObject({
      accountsPayableMinor: null,
      accountsReceivableMinor: null,
    });
    const admitted = await caller().commandCentre({ ...input, dashboard: true });
    expect(admitted.metrics).toMatchObject({
      accountsPayableMinor: 500,
      accountsReceivableMinor: 300,
    });
  });
  it('returns a plain message when the dashboard ledger read fails', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    const original = Object.assign(new TypeError('Synthetic private query detail'), {
      code: 'P2010',
    });
    mocks.read.mockRejectedValueOnce(original);
    try {
      await expect(caller().commandCentre({ ...input, dashboard: true })).rejects.toMatchObject({
        code: 'INTERNAL_SERVER_ERROR',
        message: 'Dashboard figures could not be loaded.',
      });
      expect(log).toHaveBeenCalledWith('[pharmacyReports.commandCentre] dashboard read failed', {
        error: 'TypeError',
        code: 'P2010',
      });
    } finally {
      log.mockRestore();
    }
  });
  it('preserves financial masking after the transaction read', async () => {
    mocks.can.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const result = await caller().commandCentre(input);
    expect(mocks.read).toHaveBeenCalledWith(mocks.tx, expect.any(Object));
    expect(result.permissions.financial).toBe(false);
    expect(result.metrics.khataAgingMinor).toBeNull();
  });
});
