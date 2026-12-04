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
    user: { findUnique: vi.fn().mockResolvedValue(null) },
    pharmacyClinicalBranchAssignment: {
      findFirst: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    pharmacyBranchAssignment: { findMany: vi.fn().mockResolvedValue([{ branchId: 'branch-1' }]) },
    pharmacyBranch: {
      findMany: vi.fn().mockResolvedValue([{ id: 'branch-1', name: 'Main' }]),
      findFirst: vi.fn().mockResolvedValue({ id: 'branch-1' }),
      findFirstOrThrow: vi.fn().mockResolvedValue({
        provinceCode: branchProvince,
        regulatoryProfiles: profileExists
          ? [{ provinceCode: 'PK-SD', jurisdictionRuleSet: rules }]
          : [],
      }),
    },
    pharmacyRegisterIncident: { findFirst: vi.fn().mockResolvedValue({ branchId: 'branch-2' }) },
    pharmacyRegisterIncidentApproval: { create: vi.fn().mockResolvedValue({ id: 'approval' }) },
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
  return { db, ctx, caller: pharmacySafetyRouter.createCaller(ctx) };
}

it.each([true, false, undefined])(
  'reports the bound profile rule state (%s) for an empty register',
  async (provisional) => {
    const { db, caller } = fixture(provisional);
    await expect(caller.controlledRegister({ branchId: 'branch-1' })).resolves.toEqual({
      entries: [],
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

it('reads controlled registers only in admitted branches, with a tenant-wide view for the System Owner', async () => {
  const { db, ctx, caller } = fixture(false);
  ctx.session!.user.role = 'ADMIN';
  db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' };
  await expect(caller.controlledRegister({ branchId: 'branch-1' })).rejects.toMatchObject(refusal);
  expect(db.pharmacyControlledRegisterEntry.findMany).not.toHaveBeenCalled();
  await expect(caller.branches()).resolves.toEqual([]);
  db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-1' }]);
  await expect(caller.controlledRegister({ branchId: 'branch-1' })).resolves.toMatchObject({
    entries: [],
  });
  db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);
  db.user.findUnique.mockResolvedValue({
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
  });
  await expect(caller.branches()).resolves.toEqual([{ id: 'branch-1', name: 'Main' }]);
  await expect(caller.controlledRegister({ branchId: 'branch-1' })).resolves.toMatchObject({
    entries: [],
  });
  db.pharmacyBranch.findFirst.mockResolvedValue(null);
  db.pharmacyControlledRegisterEntry.findMany.mockClear();
  await expect(caller.controlledRegister({ branchId: 'foreign' })).rejects.toMatchObject(refusal);
  expect(db.pharmacyControlledRegisterEntry.findMany).not.toHaveBeenCalled();
});

it('requires full assignment for the register even with a clinical-only administrator grant', async () => {
  const { db, ctx, caller } = fixture(false);
  ctx.session!.user.role = 'ADMIN';
  db.pharmacyClinicalBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-1' }]);
  db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' };
  await expect(caller.controlledRegister({ branchId: 'branch-1' })).rejects.toMatchObject(refusal);
  await expect(
    caller.recordCorrection({
      branchId: 'branch-1',
      correctsEntryId: 'entry',
      correctionReason: 'Synthetic correction',
      quantityCanonicalUnits: 1,
      staffProfileId: 'witness',
      pin: '1234',
    })
  ).rejects.toMatchObject(refusal);
  await expect(caller.branches()).resolves.toEqual([]);
  expect(db.pharmacyControlledRegisterEntry.findMany).not.toHaveBeenCalled();
  db.pharmacyBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-1' }]);
  await expect(caller.controlledRegister({ branchId: 'branch-1' })).resolves.toMatchObject({
    entries: [],
  });
});

it('checks the incident tenant and full branch assignment before approving it', async () => {
  const { db, caller } = fixture(false);
  const input = { incidentId: 'incident', reason: 'Synthetic recount' };
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' };
  await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
  expect(db.pharmacyRegisterIncidentApproval.create).not.toHaveBeenCalled();
  expect(db.pharmacyRegisterIncident.findFirst).toHaveBeenCalledWith({
    where: { id: 'incident', organizationId: 'org-1' },
    select: { branchId: true },
  });
  db.pharmacyRegisterIncident.findFirst.mockResolvedValue(null);
  await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
  expect(db.pharmacyRegisterIncidentApproval.create).not.toHaveBeenCalled();
  db.pharmacyRegisterIncident.findFirst.mockResolvedValue({ branchId: 'branch-1' });
  await expect(caller.approveRegisterIncident(input)).resolves.toEqual({ id: 'approval' });
});

describe('DEV-1021: the System Owner approves register incidents at every branch', () => {
  const systemOwner = {
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
  };
  const input = { incidentId: 'incident', reason: 'Synthetic recount' };
  const refusal = { code: 'FORBIDDEN', message: 'Branch is outside your pharmacy scope.' };
  function ownerFixture() {
    const fixtureResult = fixture(false);
    const { db, ctx } = fixtureResult;
    ctx.session!.user.role = 'ADMIN';
    db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);
    db.user.findUnique.mockResolvedValue(systemOwner);
    // The incident is at South (branch-2), where nobody holds an assignment row.
    db.pharmacyBranch.findFirst.mockImplementation(
      async ({ where }: { where: { id: string; organizationId: string } }) =>
        where.organizationId === 'org-1' ? { id: where.id } : null
    );
    return fixtureResult;
  }

  it('lets the System Owner approve without an assignment row at the branch', async () => {
    const { db, caller } = ownerFixture();
    await expect(caller.approveRegisterIncident(input)).resolves.toEqual({ id: 'approval' });
    expect(db.pharmacyRegisterIncidentApproval.create).toHaveBeenCalledWith({
      data: { ...input, approvedByUserId: 'user-1' },
    });
  });

  it.each([
    [
      'a support context',
      (ctx: TRPCContext) => Object.assign(ctx, { support: { supportSessionId: 's' } }),
    ],
    [
      'a support session user',
      (ctx: TRPCContext) => Object.assign(ctx.session!.user, { isSupportSession: true }),
    ],
  ])('refuses the same owner acting through %s', async (_case, enterSupport) => {
    const { db, ctx, caller } = ownerFixture();
    enterSupport(ctx);
    await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
    expect(db.pharmacyRegisterIncidentApproval.create).not.toHaveBeenCalled();
  });

  it('refuses a clinical-only administrator', async () => {
    const { db, caller } = ownerFixture();
    db.user.findUnique.mockResolvedValue({ ...systemOwner, organizationRole: null });
    db.pharmacyClinicalBranchAssignment.findMany.mockResolvedValue([{ branchId: 'branch-2' }]);
    db.pharmacyClinicalBranchAssignment.findFirst.mockResolvedValue({ branchId: 'branch-2' });
    await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
    expect(db.pharmacyRegisterIncidentApproval.create).not.toHaveBeenCalled();
  });

  it('refuses an incident or branch of another business', async () => {
    const { db, caller } = ownerFixture();
    db.pharmacyRegisterIncident.findFirst.mockResolvedValue(null);
    await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
    db.pharmacyRegisterIncident.findFirst.mockResolvedValue({ branchId: 'branch-2' });
    db.pharmacyBranch.findFirst.mockResolvedValue(null);
    await expect(caller.approveRegisterIncident(input)).rejects.toMatchObject(refusal);
    expect(db.pharmacyRegisterIncidentApproval.create).not.toHaveBeenCalled();
  });
});
