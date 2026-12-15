import { createHash } from 'node:crypto';
import { hashSync } from 'bcryptjs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import { verifyApprovalSecret } from '@/lib/approval-authenticator';
import { ApprovalPinChangeRequired } from '@/lib/pharmacy/approval-pin-change-required';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  basketGenerateInput,
  basketReviewInput,
  generateBasketInsights,
  listBasketInsights,
  reviewBasketInsight,
} from './basket-workflow';
import { approveMarketingTemplate, createMarketingDraft } from './marketing-service';

vi.mock('@/lib/approval-authenticator', { spy: true });
vi.mock('./marketing-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./marketing-service')>()),
  approveMarketingTemplate: vi.fn(),
  createMarketingDraft: vi.fn(),
}));

const scope = {
  organizationId: 'synthetic-org',
  branchId: 'synthetic-branch',
  actorId: 'synthetic-owner',
  timezone: 'UTC',
};
const now = new Date('2026-10-07T00:00:00.000Z');
const day = 86_400_000;
const insightId = '3ecb40d7-1875-42e6-a85d-9abc11190564';
const productIds = ['cloth', 'soap'];
const config = {
  minimumPairCount: 1,
  minimumSupport: 0,
  minimumConfidence: 0,
  minimumLift: 0,
  maximumProposals: 3,
};
const generate = { branchId: scope.branchId, from: new Date(+now - day), cutoff: now, config };
const reject = {
  branchId: scope.branchId,
  insightId,
  recommendation: 0,
  decision: 'REJECT' as const,
};
const approve = {
  ...reject,
  decision: 'APPROVE' as const,
  scheduledAt: new Date(+now + 1),
  pinCredential: '1122',
};
const insight = { id: insightId, output: { recommendations: [{ productIds }] }, createdAt: now };
const credential = {
  id: 'credential',
  credentialHash: hashSync(approve.pinCredential, 4),
  approvalPinMustChange: false,
  deviceId: null,
  failedAttempts: 0,
  lockedUntil: null,
};
const blocked = {
  blocked: 'Enter your current owner PIN. Repeated failures lock the PIN for fifteen minutes.',
};

function parsedJson(value: unknown): unknown {
  if (typeof value !== 'string') throw new TypeError('Expected a serialized SQL JSON argument');
  return JSON.parse(value);
}

function database() {
  const mock = {
    organization: { findFirst: vi.fn().mockResolvedValue({ requireApprovalAuthenticator: false }) },
    auditLog: { create: vi.fn() },
    pharmacySale: { findMany: vi.fn().mockResolvedValue([]) },
    medicine: { findMany: vi.fn().mockResolvedValue(productIds.map((id) => ({ id }))) },
    restaurantStaffProfile: { findMany: vi.fn().mockResolvedValue([{ id: 'staff' }]) },
    restaurantOperatorCredential: {
      findFirst: vi.fn().mockResolvedValue(credential),
      update: vi.fn().mockResolvedValue(undefined),
    },
    $queryRaw: vi.fn<(sql: Prisma.Sql) => Promise<unknown[]>>().mockResolvedValue([]),
    $executeRaw: vi.fn<(sql: Prisma.Sql) => Promise<number>>().mockResolvedValue(1),
  };
  return { mock, db: mock as unknown as ScopedDb };
}

function reviewDatabase(row = insight, prior: unknown[] = []) {
  const fixture = database();
  fixture.mock.$queryRaw.mockResolvedValueOnce([row]).mockResolvedValueOnce(prior);
  return fixture;
}

const verify = vi.mocked(verifyApprovalSecret);
const template = vi.mocked(approveMarketingTemplate);
const draft = vi.mocked(createMarketingDraft);

beforeEach(() => {
  vi.resetAllMocks();
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(now);
});
afterEach(() => vi.useRealTimers());

describe('basket workflow input bounds', () => {
  it('accepts min/max thresholds, branch lengths, proposal indices and PIN lengths', () => {
    expect(basketGenerateInput.parse({ ...generate, branchId: 'x' })).toMatchObject({ config });
    expect(
      basketGenerateInput.parse({
        ...generate,
        branchId: 'x'.repeat(128),
        config: { ...config, minimumSupport: 1, minimumConfidence: 1, maximumProposals: 1 },
      })
    ).toMatchObject({ config: { minimumSupport: 1, minimumConfidence: 1, maximumProposals: 1 } });
    expect(
      basketReviewInput.parse({ ...reject, branchId: 'x', pinCredential: '0000' })
    ).toMatchObject({
      recommendation: 0,
      pinCredential: '0000',
    });
    expect(
      basketReviewInput.parse({
        ...approve,
        branchId: 'x'.repeat(128),
        recommendation: 2,
        pinCredential: '00000000',
      })
    ).toMatchObject({ recommendation: 2, pinCredential: '00000000' });
  });

  it.each([
    ['minimumPairCount', -1],
    ['minimumPairCount', 0],
    ['minimumPairCount', 1.5],
    ['minimumSupport', -0.01],
    ['minimumSupport', 1.01],
    ['minimumConfidence', -0.01],
    ['minimumConfidence', 1.01],
    ['minimumLift', -0.01],
    ['minimumLift', Infinity],
    ['maximumProposals', -1],
    ['maximumProposals', 0],
    ['maximumProposals', 4],
    ['maximumProposals', 2.5],
    ['unknown', 1],
  ])('refuses config %s=%s', (key, value) => {
    expect(
      basketGenerateInput.safeParse({ ...generate, config: { ...config, [key]: value } }).success
    ).toBe(false);
  });

  it.each([
    { branchId: '' },
    { branchId: 'x'.repeat(129) },
    { from: new Date(NaN) },
    { cutoff: '2026-10-07' },
    { extra: true },
  ])('refuses malformed generation input %j', (changes) => {
    expect(basketGenerateInput.safeParse({ ...generate, ...changes }).success).toBe(false);
  });

  it.each([
    { branchId: '' },
    { branchId: 'x'.repeat(129) },
    { insightId: '' },
    { insightId: 'not-a-uuid' },
    { recommendation: -1 },
    { recommendation: 3 },
    { recommendation: 0.5 },
    { decision: 'EDIT' },
    { pinCredential: '' },
    { pinCredential: '123' },
    { pinCredential: '123456789' },
    { pinCredential: '12ab' },
    { scheduledAt: new Date(NaN) },
    { extra: true },
  ])('refuses malformed review input %j', (changes) => {
    expect(basketReviewInput.safeParse({ ...reject, ...changes }).success).toBe(false);
  });
});

describe('generateBasketInsights', () => {
  it('reads only scoped completed receipts in [from, cutoff) and persists full-precision aggregate evidence', async () => {
    const { mock, db } = database();
    mock.pharmacySale.findMany.mockResolvedValue([
      {
        id: 'one',
        lines: [{ medicineId: 'cloth' }, { medicineId: 'cloth' }, { medicineId: 'soap' }],
      },
      { id: 'two', lines: [{ medicineId: 'cloth' }] },
      { id: 'three', lines: [{ medicineId: 'soap' }] },
    ]);
    mock.medicine.findMany.mockResolvedValue(
      productIds.map((id) => ({
        id,
        productName: id,
        productFamily: 'FRONT_SHOP',
        rx: false,
        otc: false,
        restricted: false,
        controlled: false,
      }))
    );

    const result = await generateBasketInsights(db, scope, generate);
    expect(result.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.count).toBe(1);
    expect(mock.pharmacySale.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        status: 'COMPLETED',
        receiptNumber: { not: null },
        completedAt: { gte: generate.from, lt: generate.cutoff },
      },
      select: { id: true, lines: { select: { medicineId: true } } },
      orderBy: { id: 'asc' },
      take: 5001,
    });
    expect(mock.medicine.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: scope.organizationId, id: { in: productIds }, saleable: true },
      select: {
        id: true,
        productName: true,
        productFamily: true,
        rx: true,
        otc: true,
        restricted: true,
        controlled: true,
      },
    });
    const [id, org, branch, actor, hash, source, snapshot, output] =
      mock.$executeRaw.mock.calls[0][0].values;
    expect([id, org, branch, actor]).toEqual([
      result.id,
      scope.organizationId,
      scope.branchId,
      scope.actorId,
    ]);
    expect(source).toBe('DETERMINISTIC_BASKET');
    expect(parsedJson(snapshot)).toEqual({
      from: generate.from.toISOString(),
      cutoff: generate.cutoff.toISOString(),
      config,
    });
    expect(parsedJson(output)).toMatchObject({
      recommendations: [
        {
          productIds,
          evidence: { basketCount: 3, pairCount: 1, support: 1 / 3, confidence: 0.5, lift: 0.75 },
          approvalRequired: true,
        },
      ],
    });
    expect(hash).toBe(
      createHash('sha256').update(`{"snapshot":${snapshot},"output":${output}}`).digest('hex')
    );
  });

  it.each([0, 5000])(
    'saves an empty result for %i receipts without eligible pairs',
    async (count) => {
      const { mock, db } = database();
      mock.pharmacySale.findMany.mockResolvedValue(
        Array.from({ length: count }, (_, id) => ({ id: String(id), lines: [] }))
      );
      mock.medicine.findMany.mockResolvedValue([]);
      await expect(generateBasketInsights(db, scope, generate)).resolves.toMatchObject({
        count: 0,
      });
      expect(parsedJson(mock.$executeRaw.mock.calls[0][0].values[7])).toEqual({
        recommendations: [],
      });
    }
  );

  it('rejects the 5001st receipt before loading products or saving', async () => {
    const { mock, db } = database();
    mock.pharmacySale.findMany.mockResolvedValue(Array.from({ length: 5001 }));
    await expect(generateBasketInsights(db, scope, generate)).rejects.toThrow(
      'at most 5000 receipts'
    );
    expect(mock.medicine.findMany).not.toHaveBeenCalled();
    expect(mock.$executeRaw).not.toHaveBeenCalled();
  });

  it('refuses a different branch before reading', async () => {
    const { mock, db } = database();
    await expect(
      generateBasketInsights(db, scope, { ...generate, branchId: 'other-branch' })
    ).rejects.toThrow('Branch mismatch.');
    expect(mock.pharmacySale.findMany).not.toHaveBeenCalled();
  });

  it.each([0, -1, day - 1, 90 * day + 1])('rejects a duration of %i ms', async (duration) => {
    const { mock, db } = database();
    await expect(
      generateBasketInsights(db, scope, { ...generate, from: new Date(+now - duration) })
    ).rejects.toThrow('one to ninety days');
    expect(mock.pharmacySale.findMany).not.toHaveBeenCalled();
  });

  it('rejects a cutoff one millisecond in the future', async () => {
    const { mock, db } = database();
    await expect(
      generateBasketInsights(db, scope, { ...generate, cutoff: new Date(+now + 1) })
    ).rejects.toThrow('one to ninety days');
    expect(mock.pharmacySale.findMany).not.toHaveBeenCalled();
  });

  it.each([
    { from: new Date(+now - 90 * day), cutoff: now, timezone: 'UTC' },
    {
      from: new Date('2026-03-08T05:00:00Z'),
      cutoff: new Date('2026-03-09T04:00:00Z'),
      timezone: 'America/New_York',
    },
  ])(
    'accepts the 90-day maximum and a 23-hour local calendar day (%j)',
    async ({ from, cutoff, timezone }) => {
      const { db } = database();
      await expect(
        generateBasketInsights(db, { ...scope, timezone }, { ...generate, from, cutoff })
      ).resolves.toMatchObject({ count: 0 });
    }
  );
});

describe('listBasketInsights', () => {
  it('does not query reviews when there are no insights in scope', async () => {
    const { db, mock } = database();
    await expect(listBasketInsights(db, scope)).resolves.toEqual({ insights: [], reviews: [] });
    expect(mock.$queryRaw).toHaveBeenCalledTimes(1);
  });

  it('restricts history and reviews to the organization, branch and returned insight ids', async () => {
    const { db, mock } = database();
    const reviews = [{ insightId, recommendation: 0, decision: 'REJECT' }];
    mock.$queryRaw.mockResolvedValueOnce([insight]).mockResolvedValueOnce(reviews);
    await expect(listBasketInsights(db, scope)).resolves.toEqual({ insights: [insight], reviews });
    const [history, decisions] = mock.$queryRaw.mock.calls.map(([sql]) => sql);
    expect(history.values).toEqual([scope.organizationId, scope.branchId, 'DETERMINISTIC_BASKET']);
    expect(history.sql).toContain('ORDER BY "createdAt" DESC,id DESC LIMIT 20');
    expect(decisions.values).toEqual([scope.organizationId, scope.branchId, insightId]);
    expect(decisions.sql).toContain('"insightId" IN (?)');
  });
});

describe('reviewBasketInsight', () => {
  it('refuses a mismatched input branch before reading', async () => {
    const { db, mock } = database();
    await expect(
      reviewBasketInsight(db, scope, { ...reject, branchId: 'other' }, now)
    ).rejects.toThrow('Branch mismatch.');
    expect(mock.$queryRaw).not.toHaveBeenCalled();
  });

  it.each([0, 2])('refuses a missing proposal at index %i', async (recommendation) => {
    const { db, mock } = database();
    if (recommendation === 2) mock.$queryRaw.mockResolvedValueOnce([insight]);
    await expect(
      reviewBasketInsight(db, scope, { ...reject, recommendation }, now)
    ).rejects.toThrow('Bundle proposal not found in this branch.');
    expect(mock.$queryRaw.mock.calls[0][0].values).toEqual([
      scope.organizationId,
      scope.branchId,
      insightId,
      'DETERMINISTIC_BASKET',
    ]);
    expect(mock.$executeRaw).not.toHaveBeenCalled();
  });

  it('records a rejection without requesting product eligibility, a PIN or a draft', async () => {
    const { db, mock } = reviewDatabase();
    await expect(reviewBasketInsight(db, scope, reject, now)).resolves.toEqual({
      campaignId: null,
      replay: false,
    });
    expect(mock.$executeRaw.mock.calls[0][0].values.slice(1)).toEqual([
      scope.organizationId,
      scope.branchId,
      insightId,
      0,
      'REJECT',
      scope.actorId,
      null,
      null,
    ]);
    expect(mock.medicine.findMany).not.toHaveBeenCalled();
    expect(verify).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
  });

  it.each([
    { input: reject, prior: { decision: 'REJECT', campaignId: null, settings: null } },
    {
      input: approve,
      prior: {
        decision: 'APPROVE',
        campaignId: 'campaign',
        settings: { scheduledAt: approve.scheduledAt.toISOString() },
      },
    },
  ])(
    'returns the prior result without new work on $prior.decision replay',
    async ({ input, prior }) => {
      const { db, mock } = reviewDatabase(insight, [prior]);
      await expect(reviewBasketInsight(db, scope, input, now)).resolves.toEqual({
        campaignId: prior.campaignId,
        replay: true,
      });
      expect(mock.$executeRaw).not.toHaveBeenCalled();
      expect(mock.medicine.findMany).not.toHaveBeenCalled();
      expect(verify).not.toHaveBeenCalled();
    }
  );

  it.each([
    { decision: 'REJECT', campaignId: null, settings: null },
    { decision: 'APPROVE', campaignId: 'campaign', settings: { scheduledAt: now.toISOString() } },
  ])('refuses to overwrite a different prior outcome (%j)', async (prior) => {
    const { db, mock } = reviewDatabase(insight, [prior]);
    await expect(reviewBasketInsight(db, scope, approve, now)).rejects.toThrow(
      'already resolved with different settings'
    );
    expect(mock.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    { scheduledAt: undefined, createdAt: now },
    { scheduledAt: now, createdAt: now },
    { scheduledAt: new Date(+now - 1), createdAt: now },
    { scheduledAt: approve.scheduledAt, createdAt: new Date(+now - 7 * day - 1) },
  ])(
    'refuses missing schedules, schedules at or before review, and stale proposals (%j)',
    async ({ scheduledAt, createdAt }) => {
      const { db, mock } = reviewDatabase({ ...insight, createdAt });
      await expect(
        reviewBasketInsight(db, scope, { ...approve, scheduledAt }, now)
      ).rejects.toThrow('Provide a future schedule');
      expect(mock.medicine.findMany).not.toHaveBeenCalled();
      expect(mock.$executeRaw).not.toHaveBeenCalled();
    }
  );

  it.each([0, 1])('refuses approval with only %i currently eligible products', async (count) => {
    const { db, mock } = reviewDatabase();
    mock.medicine.findMany.mockResolvedValueOnce(productIds.slice(0, count).map((id) => ({ id })));
    await expect(reviewBasketInsight(db, scope, approve, now)).rejects.toThrow(
      'Bundle products are no longer eligible.'
    );
    expect(mock.medicine.findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        id: { in: productIds },
        saleable: true,
        rx: false,
        restricted: false,
        controlled: false,
        productFamily: 'FRONT_SHOP',
      },
      select: { id: true },
    });
    expect(verify).not.toHaveBeenCalled();
    expect(mock.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    'missing PIN',
    'missing staff',
    'ambiguous staff',
    'missing credential',
    'active lock',
  ] as const)('blocks approval for %s without recording a decision', async (reason) => {
    const { db, mock } = reviewDatabase();
    const input = reason === 'missing PIN' ? { ...approve, pinCredential: undefined } : approve;
    if (reason === 'missing staff') mock.restaurantStaffProfile.findMany.mockResolvedValueOnce([]);
    if (reason === 'ambiguous staff')
      mock.restaurantStaffProfile.findMany.mockResolvedValueOnce([{ id: 'one' }, { id: 'two' }]);
    if (reason === 'missing credential')
      mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce(null);
    if (reason === 'active lock')
      mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce({
        ...credential,
        lockedUntil: new Date(+now + 1),
      });
    await expect(reviewBasketInsight(db, scope, input, now)).resolves.toEqual(blocked);
    expect(verify).not.toHaveBeenCalled();
    expect(mock.restaurantOperatorCredential.update).not.toHaveBeenCalled();
    expect(mock.$executeRaw).not.toHaveBeenCalled();
  });

  it.each([
    { failedAttempts: 0, expected: { failedAttempts: 1, lockedUntil: null } },
    {
      failedAttempts: 4,
      expected: { failedAttempts: 0, lockedUntil: new Date(+now + 15 * 60_000) },
    },
  ])(
    'returns a PIN refusal after persisting strike $failedAttempts',
    async ({ failedAttempts, expected }) => {
      const { db, mock } = reviewDatabase();
      mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce({
        ...credential,
        failedAttempts,
      });
      await expect(
        reviewBasketInsight(db, scope, { ...approve, pinCredential: '3344' }, now)
      ).resolves.toEqual(blocked);
      expect(mock.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
        where: { id: credential.id },
        data: expected,
      });
      expect(mock.$executeRaw).not.toHaveBeenCalled();
      expect(template).not.toHaveBeenCalled();
    }
  );

  it('refuses a device-bound PIN even if the credential lookup returns it', async () => {
    const { db, mock } = reviewDatabase();
    mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce({
      ...credential,
      deviceId: 'terminal',
    });
    await expect(reviewBasketInsight(db, scope, approve, now)).resolves.toEqual(blocked);
    expect(verify).toHaveBeenCalledExactlyOnceWith(
      db,
      expect.objectContaining({
        deviceBound: true,
        approvalPinMustChange: false,
      })
    );
    expect(mock.auditLog.create).not.toHaveBeenCalled();
    expect(mock.$executeRaw).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
  });

  it('requires a flagged owner to change a valid PIN without charging a failed attempt', async () => {
    const { db, mock } = reviewDatabase();
    mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce({
      ...credential,
      approvalPinMustChange: true,
    });
    await expect(reviewBasketInsight(db, scope, approve, now)).rejects.toBeInstanceOf(
      ApprovalPinChangeRequired
    );
    expect(mock.restaurantOperatorCredential.update).not.toHaveBeenCalled();
    expect(mock.auditLog.create).not.toHaveBeenCalled();
    expect(mock.$executeRaw).not.toHaveBeenCalled();
    expect(draft).not.toHaveBeenCalled();
  });

  it('approves exactly at the seven-day age and lock-expiry boundaries and stores proof, not the PIN', async () => {
    const { db, mock } = reviewDatabase({ ...insight, createdAt: new Date(+now - 7 * day) });
    mock.restaurantOperatorCredential.findFirst.mockResolvedValueOnce({
      ...credential,
      lockedUntil: now,
    });
    template.mockResolvedValueOnce({ id: 'template' } as Awaited<
      ReturnType<typeof approveMarketingTemplate>
    >);
    draft.mockResolvedValueOnce({ id: 'draft', name: 'Basket bundle retail offer' } as Awaited<
      ReturnType<typeof createMarketingDraft>
    >);
    await expect(reviewBasketInsight(db, scope, approve, now)).resolves.toEqual({
      campaignId: 'draft',
      replay: false,
    });
    expect(mock.restaurantStaffProfile.findMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: scope.organizationId, userId: scope.actorId, status: 'ACTIVE' },
      select: { id: true },
      take: 2,
    });
    expect(mock.restaurantOperatorCredential.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        staffProfileId: 'staff',
        type: 'PIN',
        revokedAt: null,
        deviceId: null,
      },
    });
    expect(verify).toHaveBeenCalledExactlyOnceWith(db, {
      organizationId: scope.organizationId,
      approverUserId: scope.actorId,
      credentialHash: credential.credentialHash,
      approvalPinMustChange: false,
      deviceBound: false,
      secret: approve.pinCredential,
      action: 'pharmacy.marketing.basketInsightReview',
      approverRight: 'OWNER',
      requestedById: scope.actorId,
      now,
    });
    expect(mock.restaurantOperatorCredential.update).toHaveBeenCalledExactlyOnceWith({
      where: { id: credential.id },
      data: { failedAttempts: 0, lockedUntil: null },
    });
    expect(mock.auditLog.create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        actorId: scope.actorId,
        action: 'pharmacy.marketing.basketInsightReview',
        metadata: expect.objectContaining({ approvalMethod: 'PIN' }),
      }),
    });
    expect(template).toHaveBeenCalledWith(
      db,
      scope,
      expect.objectContaining({ reviewed: true, featuredMedicineIds: productIds }),
      now
    );
    expect(draft).toHaveBeenCalledWith(
      db,
      scope,
      expect.objectContaining({
        templateId: 'template',
        scheduledAt: approve.scheduledAt,
        promotesRegulatedItem: false,
        frequencyCap: { max: 1, windowDays: 7 },
        quietHours: { startHour: 22, endHour: 8 },
      })
    );
    const values = mock.$executeRaw.mock.calls[0][0].values;
    expect(values.slice(1, 7)).toEqual([
      scope.organizationId,
      scope.branchId,
      insightId,
      0,
      'APPROVE',
      scope.actorId,
    ]);
    expect(parsedJson(values[7])).toEqual({
      staffProfileId: 'staff',
      ownerPinReauthenticatedAt: now.toISOString(),
      name: 'Basket bundle retail offer',
      templateId: 'template',
      scheduledAt: approve.scheduledAt.toISOString(),
    });
    expect(values[8]).toBe('draft');
  });
});
