import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn<typeof import('@/lib/abac').can>(async () => false),
  branchFindMany: vi.fn(),
  read: vi.fn(),
  reads: [] as string[],
}));
vi.mock('@/lib/pharmacy/winback-preview', () => ({ readWinBackPreview: mocks.read }));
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

import { hasModule } from '@/lib/entitlements';
import type { TRPCContext } from '../trpc';
import { pharmacyReportsRouter } from './pharmacy-reports';
import { withReach, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';

/** OW4: by default a role ADMIN assigned to branch_1 only. */
function caller(role = 'ADMIN', who: { kind?: ReachKind; assigned?: string[] } = {}) {
  const db = withReach(
    {
      pharmacyBranch: { findMany: mocks.branchFindMany, findFirst: vi.fn() },
      pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([]) },
      $queryRaw: vi.fn(),
      $executeRaw: vi.fn(),
    } as never,
    who.kind ?? 'admin',
    { branches: ['branch_1', 'branch_2'], assigned: who.assigned ?? ['branch_1'] }
  );
  return pharmacyReportsRouter.createCaller({
    db,
    entitlements: { organizationId: 'org_1', enabledModules: ['pharmacy-reports'], modules: [] },
    session: {
      expires: 'later',
      user: { id: 'user_1', role, status: 'ACTIVE', organizationId: 'org_1' },
    },
    organization: { id: 'org_1', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

describe('G9d winBackPreview procedure', () => {
  beforeEach(() => {
    mocks.can.mockReset().mockResolvedValue(true);
    mocks.read.mockReset().mockResolvedValue({ items: [], total: 0 });
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockReset().mockResolvedValue([{ id: 'branch_1', name: 'Main' }]);
  });

  it('is a query, never a mutation', () => {
    const procedure = (
      pharmacyReportsRouter._def.procedures as unknown as Record<string, { _def: { type: string } }>
    ).winBackPreview;
    expect(procedure._def.type).toBe('query');
  });

  it('reads the caller organisation and branch, with the organisation clock', async () => {
    await caller().winBackPreview({ branchId: 'branch_1', page: 2 });
    expect(mocks.read).toHaveBeenCalledTimes(1);
    expect(mocks.read.mock.calls[0].slice(1)).toEqual([
      'org_1',
      { branchId: 'branch_1', page: 2, timeZone: 'Asia/Karachi' },
    ]);
  });

  it.each([1, 3, 6, 12])(
    'passes an explicit %i month projection to the scoped reader',
    async (projectionMonths) => {
      await caller().winBackPreview({ branchId: 'branch_1', projectionMonths });
      expect(mocks.read).toHaveBeenCalledTimes(1);
      expect(mocks.read.mock.calls[0].slice(1)).toEqual([
        'org_1',
        { branchId: 'branch_1', page: 1, projectionMonths, timeZone: 'Asia/Karachi' },
      ]);
    }
  );

  it('lists only branches of the caller organisation: a branch of another organisation gets nothing', async () => {
    // The branch lookup is organisation-scoped; a foreign branch id is simply absent from it.
    await expect(
      caller().winBackPreview({ branchId: 'foreign_branch', page: 1 })
    ).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.branchFindMany.mock.calls[0][0].where).toMatchObject({
      organizationId: 'org_1',
      active: true,
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses a branch outside the caller scope even for an administrator', async () => {
    mocks.branchFindMany.mockResolvedValue([{ id: 'branch_2', name: 'Other' }]);
    await expect(caller().winBackPreview({ branchId: 'branch_1', page: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses a caller without the report permissions', async () => {
    mocks.can.mockResolvedValue(false);
    await expect(caller().winBackPreview({ branchId: 'branch_1', page: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it.each([{}, { projectionMonths: 12 }])(
    'refuses operational-report access without financial reports %j',
    async (projection) => {
      mocks.can.mockImplementation(async (_subject, action) => action === 'reports:operational');
      await expect(
        caller().winBackPreview({ branchId: 'branch_1', page: 1, ...projection })
      ).rejects.toMatchObject({
        code: 'FORBIDDEN',
      });
      expect(mocks.read).not.toHaveBeenCalled();
    }
  );

  it('refuses a non-administrator role', async () => {
    await expect(
      caller('EMPLOYEE').winBackPreview({ branchId: 'branch_1', page: 1 })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses an unlicensed pharmacy reports module', async () => {
    vi.mocked(hasModule).mockReturnValue(false);
    await expect(caller().winBackPreview({ branchId: 'branch_1', page: 1 })).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it.each([
    { branchId: 'branch_1', page: 0 },
    { branchId: 'branch_1', page: 1.5 },
    { branchId: '', page: 1 },
    { branchId: 'branch_1', page: 1, extra: true },
    ...[0, 2, 13, 1.5, '3', null].map((projectionMonths) => ({
      branchId: 'branch_1',
      projectionMonths,
    })),
  ])('rejects invalid input %j', async (input) => {
    await expect(caller().winBackPreview(input as never)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });
    expect(mocks.read).not.toHaveBeenCalled();
  });
});

describe('OW4 winBackPreview needs the branch to be reached', () => {
  beforeEach(() => {
    mocks.can.mockReset().mockResolvedValue(true);
    mocks.read.mockReset().mockResolvedValue({ items: [], total: 0 });
    vi.mocked(hasModule).mockReturnValue(true);
    mocks.branchFindMany.mockReset().mockResolvedValue([
      { id: 'branch_1', name: 'Main' },
      { id: 'branch_2', name: 'Other' },
    ]);
  });
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your report scope.' };

  it('refuses an administrator assigned only to another branch', async () => {
    await expect(caller().winBackPreview({ branchId: 'branch_2', page: 1 })).rejects.toMatchObject(
      refusal
    );
    expect(mocks.read).not.toHaveBeenCalled();
  });

  it('refuses an administrator with no assignment', async () => {
    await expect(
      caller('ADMIN', { assigned: [] }).winBackPreview({ branchId: 'branch_1', page: 1 })
    ).rejects.toMatchObject(refusal);
  });

  it.each(['owner', 'holder'] as const)('admits the %s at any branch', async (kind) => {
    await caller('ADMIN', { kind, assigned: [] }).winBackPreview({ branchId: 'branch_2', page: 1 });
    expect(mocks.read).toHaveBeenCalledTimes(1);
  });
});
