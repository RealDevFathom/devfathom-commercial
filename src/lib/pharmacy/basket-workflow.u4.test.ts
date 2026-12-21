import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Prisma } from '@/generated/prisma/client';
import { verifyApprovalSecret } from '@/lib/approval-authenticator';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { BundleProposal } from './basket-analysis';
import {
  basketGenerateInput,
  basketReviewInput,
  generateBasketInsights,
  listBasketInsights,
  reviewBasketInsight,
} from './basket-workflow';
import { approveMarketingTemplate, createMarketingDraft } from './marketing-service';

vi.mock('@/lib/approval-authenticator', () => ({ verifyApprovalSecret: vi.fn() }));
vi.mock('./marketing-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./marketing-service')>()),
  approveMarketingTemplate: vi.fn(),
  createMarketingDraft: vi.fn(),
}));

const scope = Object.freeze({
  organizationId: 'u4-org',
  branchId: 'u4-branch',
  actorId: 'u4-owner',
  timezone: 'UTC',
});
const from = new Date('2026-01-01T00:00:00.000Z');
const cutoff = new Date('2026-01-03T00:00:00.000Z');
const now = new Date('2026-01-04T00:00:00.000Z');
const scheduledAt = new Date('2026-01-05T00:00:00.000Z');
const insightId = '00000000-0000-4000-8000-000000000004';
const generateInput = Object.freeze({
  branchId: scope.branchId,
  from,
  cutoff,
  config: Object.freeze({
    minimumPairCount: 1,
    minimumSupport: 0,
    minimumConfidence: 0,
    minimumLift: 0,
    maximumProposals: 3,
  }),
});
const reviewInput = Object.freeze({ branchId: scope.branchId, insightId, recommendation: 0 });
const proposal: BundleProposal = {
  productIds: ['u4-brush', 'u4-soap'],
  productNames: ['Synthetic brush', 'Synthetic soap'],
  evidence: { basketCount: 1, pairCount: 1, support: 1, confidence: 1, lift: 1 },
  status: 'PENDING_OWNER_APPROVAL',
  approvalRequired: true,
};
const snapshot = {
  from: from.toISOString(),
  cutoff: cutoff.toISOString(),
  config: generateInput.config,
};
const insight = {
  id: insightId,
  createdAt: cutoff,
  snapshot,
  output: { recommendations: [proposal] },
};
const catalog = Object.freeze(
  proposal.productIds.map((id, index) =>
    Object.freeze({
      id,
      productName: proposal.productNames[index],
      productFamily: 'FRONT_SHOP',
      rx: false,
      otc: false,
      restricted: false,
      controlled: false,
    })
  )
);

function fixtureDb() {
  const mocks = {
    pharmacySale: { findMany: vi.fn().mockResolvedValue([]) },
    medicine: { findMany: vi.fn().mockResolvedValue(catalog) },
    restaurantStaffProfile: { findMany: vi.fn().mockResolvedValue([{ id: 'u4-profile' }]) },
    restaurantOperatorCredential: {
      findFirst: vi.fn().mockResolvedValue({
        id: 'u4-credential',
        credentialHash: 'mock-hash',
        failedAttempts: 1,
        lockedUntil: null,
      }),
      update: vi.fn().mockResolvedValue(undefined),
    },
    $queryRaw: vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>().mockResolvedValue([]),
    $executeRaw: vi.fn<(sql: Prisma.Sql) => Promise<number>>().mockResolvedValue(1),
  };
  return { mocks, db: mocks as unknown as ScopedDb };
}

beforeEach(() => vi.resetAllMocks());

describe('basket workflow input schemas', () => {
  it.each([
    { name: 'empty generation input', schema: basketGenerateInput, input: {} },
    { name: 'empty review input', schema: basketReviewInput, input: {} },
    {
      name: 'null PIN',
      schema: basketReviewInput,
      input: { ...reviewInput, decision: 'REJECT', pinCredential: null },
    },
    {
      name: 'null schedule',
      schema: basketReviewInput,
      input: { ...reviewInput, decision: 'REJECT', scheduledAt: null },
    },
    {
      name: 'edit decision',
      schema: basketReviewInput,
      input: { ...reviewInput, decision: 'EDIT' },
    },
    {
      name: 'out-of-range recommendation',
      schema: basketReviewInput,
      input: { ...reviewInput, decision: 'REJECT', recommendation: 3 },
    },
  ])('rejects $name', ({ schema, input }) => {
    const before = JSON.stringify(input);
    expect(schema.safeParse(Object.freeze(input)).success).toBe(false);
    expect(JSON.stringify(input)).toBe(before);
  });
});

describe('generateBasketInsights', () => {
  it.each([
    { name: 'no receipts', receipts: [], count: 0 },
    { name: 'an empty basket', receipts: [{ id: 'u4-sale', lines: [] }], count: 0 },
    {
      name: 'a pair with no price fields',
      receipts: [
        { id: 'u4-sale', lines: proposal.productIds.map((medicineId) => ({ medicineId })) },
      ],
      count: 1,
    },
    {
      name: 'a pair with near-limit paisa amounts',
      receipts: [
        {
          id: 'u4-sale',
          lines: [
            { medicineId: 'u4-brush', grossMinor: Number.MAX_SAFE_INTEGER - 1 },
            { medicineId: 'u4-soap', grossMinor: Number.MAX_SAFE_INTEGER },
          ],
        },
      ],
      count: 1,
    },
  ])('stores READY evidence for $name without changing inputs', async ({ receipts, count }) => {
    const { db, mocks } = fixtureDb();
    const before = JSON.stringify({ receipts, catalog, scope, generateInput });
    for (const receipt of receipts) {
      receipt.lines.forEach(Object.freeze);
      Object.freeze(receipt.lines);
      Object.freeze(receipt);
    }
    mocks.pharmacySale.findMany.mockResolvedValue(Object.freeze(receipts));

    const result = await generateBasketInsights(db, scope, generateInput);

    expect(result.count).toBe(count);
    expect(mocks.pharmacySale.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'COMPLETED',
        receiptNumber: { not: null },
        completedAt: { gte: from, lt: cutoff },
      },
      select: { id: true, lines: { select: { medicineId: true } } },
      orderBy: { id: 'asc' },
      take: 5001,
    });
    expect(mocks.medicine.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId: scope.organizationId,
          saleable: true,
          id: { in: count ? proposal.productIds : [] },
        },
      })
    );
    const output = { recommendations: count ? [proposal] : [] };
    const hash = createHash('sha256').update(JSON.stringify({ snapshot, output })).digest('hex');
    expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
    const [insert] = mocks.$executeRaw.mock.calls[0];
    expect(insert.sql).toContain("'READY'");
    expect(insert.values).toEqual([
      result.id,
      scope.organizationId,
      scope.branchId,
      scope.actorId,
      hash,
      'DETERMINISTIC_BASKET',
      JSON.stringify(snapshot),
      JSON.stringify(output),
    ]);
    expect(JSON.stringify({ receipts, catalog, scope, generateInput })).toBe(before);
  });

  // Completed receipts still count fully returned lines as positive bundle evidence.
  it.fails(
    'does not propose a bundle from a basket containing only fully returned lines',
    async () => {
      const { db, mocks } = fixtureDb();
      const lines = proposal.productIds.map((medicineId) => ({
        medicineId,
        canonicalUnits: 1,
        returnLines: [{ canonicalUnits: 1 }],
      }));
      mocks.pharmacySale.findMany.mockImplementation(async ({ select }) => [
        {
          id: 'u4-returned-sale',
          lines: lines.map((line) =>
            Object.fromEntries(Object.entries(line).filter(([key]) => select.lines.select[key]))
          ),
        },
      ]);

      const result = await generateBasketInsights(db, scope, generateInput);

      expect(result.count).toBe(0);
    }
  );

  it.each([
    {
      name: 'a scope mismatch',
      input: { ...generateInput, branchId: 'u4-other' },
      receiptCount: 0,
      error: 'Branch mismatch.',
    },
    {
      name: 'a zero-day window',
      input: { ...generateInput, cutoff: from },
      receiptCount: 0,
      error: 'Use a completed period of one to ninety days.',
    },
    {
      name: 'more than 5000 receipts',
      input: generateInput,
      receiptCount: 5001,
      error: 'Narrow the period to at most 5000 receipts.',
    },
  ])('refuses $name before recording evidence', async ({ input, receiptCount, error }) => {
    const { db, mocks } = fixtureDb();
    mocks.pharmacySale.findMany.mockResolvedValue(
      Array.from({ length: receiptCount }, (_, i) => ({ id: `u4-sale-${i}`, lines: [] }))
    );
    await expect(generateBasketInsights(db, scope, Object.freeze(input))).rejects.toThrow(error);
    expect(mocks.pharmacySale.findMany).toHaveBeenCalledTimes(receiptCount ? 1 : 0);
    expect(mocks.medicine.findMany).not.toHaveBeenCalled();
    expect(mocks.$executeRaw).not.toHaveBeenCalled();
  });
});

describe('listBasketInsights', () => {
  const rejected = Object.freeze({
    insightId,
    recommendation: 0,
    decision: 'REJECT',
    settings: null,
    campaignId: null,
    createdAt: now,
  });
  it.each([
    { name: 'no history', insights: [], reviews: [] },
    { name: 'pending history', insights: [insight], reviews: [] },
    { name: 'resolved history with nullable fields', insights: [insight], reviews: [rejected] },
  ])('returns $name without changing inputs', async ({ insights, reviews }) => {
    const { db, mocks } = fixtureDb();
    const before = JSON.stringify({ scope, insights, reviews });
    mocks.$queryRaw
      .mockResolvedValueOnce(Object.freeze(insights) as unknown as unknown[])
      .mockResolvedValueOnce(Object.freeze(reviews) as unknown as unknown[]);

    await expect(listBasketInsights(db, scope)).resolves.toEqual({ insights, reviews });
    expect(mocks.$queryRaw).toHaveBeenCalledTimes(insights.length ? 2 : 1);
    const [[read], [readReviews] = []] = mocks.$queryRaw.mock.calls;
    expect(read.values).toEqual([scope.organizationId, scope.branchId, 'DETERMINISTIC_BASKET']);
    if (insights.length)
      expect(readReviews?.values).toEqual([scope.organizationId, scope.branchId, insightId]);
    expect(mocks.$executeRaw).not.toHaveBeenCalled();
    expect(JSON.stringify({ scope, insights, reviews })).toBe(before);
  });
});

describe('reviewBasketInsight', () => {
  const approve = {
    ...reviewInput,
    decision: 'APPROVE',
    pinCredential: '0000',
    scheduledAt,
  } as const;
  const reject = {
    ...reviewInput,
    decision: 'REJECT',
    pinCredential: undefined,
    scheduledAt: undefined,
  } as const;
  const approvedReview = {
    decision: 'APPROVE',
    settings: { scheduledAt: scheduledAt.toISOString() },
    campaignId: 'u4-draft',
  };
  const rejectedReview = { decision: 'REJECT', settings: null, campaignId: null };

  it.each([
    { input: approve, campaignId: 'u4-draft' },
    { input: reject, campaignId: null },
  ])('moves a pending proposal to $input.decision exactly once', async ({ input, campaignId }) => {
    const { db, mocks } = fixtureDb();
    const before = JSON.stringify({ scope, insight, input, now });
    mocks.$queryRaw.mockResolvedValueOnce([insight]).mockResolvedValueOnce([]);
    vi.mocked(verifyApprovalSecret).mockResolvedValue('PIN');
    vi.mocked(approveMarketingTemplate).mockResolvedValue({ id: 'u4-template' } as Awaited<
      ReturnType<typeof approveMarketingTemplate>
    >);
    vi.mocked(createMarketingDraft).mockResolvedValue({
      id: 'u4-draft',
      name: 'Synthetic draft',
    } as Awaited<ReturnType<typeof createMarketingDraft>>);

    await expect(reviewBasketInsight(db, scope, Object.freeze(input), now)).resolves.toEqual({
      campaignId,
      replay: false,
    });

    expect(mocks.$executeRaw).toHaveBeenCalledTimes(1);
    const [insert] = mocks.$executeRaw.mock.calls[0];
    expect(insert.sql).toContain('INSERT INTO pharmacy_growth_reviews');
    expect(insert.values.slice(1, 7)).toEqual([
      scope.organizationId,
      scope.branchId,
      insightId,
      0,
      input.decision,
      scope.actorId,
    ]);
    if (campaignId) {
      expect(verifyApprovalSecret).toHaveBeenCalledOnce();
      expect(approveMarketingTemplate).toHaveBeenCalledWith(
        db,
        scope,
        expect.objectContaining({ featuredMedicineIds: proposal.productIds, reviewed: true }),
        now
      );
      expect(createMarketingDraft).toHaveBeenCalledExactlyOnceWith(
        db,
        scope,
        expect.objectContaining({ templateId: 'u4-template', scheduledAt })
      );
      expect(mocks.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'u4-credential' },
        data: { failedAttempts: 0, lockedUntil: null },
      });
      expect(JSON.parse(insert.values[7] as string)).toEqual({
        staffProfileId: 'u4-profile',
        ownerPinReauthenticatedAt: now.toISOString(),
        name: 'Synthetic draft',
        templateId: 'u4-template',
        scheduledAt: scheduledAt.toISOString(),
      });
    } else {
      expect(insert.values[7]).toBeNull();
      expect(verifyApprovalSecret).not.toHaveBeenCalled();
      expect(approveMarketingTemplate).not.toHaveBeenCalled();
      expect(createMarketingDraft).not.toHaveBeenCalled();
    }
    expect(insert.values[8]).toBe(campaignId);
    expect(JSON.stringify({ scope, insight, input, now })).toBe(before);
  });

  it.each([
    { input: approve, prior: approvedReview },
    { input: reject, prior: rejectedReview },
  ])('replays $input.decision without any new writes', async ({ input, prior }) => {
    const { db, mocks } = fixtureDb();
    mocks.$queryRaw.mockResolvedValueOnce([insight]).mockResolvedValueOnce([prior]);
    await expect(reviewBasketInsight(db, scope, input, now)).resolves.toEqual({
      campaignId: prior.campaignId,
      replay: true,
    });
    expect(verifyApprovalSecret).not.toHaveBeenCalled();
    expect(createMarketingDraft).not.toHaveBeenCalled();
    expect(mocks.$executeRaw).not.toHaveBeenCalled();
  });

  const conflict = 'Bundle proposal already resolved with different settings.';
  const missing = 'Bundle proposal not found in this branch.';
  const scheduleError = 'Provide a future schedule and regenerate proposals older than seven days.';
  it.each([
    {
      name: 'approve a rejected proposal',
      input: approve,
      prior: [rejectedReview],
      error: conflict,
    },
    {
      name: 'reject an approved proposal',
      input: reject,
      prior: [approvedReview],
      error: conflict,
    },
    {
      name: 'reschedule an approved proposal',
      input: { ...approve, scheduledAt: new Date('2026-01-06') },
      prior: [approvedReview],
      error: conflict,
    },
    {
      name: 'approve an unscoped proposal',
      input: { ...approve, branchId: 'u4-other' },
      error: 'Branch mismatch.',
      reads: 0,
    },
    {
      name: 'approve when no ready insight was found',
      input: approve,
      rows: [],
      error: missing,
      reads: 1,
    },
    {
      name: 'approve a missing recommendation',
      input: { ...approve, recommendation: 1 },
      error: missing,
      reads: 1,
    },
    {
      name: 'approve without a schedule',
      input: { ...approve, scheduledAt: undefined },
      error: scheduleError,
    },
    {
      name: 'approve with a past schedule',
      input: { ...approve, scheduledAt: cutoff },
      error: scheduleError,
    },
    {
      name: 'approve an insight older than seven days',
      input: approve,
      rows: [{ ...insight, createdAt: new Date('2025-12-25') }],
      error: scheduleError,
    },
    {
      name: 'approve a no-longer-eligible pair',
      input: approve,
      current: [{ id: 'u4-brush' }],
      error: 'Bundle products are no longer eligible. Regenerate proposals.',
    },
  ])(
    'refuses to $name without any writes',
    async ({ input, prior = [], rows = [insight], current = catalog, error, reads = 2 }) => {
      const { db, mocks } = fixtureDb();
      mocks.$queryRaw.mockResolvedValueOnce(rows).mockResolvedValueOnce(prior);
      mocks.medicine.findMany.mockResolvedValue(current);
      await expect(reviewBasketInsight(db, scope, Object.freeze(input), now)).rejects.toThrow(
        error
      );
      expect(mocks.$queryRaw).toHaveBeenCalledTimes(reads);
      expect(verifyApprovalSecret).not.toHaveBeenCalled();
      expect(approveMarketingTemplate).not.toHaveBeenCalled();
      expect(createMarketingDraft).not.toHaveBeenCalled();
      expect(mocks.$executeRaw).not.toHaveBeenCalled();
    }
  );

  it.each([
    { name: 'missing PIN', pinCredential: undefined, attempted: false },
    { name: 'incorrect PIN', pinCredential: '0000', attempted: true },
  ])('leaves the proposal pending with a $name', async ({ pinCredential, attempted }) => {
    const { db, mocks } = fixtureDb();
    mocks.$queryRaw.mockResolvedValueOnce([insight]).mockResolvedValueOnce([]);
    vi.mocked(verifyApprovalSecret).mockResolvedValue(null);
    await expect(
      reviewBasketInsight(db, scope, { ...approve, pinCredential }, now)
    ).resolves.toEqual({
      blocked: 'Enter your current owner PIN. Repeated failures lock the PIN for fifteen minutes.',
    });
    expect(verifyApprovalSecret).toHaveBeenCalledTimes(attempted ? 1 : 0);
    if (attempted) {
      expect(mocks.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: 'u4-credential' },
        data: { failedAttempts: 2, lockedUntil: null },
      });
    } else expect(mocks.restaurantOperatorCredential.update).not.toHaveBeenCalled();
    expect(approveMarketingTemplate).not.toHaveBeenCalled();
    expect(createMarketingDraft).not.toHaveBeenCalled();
    expect(mocks.$executeRaw).not.toHaveBeenCalled();
  });
});
