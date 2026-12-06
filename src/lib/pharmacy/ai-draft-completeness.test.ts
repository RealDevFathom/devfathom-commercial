import { beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({ route: vi.fn(), tenantDb: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/ai/router', () => ({ routeAI: mocks.route }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ createTenantDb: mocks.tenantDb }));
import { draftMarketingCopy, isUsableAiDraft } from './marketing-assistance';
import { draftReviewReply } from './review-reply-drafts';
import { templateReviewReply } from './business-profile-health';

const context = { organizationId: 'org-a', branchId: 'branch-a' };
const reviewContext = { ...context, aiEnabled: true };
const GOOD_COPY = 'Welcome to our store. Reply STOP to opt out.';
const GOOD_REPLY = 'Thank you for the kind words. We are glad you stopped by.';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.tenantDb.mockReturnValue({
    medicine: { findMany: vi.fn().mockResolvedValue([]) },
    medicineAlias: { findMany: vi.fn().mockResolvedValue([]) },
    ingredient: { findMany: vi.fn().mockResolvedValue([]) },
  });
});

describe('review reply drafts cut off by the token cap', () => {
  it.each([
    ['finish reason length', { text: 'Thank you for the feedback.', finishReason: 'length' }],
    ['mid-word cut', { text: 'Th', finishReason: 'stop' }],
    [
      'mid-sentence cut',
      { text: 'We are sorry. We will look into your conc', finishReason: 'stop' },
    ],
  ])('falls back to the template on %s', async (_name, response) => {
    mocks.route.mockResolvedValue(response);
    const result = await draftReviewReply({ rating: 2, tone: 'FORMAL' }, reviewContext);
    expect(result.source).toBe('TEMPLATE');
    expect(result.body).toBe(templateReviewReply({ rating: 2, tone: 'FORMAL' }));
  });

  it('keeps a complete reply and gives the model headroom and a sentence limit', async () => {
    mocks.route.mockResolvedValue({ text: GOOD_REPLY, finishReason: 'stop' });
    const result = await draftReviewReply({ rating: 5, tone: 'FRIENDLY' }, reviewContext);
    expect(result.source).toBe('AI');
    const args = mocks.route.mock.calls[0][0];
    expect(args.maxOutputTokens).toBeGreaterThanOrEqual(500);
    expect(args.system).toMatch(/at most three short sentences/i);
  });

  it('rejects a reply that carries a bracketed placeholder', async () => {
    mocks.route.mockResolvedValue({ text: 'Thank you from [Store Name].', finishReason: 'stop' });
    const result = await draftReviewReply({ rating: 5, tone: 'FRIENDLY' }, reviewContext);
    expect(result.source).toBe('TEMPLATE');
  });
});

describe('marketing copy completeness', () => {
  it.each([
    ['finish reason length', { text: GOOD_COPY, finishReason: 'length' }],
    [
      'cut off mid-word',
      { text: 'Welcome to our store. Reply STOP to opt o', finishReason: 'stop' },
    ],
    [
      'unfilled placeholder',
      { text: 'Welcome to [Store Name]. Reply STOP to opt out.', finishReason: 'stop' },
    ],
    [
      'approval instruction in the body',
      { text: `${GOOD_COPY} Human approval required before sending.`, finishReason: 'stop' },
    ],
  ])('is unavailable on %s', async (_name, response) => {
    mocks.route.mockResolvedValue(response);
    expect(await draftMarketingCopy({ occasion: 'WELCOME', tone: 'FRIENDLY' }, context)).toEqual({
      available: false,
      body: null,
      approved: false,
    });
  });

  it('accepts a finished draft and no longer asks the model to mention approval', async () => {
    mocks.route.mockResolvedValue({ text: GOOD_COPY, finishReason: 'stop' });
    expect(
      await draftMarketingCopy({ occasion: 'WELCOME', tone: 'FRIENDLY' }, context)
    ).toMatchObject({ available: true, body: GOOD_COPY });
    const args = mocks.route.mock.calls[0][0];
    expect(args.system).not.toMatch(/approval/i);
    expect(args.maxOutputTokens).toBeGreaterThanOrEqual(500);
  });
});

describe('isUsableAiDraft', () => {
  it('accepts Urdu sentence endings and rejects other unfinished text', () => {
    expect(isUsableAiDraft('STOP لکھ کر جواب دیں۔', 'stop')).toBe(true);
    expect(isUsableAiDraft('Thanks for visiting', 'stop')).toBe(false);
    expect(isUsableAiDraft('Thanks for visiting.', 'length')).toBe(false);
  });
});
