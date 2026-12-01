import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));

vi.mock('@/lib/entitlements', () => ({
  hasModule: () => true,
  resolveOrganizationEntitlements: vi.fn(),
}));
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: () => null,
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async () => true),
}));
import type { TRPCContext } from '../trpc';

import { pharmacySafetyRouter } from './pharmacy-safety';

describe('pharmacy safety register procedures', () => {
  it('does not expose a direct recordControlledEntry mutation', () => {
    expect(Object.keys(pharmacySafetyRouter._def.procedures)).not.toContain(
      'recordControlledEntry'
    );
    expect(Object.keys(pharmacySafetyRouter._def.procedures)).toEqual(
      expect.arrayContaining(['controlledRegister', 'recordCorrection', 'branches', 'access'])
    );
  });
});

function fixture(provisional: boolean | undefined, profileExists = true, branchProvince = 'PK-SD') {
  const rules = {
    licenceCategories: { provisional: false },
    permittedSchedules: { provisional: false },
    pharmacistCoverageRule: { provisional },
  };
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([{ allowed: false }]),
    user: { findFirst: vi.fn().mockResolvedValue(null) },
    pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
    pharmacyBranch: {
      findFirst: vi.fn().mockResolvedValue({ id: 'branch-1' }),
      findFirstOrThrow: vi.fn().mockResolvedValue({
        provinceCode: branchProvince,
        regulatoryProfiles: profileExists
          ? [{ provinceCode: 'PK-SD', jurisdictionRuleSet: rules }]
          : [],
      }),
    },
    jurisdictionRuleSet: { findFirst: vi.fn().mockResolvedValue(rules) },
    pharmacyControlledRegisterEntry: { findMany: vi.fn().mockResolvedValue([]) },
  };
  const ctx = {
    db,
    entitlements: { organizationId: 'org-1', modules: [] },
    session: { user: { id: 'user-1', role: 'EMPLOYEE', status: 'ACTIVE' } },
    requestMeta: { ip: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
  return { ctx, db, caller: pharmacySafetyRouter.createCaller(ctx) };
}

it.each([true, false, undefined])(
  'reports the bound profile rule state (%s) for an empty register',
  async (provisional) => {
    const { db, caller } = fixture(provisional);
    await expect(caller.controlledRegister({ branchId: 'branch-1' })).resolves.toEqual({
      entries: [],
      lateSaleAttentionCount: 0,
      pendingLateLines: [],
      missingControlledSales: [],
      mayAcknowledge: false,
      provinceName: 'Sindh',
      pendingLegalReview: provisional !== false,
    });
    expect(db.jurisdictionRuleSet.findFirst).not.toHaveBeenCalled();
    expect(db.pharmacyBranch.findFirstOrThrow).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'branch-1', organizationId: 'org-1', active: true },
        select: expect.objectContaining({
          regulatoryProfiles: expect.objectContaining({
            where: {
              organizationId: 'org-1',
              effectiveFrom: { lte: expect.any(Date) },
              OR: [{ effectiveTo: null }, { effectiveTo: { gt: expect.any(Date) } }],
            },
            orderBy: { effectiveFrom: 'desc' },
            take: 1,
          }),
        }),
      })
    );
  }
);

it('reports published pending province rules before a profile exists', async () => {
  const { db, caller } = fixture(true, false);
  expect(await caller.controlledRegister({ branchId: 'branch-1' })).toMatchObject({
    pendingLegalReview: true,
  });
  expect(db.jurisdictionRuleSet.findFirst).toHaveBeenCalledWith({
    where: {
      code: { in: ['PK-SD', 'SD'] },
      isPlaceholder: false,
      effectiveFrom: { lte: expect.any(Date) },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: expect.any(Date) } }],
    },
    orderBy: { effectiveFrom: 'desc' },
  });
});

it('finds published pending rules for a branch stored with the bare province code', async () => {
  const { db, caller } = fixture(true, false, 'SD');
  expect(await caller.controlledRegister({ branchId: 'branch-1' })).toMatchObject({
    provinceName: 'Sindh',
    pendingLegalReview: true,
  });
  expect(db.jurisdictionRuleSet.findFirst).toHaveBeenCalledWith(
    expect.objectContaining({
      where: expect.objectContaining({ code: { in: ['SD', 'PK-SD'] } }),
    })
  );
});

it('refuses an unassigned branch before reading its regulatory status or register', async () => {
  const { db, caller } = fixture(true);
  await expect(caller.controlledRegister({ branchId: 'other-branch' })).rejects.toMatchObject({
    code: 'FORBIDDEN',
  });
  expect(db.pharmacyBranch.findFirstOrThrow).not.toHaveBeenCalled();
  expect(db.pharmacyControlledRegisterEntry.findMany).not.toHaveBeenCalled();
});

it.each(['acknowledgeLateSale', 'reviewMissingControlledSale'] as const)(
  'refuses support %s before querying review authority or writing',
  async (action) => {
    const { ctx, db } = fixture(false);
    const tx = {
      $queryRaw: vi.fn().mockResolvedValue([{ allowed: true }]),
      auditLog: { create: vi.fn() },
      pharmacyLateSaleAcknowledgement: { create: vi.fn() },
      pharmacyMissingControlledSaleReview: { create: vi.fn() },
    };
    Object.assign(db, {
      $transaction: (run: (db: typeof tx) => unknown) => run(tx),
    });
    const caller = pharmacySafetyRouter.createCaller({
      ...ctx,
      support: {
        supportSessionId: 'support-1',
        organizationId: 'org-1',
        platformUserId: 'operator-1',
        tenantUserId: 'user-1',
        tenantUserRole: 'ADMIN',
        expiresAt: new Date(Date.now() + 60000),
        reason: 'Synthetic support fixture',
      },
    });
    await expect(
      action === 'acknowledgeLateSale'
        ? caller.acknowledgeLateSale({ branchId: 'branch-1', saleLineId: 'line-1' })
        : caller.reviewMissingControlledSale({
            branchId: 'branch-1',
            saleLineId: 'line-1',
            reason: 'Synthetic reason',
          })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(tx.$queryRaw).not.toHaveBeenCalled();
    expect(tx.pharmacyMissingControlledSaleReview.create).not.toHaveBeenCalled();
    expect(tx.auditLog.create).not.toHaveBeenCalled();
    expect(tx.pharmacyLateSaleAcknowledgement.create).not.toHaveBeenCalled();
  }
);
