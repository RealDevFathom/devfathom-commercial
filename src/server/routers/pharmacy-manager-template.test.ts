import { beforeEach, describe, expect, it, vi } from 'vitest';

// DEV-505: the existing pharmacy Manager role template, end to end through the
// real ABAC engine. A Manager runs day close, purchasing, inventory and the
// operational reports for the branch they are assigned to, and is refused every
// other branch. The grants are read from the template itself, so a change to it
// is caught here.
vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: vi.fn(() => true),
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  annotateAudit: vi.fn(),
}));
vi.mock('@/lib/pharmacy/day-close', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/day-close')>()),
  readPharmacyClose: vi.fn(async () => ({ sourceHash: 'a'.repeat(64) })),
}));
vi.mock('@/lib/pharmacy/reports', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/reports')>()),
  readPharmacyOwnerCommandCentre: vi.fn(async () => ({
    metrics: { salesMinor: 100, marginMinor: 50, openStockSignals: 2, safetyQueue: 7 },
  })),
}));

import { can, subjectFromSession } from '@/lib/abac';
import { readPharmacyClose } from '@/lib/pharmacy/day-close';
import { procurementBranchIds } from '@/lib/pharmacy/procurement-access';
import { readPharmacyOwnerCommandCentre } from '@/lib/pharmacy/reports';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { PHARMACY_ROLE_TEMPLATES } from '@/lib/vertical-catalog';
import { managerBranchIds } from '../pharmacy-manager-branches';
import { router, type TRPCContext } from '../trpc';
import { pharmacyAccessRouter } from './pharmacy-access';
import { pharmacyInventoryRouter } from './pharmacy-inventory';
import { pharmacyReportsRouter } from './pharmacy-reports';
import { canClosePharmacyDay, pharmacySalesRouter } from './pharmacy-sales';

const app = router({
  pharmacySales: pharmacySalesRouter,
  pharmacyReports: pharmacyReportsRouter,
  pharmacyAccess: pharmacyAccessRouter,
  pharmacyInventory: pharmacyInventoryRouter,
});

const ASSIGNED = 'branch-assigned';
const OTHER = 'branch-other';
const ORG = 'org-1';
const businessDate = new Date('2026-11-14T00:00:00.000Z');

type Rule = { capability: string; effect: 'ALLOW' | 'DENY' };
const template = (key: string): Rule[] =>
  PHARMACY_ROLE_TEMPLATES.find((role) => role.key === key)!.capabilities.map((capability) => ({
    capability,
    effect: 'ALLOW' as const,
  }));
const deny = (capability: string): Rule => ({ capability, effect: 'DENY' });
const star: Rule = { capability: '*', effect: 'ALLOW' };
const allBranches: Rule = { capability: 'pharmacy:all-branches', effect: 'ALLOW' };

function fixture({
  roleRules = template('manager'),
  overrides = [] as Rule[],
  role = 'EMPLOYEE' as 'ADMIN' | 'EMPLOYEE',
  assigned = [ASSIGNED],
}: {
  roleRules?: Rule[];
  overrides?: Rule[];
  role?: 'ADMIN' | 'EMPLOYEE';
  assigned?: string[];
} = {}) {
  const branches = [
    { id: ASSIGNED, name: 'Assigned', code: 'A', city: null },
    { id: OTHER, name: 'Other', code: 'O', city: null },
  ];
  const member = {
    role,
    status: 'ACTIVE',
    organizationId: ORG,
    organizationRole: { key: 'manager', isSystem: true, permissions: roleRules },
    permissionOverrides: overrides,
  };
  const db = {
    $transaction: vi.fn(async (callback: (tx: unknown) => unknown): Promise<unknown> =>
      callback(db)
    ),
    $queryRaw: vi.fn().mockResolvedValue([]),
    organization: {
      findUnique: vi.fn(async () => ({ currency: 'PKR', timezone: 'Asia/Karachi' })),
    },
    pharmacyBranch: {
      findMany: vi.fn(async ({ where }: { where: { id?: { in: string[] } } }) =>
        branches.filter((branch) => !where.id || where.id.in.includes(branch.id))
      ),
      // The counter's rail check: a Manager template does not carry the counter.
      findFirst: vi.fn(async () => null),
    },
    pharmacySupplier: { findMany: vi.fn(async () => []) },
    pharmacyBranchAssignment: {
      // Without a branchId this answers "assigned to some branch" (the rail's check).
      findFirst: vi.fn(
        async ({ where }: { where: { branchId?: string; userId: string; active: boolean } }) => {
          if (where.userId !== 'manager-1' || !where.active) return null;
          const branchId = where.branchId ?? assigned[0];
          return branchId && assigned.includes(branchId) ? { branchId } : null;
        }
      ),
      findMany: vi.fn(async ({ where }: { where: { userId: string; active: boolean } }) =>
        where.userId === 'manager-1' && where.active
          ? assigned.map((branchId) => ({ branchId }))
          : []
      ),
    },
    user: {
      findUnique: vi.fn(async () => member),
      // OW3: `branchReach` reads the live row (status, role, role rules, overrides).
      findFirst: vi.fn(async () => member),
    },
  };
  const ctx = {
    db,
    entitlements: {
      organizationId: ORG,
      enabledModules: [
        'pharmacy-core',
        'pharmacy-counter',
        'pharmacy-reports',
        'pharmacy-inventory',
      ],
      modules: [],
    },
    session: {
      expires: 'later',
      user: { id: 'manager-1', role, status: 'ACTIVE', organizationId: ORG },
    },
    organization: { id: ORG, vertical: 'PHARMACY', timezone: 'Asia/Karachi' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return { db, ctx, caller: app.createCaller(ctx) };
}

const FORBIDDEN = { code: 'FORBIDDEN' };

beforeEach(() => {
  vi.mocked(readPharmacyClose).mockClear();
  vi.mocked(readPharmacyOwnerCommandCentre).mockClear();
});

describe('DEV-505 Manager template: day close', () => {
  it('offers day close for the assigned branch only', async () => {
    const { ctx, caller } = fixture();
    expect(await canClosePharmacyDay(ctx)).toBe(true);
    const result = await caller.pharmacySales.dayCloseBranches();
    expect(result.branches.map((branch) => branch.id)).toEqual([ASSIGNED]);
    expect(result).toMatchObject({ currency: 'PKR', timezone: 'Asia/Karachi' });
  });

  it('closes the assigned branch and is refused another branch', async () => {
    const { caller } = fixture();
    await caller.pharmacySales.closePreview({ branchId: ASSIGNED, businessDate });
    expect(readPharmacyClose).toHaveBeenCalledTimes(1);
    await expect(
      caller.pharmacySales.closePreview({ branchId: OTHER, businessDate })
    ).rejects.toMatchObject(FORBIDDEN);
    expect(readPharmacyClose).toHaveBeenCalledTimes(1);
  });

  it('refuses a Manager with no branch assignment', async () => {
    const { ctx, caller } = fixture({ assigned: [] });
    expect(await canClosePharmacyDay(ctx)).toBe(false);
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });

  it('lets an explicit pharmacy:close DENY beat the Manager template', async () => {
    const { ctx, caller } = fixture({ overrides: [deny('pharmacy:close')] });
    expect(await canClosePharmacyDay(ctx)).toBe(false);
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });

  it('refuses a Cashier', async () => {
    const { ctx, caller } = fixture({ roleRules: template('cashier') });
    expect(await canClosePharmacyDay(ctx)).toBe(false);
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });

  it('OW3: refuses a mere administrator with no assignment and no all-branches grant', async () => {
    const { caller } = fixture({ role: 'ADMIN', roleRules: [], assigned: [] });
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });

  it.each([
    ['an administrator holding the * allow', { role: 'ADMIN' as const, roleRules: [star] }],
    // The grant says where, the day-close permission says whether: the holder also carries the
    // Manager template (`pharmacy:manage`), so they close at every branch without an assignment.
    [
      'a non-owner holding the all-branches override',
      { role: 'EMPLOYEE' as const, roleRules: template('manager'), overrides: [allBranches] },
    ],
    [
      'a non-owner holding the all-branches override and pharmacy:close',
      {
        role: 'EMPLOYEE' as const,
        roleRules: [{ capability: 'pharmacy:close', effect: 'ALLOW' as const }],
        overrides: [allBranches],
      },
    ],
  ])('keeps every branch for %s', async (_name, options) => {
    const { caller } = fixture({ ...options, assigned: [] });
    const result = await caller.pharmacySales.dayCloseBranches();
    expect(result.branches.map((branch) => branch.id)).toEqual([ASSIGNED, OTHER]);
  });

  it('refuses a holder of the all-branches override who has no day-close permission', async () => {
    const { ctx, caller } = fixture({
      role: 'EMPLOYEE',
      roleRules: [],
      overrides: [allBranches],
      assigned: [],
    });
    expect(await canClosePharmacyDay(ctx)).toBe(false);
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });

  it('refuses a holder of the all-branches override whose pharmacy:close is denied', async () => {
    const { ctx, caller } = fixture({
      role: 'EMPLOYEE',
      roleRules: template('manager'),
      overrides: [allBranches, deny('pharmacy:close')],
      assigned: [],
    });
    expect(await canClosePharmacyDay(ctx)).toBe(false);
    await expect(caller.pharmacySales.dayCloseBranches()).rejects.toMatchObject(FORBIDDEN);
  });
});

describe('DEV-505 Manager template: reports', () => {
  it('lists only the assigned branch', async () => {
    const { caller } = fixture();
    expect((await caller.pharmacyReports.branches()).branches.map((b) => b.id)).toEqual([ASSIGNED]);
  });

  it('runs the command centre for the assigned branch only, without financial figures', async () => {
    const { caller } = fixture();
    const result = await caller.pharmacyReports.commandCentre({
      from: '2026-11-08',
      to: '2026-11-14',
    });
    expect(readPharmacyOwnerCommandCentre).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ branchIds: [ASSIGNED] })
    );
    expect(result.metrics).toMatchObject({ salesMinor: null, marginMinor: null });
    expect(result.metrics.openStockSignals).toBe(2);
    // The safety queue is organization-wide, so it is withheld from a branch reader.
    expect(result.metrics.safetyQueue).toBeNull();
    await expect(
      caller.pharmacyReports.commandCentre({
        branchId: OTHER,
        from: '2026-11-08',
        to: '2026-11-14',
      })
    ).rejects.toMatchObject(FORBIDDEN);
  });

  it('refuses another branch in the daily work pack', async () => {
    const { caller } = fixture();
    await expect(
      caller.pharmacyReports.dailyWorkPack({
        branchId: OTHER,
        from: '2026-11-14',
        to: '2026-11-14',
        asOf: '2026-11-14T10:00:00.000+05:00',
      })
    ).rejects.toMatchObject(FORBIDDEN);
  });

  it('keeps the owner-only reports closed to a Manager', async () => {
    const { caller } = fixture();
    await expect(
      caller.pharmacyReports.anomalySignals({ from: '2026-11-08', to: '2026-11-14' })
    ).rejects.toMatchObject(FORBIDDEN);
  });

  it('refuses a Manager whose reports are explicitly denied, or who has no branch', async () => {
    for (const options of [{ overrides: [deny('reports:operational')] }, { assigned: [] }]) {
      const { caller } = fixture(options);
      await expect(caller.pharmacyReports.catalog()).rejects.toMatchObject(FORBIDDEN);
      await expect(
        caller.pharmacyReports.commandCentre({ from: '2026-11-08', to: '2026-11-14' })
      ).rejects.toMatchObject(FORBIDDEN);
    }
  });

  it('refuses a Cashier', async () => {
    const { caller } = fixture({ roleRules: template('cashier') });
    await expect(caller.pharmacyReports.catalog()).rejects.toMatchObject(FORBIDDEN);
  });

  // OW5: operational reports follow branch reach. The Auditor's grant says what they may read,
  // never where: they read the branches they are assigned to, and every branch only when the
  // owner gave them the all-branches grant.
  it('refuses an Auditor with no branch assignment and no all-branches grant', async () => {
    const { caller } = fixture({ roleRules: template('auditor'), assigned: [] });
    await expect(
      caller.pharmacyReports.commandCentre({ from: '2026-11-08', to: '2026-11-14' })
    ).rejects.toMatchObject(FORBIDDEN);
    expect(readPharmacyOwnerCommandCentre).not.toHaveBeenCalled();
  });

  it('reads only the assigned branch for an assigned Auditor', async () => {
    const { caller } = fixture({ roleRules: template('auditor') });
    expect((await caller.pharmacyReports.branches()).branches.map((b) => b.id)).toEqual([ASSIGNED]);
    await caller.pharmacyReports.commandCentre({ from: '2026-11-08', to: '2026-11-14' });
    expect(readPharmacyOwnerCommandCentre).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ branchIds: [ASSIGNED] })
    );
  });

  it('keeps organization-wide reports for an Auditor holding the all-branches grant', async () => {
    const { caller } = fixture({
      roleRules: template('auditor'),
      overrides: [allBranches],
      assigned: [],
    });
    const result = await caller.pharmacyReports.commandCentre({
      from: '2026-11-08',
      to: '2026-11-14',
    });
    expect(result.metrics.safetyQueue).toBe(7);
    expect(readPharmacyOwnerCommandCentre).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ branchIds: [ASSIGNED, OTHER] })
    );
  });
});

describe('DEV-505 Manager template: purchasing and inventory', () => {
  it('scopes purchasing to the assigned branch', async () => {
    const { db } = fixture();
    expect(await procurementBranchIds(db as unknown as ScopedDb, ORG, 'manager-1')).toEqual([
      ASSIGNED,
    ]);
  });

  it('grants purchasing, approval and inventory, but never the tenant-wide grants', async () => {
    const { db, ctx } = fixture();
    const subject = subjectFromSession(ctx.session!.user);
    const decide = (action: Parameters<typeof can>[1]) =>
      can(subject, action, undefined, { db: db as never });
    for (const action of [
      'pharmacy:procurement',
      'pharmacy:procurement-approve',
      'pharmacy:inventory',
      'pharmacy:manage',
    ] as const)
      expect(await decide(action)).toBe(true);
    for (const action of ['pharmacy:close', 'reports:operational', 'reports:financial'] as const)
      expect(await decide(action)).toBe(false);
  });
});

describe('DEV-505 Manager template: inventory mutations', () => {
  const OUTSIDE_SCOPE = { code: 'NOT_FOUND', message: 'NOT_FOUND' };
  const mutations = [
    [
      'approveCount',
      (caller: ReturnType<typeof fixture>['caller'], branchId: string) =>
        caller.pharmacyInventory.approveCount({
          branchId,
          countId: 'count_1',
          idempotencyKeyPrefix: 'count-1',
        }),
    ],
    [
      'breakPack',
      (caller: ReturnType<typeof fixture>['caller'], branchId: string) =>
        caller.pharmacyInventory.breakPack({
          branchId,
          inventoryLotId: 'lot_1',
          stockLocationId: 'location_1',
          requiredLooseUnits: 1,
          idempotencyKey: 'break-1',
        }),
    ],
    [
      'quarantineExpiring',
      (caller: ReturnType<typeof fixture>['caller'], branchId: string) =>
        caller.pharmacyInventory.quarantineExpiring({
          branchId,
          inventoryLotId: 'lot_1',
          stockLocationId: 'location_1',
          units: 1,
          reason: 'Expires this week',
          requestKey: 'quarantine-1',
        }),
    ],
    [
      'refreshStockSignals',
      (caller: ReturnType<typeof fixture>['caller'], branchId: string) =>
        caller.pharmacyInventory.refreshStockSignals({ branchId }),
    ],
  ] as const;

  it.each(mutations)('refuses %s on a branch the Manager is not assigned to', async (_, run) => {
    const { caller } = fixture();
    await expect(run(caller, OTHER)).rejects.toMatchObject(OUTSIDE_SCOPE);
  });

  it.each(mutations)('admits %s past the branch rule on the assigned branch', async (_, run) => {
    const { caller } = fixture();
    // The mocked ledger may refuse later; the branch rule must not.
    const outcome = await run(caller, ASSIGNED).then(
      () => null,
      (error: { message?: string }) => error
    );
    expect(outcome?.message).not.toBe(OUTSIDE_SCOPE.message);
  });
});

describe('DEV-505 Manager template: rail', () => {
  it('offers day close, purchasing and reports from the server decision', async () => {
    const { caller } = fixture();
    const { capabilities } = await caller.pharmacyAccess.navigation();
    expect(capabilities).toEqual(
      expect.arrayContaining(['pharmacy:procurement', 'reports:operational', 'pharmacy:close'])
    );
    expect(capabilities).not.toContain('pharmacy:prescriptions');
    expect(capabilities).not.toContain('pharmacy:dispense');
  });

  it('offers neither day close nor reports to a Manager with no branch', async () => {
    const { caller } = fixture({ assigned: [] });
    const { capabilities } = await caller.pharmacyAccess.navigation();
    expect(capabilities).not.toContain('pharmacy:close');
    expect(capabilities).not.toContain('reports:operational');
  });
});

describe('DEV-505 managerBranchIds', () => {
  it('returns no branch for a member without pharmacy:manage', async () => {
    const { ctx } = fixture({ roleRules: template('inventory') });
    expect(await managerBranchIds(ctx, 'pharmacy:close')).toEqual([]);
  });

  it('asks only for active assignments on active branches of this tenant', async () => {
    const { ctx, db } = fixture();
    expect(await managerBranchIds(ctx, 'pharmacy:close')).toEqual([ASSIGNED]);
    expect(db.pharmacyBranchAssignment.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: ORG,
          userId: 'manager-1',
          active: true,
          branch: { organizationId: ORG, active: true },
        },
      })
    );
  });
});
