import { fetchRequestHandler } from '@trpc/server/adapters/fetch';
import superjson from 'superjson';
import { expect, it, vi } from 'vitest';

import { rulesNotPublishedMessage } from '@/lib/pharmacy/regulatory-profile-form';
import { testOnlyRules } from '@/lib/test-support/jurisdiction-rules';
import { router, type TRPCContext } from '../trpc';
import {
  pharmacyOnboardingRouter,
  type PharmacyRegulatoryProfileInput,
} from './pharmacy-onboarding';

vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
  recordAudit: vi.fn(),
}));

const app = router({ pharmacyOnboarding: pharmacyOnboardingRouter });
const profile: PharmacyRegulatoryProfileInput = {
  branchId: 'test-branch',
  provinceCode: 'PK-SD',
  effectiveFrom: '2026-11-02',
  premisesAddressLine: '1 Test Road',
  premisesCity: 'Test City',
  premisesStorageDescription: 'Test storage',
  licenceCategory: 'TEST_ONLY_LICENCE',
  licenceNumber: 'TEST-LICENCE',
  licenceValidFrom: '2026-01-01',
  licenceValidTo: '2027-01-01',
  licenceEvidenceFileRef: '/api/files/test-licence.pdf',
  permittedSchedules: [],
  qualifiedPersonRegistration: 'TEST-QP',
  qualifiedPersonValidFrom: '2026-01-01',
  qualifiedPersonValidTo: '2027-01-01',
  qualifiedPersonCoverageRosterRef: '/api/files/test-roster.pdf',
  fiscalStatus: 'UNCONFIRMED',
  retentionPrescriptionYears: 5,
  retentionInvoiceYears: 6,
  retentionControlledRegisterYears: 10,
};

function setup(provinceCode: string) {
  const organizationId = 'test-org';
  const user = {
    id: 'test-owner',
    organizationId,
    role: 'ADMIN',
    status: 'ACTIVE',
    organizationRole: { key: 'owner', isSystem: true, permissions: [] },
    permissionOverrides: [],
  };
  const branch = {
    id: profile.branchId,
    name: 'Test branch',
    provinceCode,
    addressLine: profile.premisesAddressLine,
    city: profile.premisesCity,
  };
  const transaction = vi.fn(async (run: (tx: unknown) => Promise<void>) =>
    run({
      pharmacyBranch: {
        updateMany: async ({ data }: { data: { provinceCode: string } }) => {
          branch.provinceCode = data.provinceCode;
          return { count: 1 };
        },
      },
    })
  );
  const db = {
    user: { findUnique: async () => user, findFirst: async () => user },
    pharmacyBranch: { findMany: async () => [branch], findFirst: async () => ({ ...branch }) },
    branchRegulatoryProfile: { findFirst: async () => null },
    jurisdictionRuleSet: {
      findMany: vi.fn(async () => [{ ...testOnlyRules, code: 'PK-PB', version: 1 }]),
    },
    $transaction: transaction,
  };
  const context = () =>
    ({
      db,
      entitlements: {
        organizationId,
        enabledModules: ['pharmacy-core'],
        modules: [{ key: 'pharmacy-core', name: 'Pharmacy', enabled: true }],
      },
      session: { expires: 'later', user },
      organization: { id: organizationId },
      support: null,
      requestMeta: { ip: null, userAgent: null },
      audit: { detail: {} },
    }) as unknown as TRPCContext;
  return { branch, context, db };
}

const unpublished = rulesNotPublishedMessage('PK-SD');
it.each([
  { start: 'SD', submitted: 'PK-SD', message: unpublished },
  { start: 'PK-PB', submitted: 'PK-SD', message: unpublished },
  {
    start: 'PK-PB',
    submitted: 'PK-PB',
    message: 'The regulatory province must match the selected branch.',
  },
])(
  'returns the province field for a Sindh branch starting in $start and submitting $submitted',
  async ({ start, submitted, message }) => {
    const { branch, context, db } = setup(start);
    if (start === 'PK-PB') {
      await app.createCaller(context()).pharmacyOnboarding.setBranchProvince({
        branchId: branch.id,
        provinceCode: 'PK-SD',
      });
      expect(branch.provinceCode).toBe('PK-SD');
      expect(db.$transaction).toHaveBeenCalledTimes(1);
      db.$transaction.mockClear();
    }
    const before = { ...branch };

    // Exercise the same error formatter and serialization the form receives.
    let refusal: string | undefined;
    const response = await fetchRequestHandler({
      endpoint: '/api/trpc',
      req: new Request('http://localhost/api/trpc/pharmacyOnboarding.saveRegulatoryProfile', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(superjson.serialize({ ...profile, provinceCode: submitted })),
      }),
      router: app,
      createContext: context,
      onError: ({ error }) => {
        refusal = error.message;
      },
    });
    expect(response.status).toBe(400);
    expect(refusal).toBe(message);
    const { error } = await response.json();
    expect(error.json.data.code).toBe('BAD_REQUEST');
    expect(db.jurisdictionRuleSet.findMany).toHaveBeenCalledTimes(submitted === 'PK-SD' ? 1 : 0);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(branch).toEqual(before);
    expect(error.json.data.validation).toEqual({ provinceCode: [message] });
    expect(error.json.message).toBe(`Province Code: ${message}`);
  }
);
