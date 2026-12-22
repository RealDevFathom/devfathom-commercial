import { render, screen, within } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { askFathomAvailability } from '@/lib/ai/ask-fathom-settings';
import type { AIProviderReadiness } from '@/lib/ai/provider';
import { listGrowthInsights, type GrowthInsightRow } from '@/lib/pharmacy/growth-insights';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import Page from './page';

const mocks = vi.hoisted(() => ({
  history: vi.fn(),
  availability: vi.fn(),
  action: vi.fn(),
}));
vi.mock('@/lib/ai/ask-fathom-settings', async (load) => ({
  ...(await load<typeof import('@/lib/ai/ask-fathom-settings')>()),
  readAskFathomAvailability: mocks.availability,
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    entitlements: { organizationId: 'org-a' },
    db: { organization: { findFirst: async () => ({ requireApprovalAuthenticator: false }) } },
  }),
}));
vi.mock('@/server/routers/pharmacy-marketing', () => ({
  pharmacyMarketingRouter: {
    createCaller: () => ({
      branches: async () => [{ id: 'east', name: 'East' }],
      history: async () => ({
        campaigns: [],
        templates: [{ id: 't', name: 'Reviewed' }],
        timezone: 'Asia/Karachi',
      }),
      growthHistory: mocks.history,
      basketHistory: async () => ({ insights: [], reviews: [] }),
      vouchers: async () => [],
      voucherApprovers: async () => [],
    }),
  },
}));
vi.mock('./actions', () => ({ marketingAction: mocks.action }));

const ready: AIProviderReadiness = { ready: true, provider: 'auto', modelId: 'synthetic' };
const settings = { organizationId: 'org-a', askFathomEnabled: true };
const row: GrowthInsightRow = {
  id: 'saved',
  createdAt: new Date('2026-11-03T01:00:00Z'),
  status: 'UNAVAILABLE',
  failureCode: 'CONFIGURATION',
  provider: null,
  model: null,
  inputHash: 'synthetic',
  schemaVersion: 1,
  output: null,
  snapshot: {
    vertical: 'PHARMACY',
    currency: 'PKR',
    current: { from: '2026-10-31T19:00:00Z', cutoff: '2026-11-02T19:00:00Z' },
    comparison: { from: '2026-10-29T19:00:00Z', cutoff: '2026-10-31T19:00:00Z' },
    actions: [{ ref: 'a1', kind: 'RETAIL_REVIEW' }],
    facts: [
      {
        ref: 'e1',
        metric: 'receipt_count',
        value: '25',
        period: 'CURRENT',
        cohortSize: 14,
        coverage: 'COMPLETE',
        freshAt: '2026-11-03T01:00:00Z',
      },
    ],
  },
};

beforeEach(() => {
  vi.resetAllMocks();
  mocks.availability.mockResolvedValue({ availability: askFathomAvailability(settings, ready) });
  mocks.history.mockResolvedValue({ insights: [row], reviews: [] });
});

async function panel() {
  render(await Page({ searchParams: Promise.resolve({ branch: 'east' }) }));
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled();
  expect(mocks.action).not.toHaveBeenCalled();
  return within(
    screen
      .getByRole('heading', { name: 'AI growth insights' })
      .closest('[data-slot="section-card"]') as HTMLElement
  );
}

it('keeps local evidence and manual drafts but stops retries while provider setup is incomplete', async () => {
  const provider: AIProviderReadiness = {
    ready: false,
    reason: 'MISSING_CONFIG',
    provider: null,
    missing: ['SYNTHETIC_SETTING'],
    invalid: [],
  };
  mocks.availability.mockResolvedValue({
    availability: askFathomAvailability(settings, provider),
    provider,
  });
  const ui = await panel();
  expect(ui.getByText(/Contact DevFathom support/)).toHaveTextContent(/reload/i);
  expect(ui.getByText(/Receipts for known customers: 25/)).toBeVisible();
  expect(ui.getByText(/1\s?–\s?2 Nov 2026, Pakistan time/)).toBeVisible();
  expect(ui.queryByText(/SYNTHETIC_SETTING|CONFIGURATION/)).toBeNull();
  expect(ui.queryByRole('button', { name: /Generate/ })).toBeNull();
});

it('allows a new attempt for the same days once the injected provider is ready', async () => {
  const ui = await panel();
  expect(ui.getByRole('button', { name: 'Generate insights' })).toBeEnabled();
  const retry = ui.getByRole('button', { name: 'Generate again for these days' }).closest('form')!;
  expect(new FormData(retry).get('from')).toBe('2026-11-01');
  expect(new FormData(retry).get('lastDay')).toBe('2026-11-02');
});

it('does not infer a company setting or offer generation after the branch read is denied', async () => {
  mocks.history.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  const ui = await panel();
  expect(mocks.history).toHaveBeenCalledWith({ branchId: 'east' });
  expect(mocks.availability).not.toHaveBeenCalled();
  expect(ui.getByRole('alert')).toHaveTextContent('Insight history is unavailable');
  expect(ui.queryByRole('link')).toBeNull();
  expect(ui.queryByRole('button')).toBeNull();
  expect(ui.queryByText(/Receipts for known customers/)).toBeNull();
});

it.each([
  [askFathomAvailability({ ...settings, askFathomEnabled: false }, ready), /Organization settings/],
  [askFathomAvailability({ ...settings, isDemo: true }, ready), /demo workspaces/],
  [
    askFathomAvailability(settings, ready, { available: false, reason: 'synthetic' }),
    /Check again later/,
  ],
] as const)('does not offer a blocked request for %j', async (availability, message) => {
  mocks.availability.mockResolvedValue({ availability });
  const ui = await panel();
  expect(ui.getByText(message)).toBeVisible();
  expect(ui.queryByRole('button', { name: /Generate/ })).toBeNull();
});

it('keeps saved evidence available when the readiness check fails', async () => {
  mocks.availability.mockRejectedValue(new Error('synthetic readiness failure'));
  const ui = await panel();
  expect(ui.getByText(/Reload this page to check again/)).toBeVisible();
  expect(ui.getByText('Receipts for known customers: 25')).toBeVisible();
  expect(ui.queryByRole('button', { name: /Generate/ })).toBeNull();
});

it.each(['e2', 'e99', 'e1'])(
  'keeps verified evidence and only offers review for a supported reference (%s)',
  async (ref) => {
    const snapshot = {
      ...row.snapshot,
      facts: [
        ...row.snapshot.facts,
        { ...row.snapshot.facts[0], ref: 'e2', value: '8', cohortSize: 8 },
      ],
    };
    const saved = {
      ...row,
      snapshot,
      status: 'READY',
      failureCode: null,
      output: {
        recommendations: [
          {
            evidenceRefs: [ref],
            actionRef: 'a1',
            hypothesis: 'REVIEW_RETAIL',
            limitations: ['OBSERVATIONAL'],
          },
        ],
      },
    };
    const db = { $queryRaw: vi.fn().mockResolvedValueOnce([saved]).mockResolvedValueOnce([]) };
    const history = await listGrowthInsights(db as unknown as ScopedDb, {
      organizationId: 'org-a',
      branchId: 'east',
      actorId: 'owner',
      timezone: 'Asia/Karachi',
    });
    mocks.history.mockResolvedValue(history);
    const ui = await panel();
    expect(ui.getAllByText('Receipts for known customers: 25')[0]).toBeVisible();
    expect(ui.queryAllByText('Receipts for known customers: 8')).toHaveLength(0);
    const review = ui.queryByRole('button', { name: 'Save review decision' });
    if (ref === 'e1') expect(review).toBeEnabled();
    else expect(review).toBeNull();
  }
);
