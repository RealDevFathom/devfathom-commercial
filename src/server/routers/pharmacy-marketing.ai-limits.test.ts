import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { TRPCContext } from '../trpc';
const mocks = vi.hoisted(() => ({
  licensed: vi.fn(),
  entitlements: vi.fn(),
  actor: vi.fn(),
  permissions: vi.fn(),
  branchMatch: vi.fn(),
  growthHistory: vi.fn(),
  growthReview: vi.fn(),
  growthBuild: vi.fn(),
  growthSave: vi.fn(),
  growthGenerate: vi.fn(),
  organization: vi.fn(),
  branch: vi.fn(),
  history: vi.fn(),
  transaction: vi.fn(),
  settings: vi.fn(),
  assist: vi.fn(),
  reviewReply: vi.fn(),
  capture: vi.fn(),
  audit: vi.fn(),
  freshTransaction: vi.fn(),
}));
vi.mock('@/lib/tenancy/scoped-db', () => ({
  createTenantDb: vi.fn(),
  withTenantDb: (organizationId: string, run: (db: unknown) => unknown) =>
    mocks.freshTransaction(organizationId, run),
}));
vi.mock('@/lib/pharmacy/review-reply-drafts', () => ({ draftReviewReply: mocks.reviewReply }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn() }));
vi.mock('@/lib/entitlements', () => ({
  hasModule: mocks.licensed,
  resolveOrganizationEntitlements: mocks.entitlements,
}));
vi.mock('@/server/audit', () => ({
  ipFromHeaders: vi.fn(),
  isAuditExcludedPath: () => true,
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/ai/ask-fathom-settings', async (original) => ({
  ...(await original<typeof import('@/lib/ai/ask-fathom-settings')>()),
  readAskFathomSettings: mocks.settings,
}));
vi.mock('@/lib/pharmacy/marketing-assistance', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/marketing-assistance')>(
    '@/lib/pharmacy/marketing-assistance'
  )),
  draftMarketingCopy: mocks.assist,
}));
vi.mock('@/lib/pharmacy/marketing-service', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/marketing-service')>(
    '@/lib/pharmacy/marketing-service'
  )),
  marketingHistory: mocks.history,
  captureMarketingCampaign: mocks.capture,
}));
vi.mock('@/lib/pharmacy/growth-insights', async () => ({
  ...(await vi.importActual<typeof import('@/lib/pharmacy/growth-insights')>(
    '@/lib/pharmacy/growth-insights'
  )),
  listGrowthInsights: mocks.growthHistory,
  reviewGrowthInsight: mocks.growthReview,
  buildPharmacyGrowthInput: mocks.growthBuild,
  saveGrowthInsight: mocks.growthSave,
}));
vi.mock('@/lib/ai/growth-recommendations', async () => ({
  ...(await vi.importActual<typeof import('@/lib/ai/growth-recommendations')>(
    '@/lib/ai/growth-recommendations'
  )),
  generateGrowthRecommendations: mocks.growthGenerate,
}));
import { withReach, type ReachKind } from '../../../tests/helpers/branch-reach-fakes';
import { pharmacyMarketingRouter, MARKETING_AI_PER_USER_PER_MINUTE } from './pharmacy-marketing';
import { clearRateLimit } from '@/lib/rate-limit';
/** OW4: by default a role ADMIN assigned to branch-a only. */
function caller(role = 'ADMIN', who: { kind?: ReachKind; assigned?: string[] } = {}) {
  const transactionDb = withReach(
    {
      user: { findFirst: mocks.actor, findUnique: mocks.permissions },
      $queryRaw: mocks.branchMatch,
      organization: { findUnique: mocks.organization },
      pharmacyBranch: { findFirst: mocks.branch },
      auditLog: { create: mocks.audit },
    } as never,
    who.kind ?? 'admin',
    { branches: ['branch-a', 'branch-b'], assigned: who.assigned ?? ['branch-a'] }
  ) as Record<string, unknown>;
  const db = { ...transactionDb, $transaction: mocks.transaction };
  mocks.transaction.mockImplementation((fn) => fn(transactionDb));
  return pharmacyMarketingRouter.createCaller({
    db,
    entitlements: { organizationId: 'org-a', enabledModules: ['pharmacy-crm'], modules: [] },
    organization: { id: 'org-a' },
    session: {
      expires: 'later',
      user: { id: 'owner-a', role, status: 'ACTIVE', organizationId: 'org-a' },
    },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}
beforeEach(async () => {
  vi.resetAllMocks();
  for (const kind of ['assist', 'review-reply', 'growth'])
    await clearRateLimit(`pharmacy-marketing-ai:${kind}:org-a:owner-a`);
  await clearRateLimit('pharmacy-marketing-ai:org:org-a');
  mocks.licensed.mockReturnValue(true);
  mocks.entitlements.mockResolvedValue({
    organizationId: 'org-a',
    enabledModules: ['pharmacy-crm'],
  });
  mocks.actor.mockResolvedValue({ id: 'owner-a' });
  // DEV-965: the pharmacy Owner template's rules. Marketing checks `admin:access`, which
  // `*` grants outright, so a `*` fixture would admit every role named in these tests;
  // the session role (ADMIN or not) decides here, as it does for a real Owner.
  mocks.permissions.mockResolvedValue({
    organizationRole: {
      permissions: [
        { capability: 'pharmacy:*', effect: 'ALLOW' },
        { capability: 'reports:operational', effect: 'ALLOW' },
        { capability: 'reports:financial', effect: 'ALLOW' },
        { capability: 'pharmacy:safety', effect: 'ALLOW' },
      ],
    },
    permissionOverrides: [],
  });
  mocks.branchMatch.mockResolvedValue([{ allowed: true }]);
  mocks.growthHistory.mockResolvedValue({ insights: [], reviews: [] });
  mocks.organization.mockResolvedValue({
    id: 'org-a',
    status: 'ACTIVE',
    vertical: 'PHARMACY',
    timezone: 'Asia/Karachi',
  });
  mocks.branch.mockResolvedValue({ id: 'branch-a' });
  mocks.history.mockResolvedValue({ campaigns: [] });
  mocks.capture.mockResolvedValue({ prepared: 1 });
});
const input = { branchId: 'branch-a' };
describe('marketing AI endpoints are rate limited', () => {
  beforeEach(() => {
    mocks.settings.mockResolvedValue({ askFathomEnabled: true });
    mocks.organization.mockResolvedValue({
      id: 'org-a',
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      timezone: 'Asia/Karachi',
      locale: 'en',
    });
    mocks.assist.mockResolvedValue({ available: true, body: 'x', approved: false });
    mocks.reviewReply.mockResolvedValue({
      body: 'x',
      source: 'AI',
      approved: false,
      posted: false,
    });
    mocks.growthBuild.mockResolvedValue({});
    mocks.growthGenerate.mockResolvedValue({});
    mocks.growthSave.mockResolvedValue({ id: 'g1' });
  });
  const growthInput = { ...input, from: new Date('2026-09-01'), cutoff: new Date('2026-10-01') };
  it.each([
    [
      'assist',
      mocks.assist,
      () => caller().assist({ ...input, occasion: 'WELCOME', tone: 'FRIENDLY' }),
    ],
    [
      'reviewReply',
      mocks.reviewReply,
      () => caller().reviewReply({ ...input, rating: 5, tone: 'FRIENDLY' }),
    ],
    ['generateGrowth', mocks.growthGenerate, () => caller().generateGrowth(growthInput)],
  ])('%s refuses calls past the per-user limit before the provider', async (_n, provider, call) => {
    for (let i = 0; i < MARKETING_AI_PER_USER_PER_MINUTE; i++) await call();
    expect(provider).toHaveBeenCalledTimes(MARKETING_AI_PER_USER_PER_MINUTE);
    await expect(call()).rejects.toMatchObject({
      code: 'TOO_MANY_REQUESTS',
      message: expect.stringMatching(/too many/i),
    });
    expect(provider).toHaveBeenCalledTimes(MARKETING_AI_PER_USER_PER_MINUTE);
  });
  it('reports only operator setting names when the provider selector is missing', async () => {
    vi.stubEnv('AI_PROVIDER', '');
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      mocks.growthGenerate.mockResolvedValue({
        status: 'UNAVAILABLE',
        failureCode: 'CONFIGURATION',
      });
      await caller().generateGrowth(growthInput);
      expect(log).toHaveBeenCalledWith('PHARMACY_GROWTH_AI_UNAVAILABLE', {
        reason: 'DISABLED',
        provider: null,
        missing: ['AI_PROVIDER'],
        invalid: [],
      });
    } finally {
      vi.unstubAllEnvs();
      log.mockRestore();
    }
  });
  it('takes the Urdu preference from the authorized workspace on both reads and generation', async () => {
    mocks.organization.mockResolvedValue({
      id: 'org-a',
      status: 'ACTIVE',
      vertical: 'PHARMACY',
      timezone: 'Asia/Karachi',
      locale: 'UR_pk',
    });
    expect(await caller().growthHistory(input)).toMatchObject({ locale: 'ur' });
    await caller().generateGrowth(growthInput);
    expect(mocks.growthGenerate).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ locale: 'ur' })
    );
  });
  it('does not model a demo as a paid workspace', async () => {
    mocks.settings.mockResolvedValue({ askFathomEnabled: true, isDemo: true });
    await expect(caller().generateGrowth(growthInput)).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(mocks.growthGenerate).not.toHaveBeenCalled();
  });
  it('passes the organisation and resolved branch to growth generation for the usage ledger', async () => {
    await caller().generateGrowth(growthInput);
    expect(mocks.growthGenerate).toHaveBeenCalledWith(expect.anything(), {
      organizationId: 'org-a',
      branchId: input.branchId,
      locale: 'en',
    });
  });
});
