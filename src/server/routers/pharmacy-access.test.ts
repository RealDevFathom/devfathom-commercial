import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(),
  counterAccess: vi.fn(),
  closeAccess: vi.fn(),
  managerReportBranches: vi.fn(),
  grantedReportBranches: vi.fn(),
}));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('./pharmacy-sales', () => ({
  canAccessPharmacyCounter: mocks.counterAccess,
  canClosePharmacyDay: mocks.closeAccess,
}));
// The reports decision: the ABAC grant, over the branches the holder reaches ('ALL' for the
// owner or an all-branches holder, otherwise assigned ones); otherwise a Manager's assigned
// branches (DEV-505, OW5).
vi.mock('./pharmacy-reports', () => ({
  pharmacyReportAccessDetail: async (ctx: { db: unknown; session: { user: unknown } }) => {
    const granted = Boolean(
      await mocks.can(ctx.session.user, 'reports:operational', undefined, {
        db: ctx.db,
        source: 'TRPC',
      })
    );
    return {
      granted,
      branches: granted ? await mocks.grantedReportBranches() : await mocks.managerReportBranches(),
    };
  },
}));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn(() => ({})) }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(async () => ({ enabledModules: [] })),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

import { moduleForProcedure } from '@/lib/module-catalog';
import type { TRPCContext } from '../trpc';
import { PHARMACY_NAVIGATION_CAPABILITIES, pharmacyAccessRouter } from './pharmacy-access';

const db = {};

function caller(
  user: { id: string; role: string; isSupportSession?: boolean } = {
    id: 'cashier',
    role: 'EMPLOYEE',
  }
) {
  return pharmacyAccessRouter.createCaller({
    db,
    entitlements: {
      organizationId: 'org_a',
      enabledModules: ['pharmacy-core'],
      activeSeats: 1,
      seatLimit: 10,
      modules: [],
      limits: {},
    },
    session: { expires: 'later', user: { ...user, status: 'ACTIVE' } },
    organization: null,
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

beforeEach(() => {
  mocks.can.mockReset().mockResolvedValue(false);
  mocks.counterAccess.mockReset().mockResolvedValue(false);
  mocks.closeAccess.mockReset().mockResolvedValue(false);
  mocks.managerReportBranches.mockReset().mockResolvedValue([]);
  mocks.grantedReportBranches.mockReset().mockResolvedValue('ALL');
});

describe('#979 pharmacy rail capability read', () => {
  it('is licensed by mandatory Pharmacy Core', () => {
    expect(moduleForProcedure('pharmacyAccess.navigation')).toBe('pharmacy-core');
  });

  it('gives a cashier none of the gated rail capabilities', async () => {
    const result = await caller().navigation();

    expect(result).toEqual({
      userId: 'cashier',
      organizationId: 'org_a',
      reportsGranted: false,
      capabilities: [],
    });
    expect(mocks.counterAccess).toHaveBeenCalledWith(expect.objectContaining({ db }));
    expect(mocks.closeAccess).toHaveBeenCalledWith(expect.objectContaining({ db }));
    for (const capability of PHARMACY_NAVIGATION_CAPABILITIES) {
      if (capability === 'pharmacy:counter' || capability === 'pharmacy:close') continue;
      expect(mocks.can).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'cashier' }),
        capability,
        undefined,
        expect.objectContaining({ db, source: 'TRPC' })
      );
    }
  });

  it('offers the catalog to a member whose exact review grant is resolved by ABAC', async () => {
    mocks.can.mockImplementation(
      async (_subject, action) => action === 'pharmacy:catalogue-review'
    );
    expect(
      (await caller({ id: 'pharmacist', role: 'EMPLOYEE' }).navigation()).capabilities
    ).toEqual(['pharmacy:catalogue-review']);
  });

  it('returns exactly what the ABAC engine grants, in catalog order', async () => {
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) =>
        action === 'reports:operational' || action === 'pharmacy:procurement'
    );

    const result = await caller({ id: 'manager', role: 'EMPLOYEE' }).navigation();

    expect(result.capabilities).toEqual(['pharmacy:procurement', 'reports:operational']);
  });

  it('never asks about a capability outside the rail', async () => {
    await caller().navigation();

    const asked = mocks.can.mock.calls.map(([, action]) => action);
    expect(asked.sort()).toEqual(
      PHARMACY_NAVIGATION_CAPABILITIES.filter(
        (capability) => capability !== 'pharmacy:counter' && capability !== 'pharmacy:close'
      ).sort()
    );
    expect(asked).not.toContain('pharmacy:counter');
    expect(asked).not.toContain('pharmacy:close');
    expect(mocks.counterAccess).toHaveBeenCalledTimes(1);
    expect(mocks.closeAccess).toHaveBeenCalledTimes(1);
  });

  it('offers admin:access to a granted employee outside support sessions', async () => {
    mocks.can.mockImplementation(async (_, action) => action === 'admin:access');
    const user = { id: 'reader', role: 'EMPLOYEE' };
    expect((await caller(user).navigation()).capabilities).toEqual(['admin:access']);
    const support = caller({ ...user, isSupportSession: true });
    expect((await support.navigation()).capabilities).not.toContain('admin:access');
  });

  it('withholds admin:access from navigation without the counter module', async () => {
    const { hasModule } = await import('@/lib/entitlements');
    vi.mocked(hasModule).mockImplementation((_, key) => key !== 'pharmacy-counter');
    mocks.can.mockImplementation(async (_, action) => action === 'admin:access');
    try {
      expect((await caller().navigation()).capabilities).not.toContain('admin:access');
    } finally {
      vi.mocked(hasModule).mockReturnValue(true);
    }
  });

  it('advertises Counter only when the counter server guard authorizes access', async () => {
    // A coarse ABAC grant must not bypass the counter's alias DENYs or branch scope.
    mocks.can.mockResolvedValue(true);
    expect((await caller().navigation()).capabilities).not.toContain('pharmacy:counter');
    mocks.counterAccess.mockResolvedValue(true);
    expect((await caller().navigation()).capabilities).toContain('pharmacy:counter');
  });

  it('advertises Customer orders to a holder of pharmacy:orders by ABAC, and not to anyone else', async () => {
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'pharmacy:orders'
    );
    expect((await caller({ id: 'orders', role: 'EMPLOYEE' }).navigation()).capabilities).toEqual([
      'pharmacy:orders',
    ]);
    mocks.can.mockResolvedValue(false);
    expect(
      (await caller({ id: 'nobody', role: 'EMPLOYEE' }).navigation()).capabilities
    ).not.toContain('pharmacy:orders');
  });

  it('advertises Day close exactly when the day-close server guard authorizes it (DEV-127)', async () => {
    // A Pharmacist holding `pharmacy:close` must be offered the close; nobody else.
    mocks.can.mockResolvedValue(true);
    expect((await caller().navigation()).capabilities).not.toContain('pharmacy:close');
    mocks.closeAccess.mockResolvedValue(true);
    const result = await caller({ id: 'pharmacist', role: 'EMPLOYEE' }).navigation();
    expect(result.capabilities).toContain('pharmacy:close');
    expect(mocks.closeAccess).toHaveBeenLastCalledWith(
      expect.objectContaining({
        session: expect.objectContaining({ user: expect.objectContaining({ id: 'pharmacist' }) }),
      })
    );
  });

  // DEV-505: a Manager without `reports:operational` is offered Reports only when
  // their reports are scoped to at least one assigned branch.
  it('advertises Reports to a Manager with an assigned branch, not one without', async () => {
    const manager = caller({ id: 'manager', role: 'EMPLOYEE' });
    expect((await manager.navigation()).capabilities).not.toContain('reports:operational');
    mocks.managerReportBranches.mockResolvedValue(['branch-a']);
    mocks.closeAccess.mockResolvedValue(true);
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'pharmacy:procurement'
    );
    const scoped = await manager.navigation();
    expect(scoped.capabilities).toEqual([
      'pharmacy:procurement',
      'reports:operational',
      'pharmacy:close',
    ]);
    // Branch scope is not the grant the Reports page and assistant tool require.
    expect(scoped.reportsGranted).toBe(false);
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'reports:operational'
    );
    expect((await manager.navigation()).reportsGranted).toBe(true);
  });

  // OW5: the grant says what, the reached branches say where.
  it('advertises Reports to a grant holder who reaches some branch, not one who reaches none', async () => {
    const holder = caller({ id: 'holder', role: 'EMPLOYEE' });
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) => action === 'reports:operational'
    );
    mocks.grantedReportBranches.mockResolvedValue(['branch-a']);
    const assigned = await holder.navigation();
    expect(assigned.capabilities).toContain('reports:operational');
    expect(assigned.reportsGranted).toBe(true);
    mocks.grantedReportBranches.mockResolvedValue([]);
    const none = await holder.navigation();
    expect(none.capabilities).not.toContain('reports:operational');
    expect(none.reportsGranted).toBe(false);
  });
});

describe('DEV-240 member- and tenant-bound rail read', () => {
  it('answers a key naming the signed-in member and tenant', async () => {
    const result = await caller().navigation({ userId: 'cashier', organizationId: 'org_a' });
    expect(result).toMatchObject({ userId: 'cashier', organizationId: 'org_a' });
  });

  it.each([
    { userId: 'another-user', organizationId: 'org_a' },
    { userId: 'cashier', organizationId: 'another-org' },
  ])('refuses a key for anyone else %j before checking access', async (input) => {
    await expect(caller().navigation(input)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.can).not.toHaveBeenCalled();
    expect(mocks.counterAccess).not.toHaveBeenCalled();
    expect(mocks.closeAccess).not.toHaveBeenCalled();
  });

  it('reports the inventory and manager grants that open Inventory', async () => {
    expect((await caller().navigation()).capabilities).not.toContain('pharmacy:inventory');
    mocks.can.mockImplementation(
      async (_subject: unknown, action: string) =>
        action === 'pharmacy:inventory' || action === 'pharmacy:manage'
    );
    expect((await caller().navigation()).capabilities).toEqual([
      'pharmacy:inventory',
      'pharmacy:manage',
    ]);
  });
});

it('excludes Finance when its module is disabled even for a holder of finance read', async () => {
  const { hasModule } = await import('@/lib/entitlements');
  vi.mocked(hasModule).mockImplementation((_, key) => key !== 'pharmacy-finance');
  mocks.can.mockImplementation(async (_, key) => key === 'finance:read');
  try {
    expect((await caller({ id: 'owner', role: 'ADMIN' }).navigation()).capabilities).not.toContain(
      'finance:read'
    );
  } finally {
    vi.mocked(hasModule).mockReturnValue(true);
  }
});
