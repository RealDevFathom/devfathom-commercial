/**
 * #977 — a branch's regulatory profile is saved on the branch's own province.
 * A Sindh branch on a database that only publishes Punjab rules is refused on
 * the province field with "Sindh rules are not published yet", and a Punjab
 * profile for that Sindh branch is refused as a mismatch — neither writes.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(async () => true),
  branchFindFirst: vi.fn(),
  branchFindMany: vi.fn(),
  profileFindFirst: vi.fn(),
  profileFindMany: vi.fn(),
  ruleSetFindMany: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: mocks.can };
});
// Branch admission is covered against PostgreSQL in pharmacy-branch-admission-x10.db.test.ts.
vi.mock('../pharmacy-access', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../pharmacy-access')>()),
  requireAdmittedBranch: vi.fn(async () => undefined),
  admittedBranchIdsFor: vi.fn(async () => new Set<string>()),
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  recordAudit: vi.fn(),
}));

import { rulesNotPublishedMessage } from '@/lib/pharmacy/regulatory-profile-form';
import { testOnlyRules } from '@/lib/test-support/jurisdiction-rules';
import { admittedBranchIdsFor } from '../pharmacy-access';
import type { TRPCContext } from '../trpc';
import { pharmacyOnboardingRouter } from './pharmacy-onboarding';

function context(): TRPCContext {
  return {
    db: {
      organization: { findFirst: async () => ({ timezone: 'Asia/Karachi' }) },
      pharmacyBranch: { findFirst: mocks.branchFindFirst, findMany: mocks.branchFindMany },
      branchRegulatoryProfile: {
        findFirst: mocks.profileFindFirst,
        findMany: mocks.profileFindMany,
      },
      jurisdictionRuleSet: { findMany: mocks.ruleSetFindMany },
      $transaction: mocks.transaction,
    },
    entitlements: {
      organizationId: 'pharmacy-org',
      enabledModules: ['pharmacy-core'],
      modules: [{ key: 'pharmacy-core', name: 'Pharmacy', enabled: true }],
    },
    session: {
      expires: 'later',
      user: { id: 'admin', organizationId: 'pharmacy-org', role: 'ADMIN', status: 'ACTIVE' },
    },
    organization: { id: 'pharmacy-org' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext;
}

const punjabProvisional = {
  id: 'pk_pb_provisional_v1',
  code: 'PK-PB',
  version: 1,
  effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
  effectiveTo: null,
  licenceCategories: { values: [], provisional: true },
  permittedSchedules: { values: [], provisional: true },
  pharmacistCoverageRule: { values: {}, provisional: true },
};

const profile = {
  branchId: 'branch-sd',
  effectiveFrom: '2026-11-02',
  provinceCode: 'PK-SD',
  premisesAddressLine: '4 Clifton Road',
  premisesCity: 'Karachi',
  premisesStorageDescription: 'Cold chain fridge and a locked controlled-drug cabinet.',
  licenceCategory: 'PROVISIONAL',
  licenceNumber: 'LIC-4471',
  licenceValidFrom: '2026-01-01',
  licenceValidTo: '2027-01-01',
  licenceEvidenceFileRef: '/api/files/licence.pdf',
  permittedSchedules: [],
  qualifiedPersonRegistration: 'PC-9981',
  qualifiedPersonValidFrom: '2026-01-01',
  qualifiedPersonValidTo: '2027-01-01',
  qualifiedPersonCoverageRosterRef: '/api/files/roster.pdf',
  fiscalStatus: 'UNCONFIRMED' as const,
  retentionPrescriptionYears: 5,
  retentionInvoiceYears: 6,
  retentionControlledRegisterYears: 10,
};

beforeEach(() => {
  vi.clearAllMocks();
  mocks.can.mockResolvedValue(true);
  mocks.branchFindFirst.mockResolvedValue({
    id: 'branch-sd',
    provinceCode: 'SD',
    addressLine: '4 Clifton Road',
    city: 'Karachi',
  });
  mocks.profileFindFirst.mockResolvedValue(null);
  mocks.ruleSetFindMany.mockResolvedValue([punjabProvisional]);
});

describe('saveRegulatoryProfile province binding (#977)', () => {
  it('retains the Punjab profile without applying it when a branch moves to Sindh', async ({
    onTestFinished,
  }) => {
    const { branchId } = profile;
    vi.mocked(admittedBranchIdsFor).mockResolvedValue(new Set([branchId]));
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-11-02T12:00:00Z') });
    onTestFinished(() => {
      vi.mocked(admittedBranchIdsFor).mockReset();
      vi.useRealTimers();
    });

    const premises = { addressLine: profile.premisesAddressLine, city: profile.premisesCity };
    let branch = { id: branchId, name: 'Test branch', provinceCode: 'PK-PB', ...premises };
    const punjab = { ...testOnlyRules, code: 'PK-PB', version: 1 };
    const history = {
      id: 'profile-pb',
      branchId,
      version: 1,
      effectiveFrom: new Date('2026-01-01'),
      effectiveTo: null,
      provinceCode: punjab.code,
      premises,
      isPlaceholder: false,
      jurisdictionRuleSetId: 'test-pb-v1',
      jurisdictionRuleSet: punjab,
      licenceCategory: punjab.licenceCategories.values[0],
      licenceValidFrom: new Date(profile.licenceValidFrom),
      licenceValidTo: new Date(profile.licenceValidTo),
      licenceEvidenceFileRef: profile.licenceEvidenceFileRef,
      permittedSchedules: punjab.permittedSchedules.values,
      qualifiedPersonRegistration: profile.qualifiedPersonRegistration,
      qualifiedPersonValidFrom: new Date(profile.qualifiedPersonValidFrom),
      qualifiedPersonValidTo: new Date(profile.qualifiedPersonValidTo),
      qualifiedPersonCoverageRosterRef: profile.qualifiedPersonCoverageRosterRef,
    };
    mocks.profileFindMany.mockResolvedValue([history]);
    mocks.ruleSetFindMany.mockResolvedValue([
      { ...punjab, id: 'test-pb-v2', version: 2, effectiveFrom: new Date('2026-06-01') },
    ]);
    // Only setBranchProvince's write changes what the read and save procedures see.
    mocks.branchFindFirst.mockImplementation(async () => branch);
    mocks.branchFindMany.mockImplementation(async () => [branch]);
    mocks.transaction.mockImplementationOnce(async (run: (tx: unknown) => Promise<void>) =>
      run({
        pharmacyBranch: {
          updateMany: async ({ data }: { data: { provinceCode: string } }) => {
            branch = { ...branch, ...data };
            return { count: 1 };
          },
        },
      })
    );

    const caller = pharmacyOnboardingRouter.createCaller(context());
    const before = await caller.regulatory({ branchId });
    const [{ newerConfirmedRuleSet, ...prior }] = before.versions;
    expect(newerConfirmedRuleSet).toMatchObject({ version: 2 });
    expect(prior).toMatchObject({
      id: history.id,
      provinceCode: 'PK-PB',
      jurisdictionRuleSetId: 'test-pb-v1',
      effective: true,
      effectiveTo: null,
      pendingLegalReview: false,
      inForce: true,
    });

    const moved = await caller.setBranchProvince({ branchId, provinceCode: 'PK-SD' });
    expect(moved).toEqual({ branchId, provinceCode: 'PK-SD', changed: true });
    const after = await caller.regulatory({ branchId });
    expect(after.selectedBranchId).toBe(branchId);
    expect(after.branches).toMatchObject([{ id: branchId, provinceCode: 'PK-SD' }]);
    expect(after.jurisdictions.map((rule) => rule.provinceCode)).toEqual(['PK-PB']);
    expect(after.versions).toStrictEqual([{ ...prior, inForce: false }]);
    // Changing the province must not surface the held draft memo in onboarding.
    expect(JSON.stringify(after)).not.toMatch(/cashMemo|buyerName/i);

    await expect(caller.saveRegulatoryProfile(profile)).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: rulesNotPublishedMessage('PK-SD'),
    });
    expect(mocks.transaction).toHaveBeenCalledTimes(1);
    expect(await caller.regulatory({ branchId })).toEqual(after);
  });

  it("refuses a Sindh branch on the province field when only Punjab's rules are published", async () => {
    const error = await pharmacyOnboardingRouter
      .createCaller(context())
      .saveRegulatoryProfile(profile)
      .catch((caught: unknown) => caught);
    expect(error).toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringMatching(/^Sindh rules are not published yet\./),
    });
    expect((error as Error).message).not.toContain('Pick a province');
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('refuses a Punjab profile for a Sindh branch on the province field', async () => {
    await expect(
      pharmacyOnboardingRouter
        .createCaller(context())
        .saveRegulatoryProfile({ ...profile, provinceCode: 'PK-PB' })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: expect.stringContaining('The regulatory province must match the selected branch.'),
    });
    expect(mocks.ruleSetFindMany).not.toHaveBeenCalled();
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('records a Sindh branch on published Sindh rules even when the branch stores the bare code', async () => {
    mocks.ruleSetFindMany.mockResolvedValue([
      punjabProvisional,
      { ...punjabProvisional, id: 'pk_sd_v1', code: 'PK-SD' },
    ]);
    mocks.transaction.mockResolvedValue(undefined);
    const create = vi.fn();
    mocks.transaction.mockImplementation(async (run: (tx: unknown) => Promise<void>) =>
      run({
        uploadedFile: {
          findFirst: vi.fn(async () => ({ id: 'upload', ownerType: null, uploadedById: 'admin' })),
          updateMany: vi.fn(async () => ({ count: 1 })),
        },
        branchRegulatoryProfile: { create, update: vi.fn() },
      })
    );
    // readOverview after the save is outside this test's concern.
    await pharmacyOnboardingRouter
      .createCaller(context())
      .saveRegulatoryProfile(profile)
      .catch(() => undefined);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ provinceCode: 'PK-SD', jurisdictionRuleSetId: 'pk_sd_v1' }),
    });
  });
});
