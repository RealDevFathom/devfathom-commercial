import { mkdirSync, writeFileSync } from 'node:fs';
import { renderToStaticMarkup } from 'react-dom/server';
import { render, screen } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  context: vi.fn(),
  can: vi.fn(),
  branches: vi.fn(),
  growthHistory: vi.fn(),
  readiness: vi.fn(),
  basketHistory: vi.fn(),
  history: vi.fn(),
  review: vi.fn(),
  deliveryHistory: vi.fn(),
  vouchers: vi.fn(),
  voucherApprovers: vi.fn(),
}));
vi.mock('@/lib/ai/ask-fathom-settings', () => ({ readAskFathomAvailability: mocks.readiness }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('@/lib/tenancy/scoped-db', () => ({ withPlatformDb: vi.fn() }));
vi.mock('@/server/routers/pharmacy-marketing', () => ({
  pharmacyMarketingRouter: { createCaller: () => mocks },
}));
vi.mock('./actions', () => ({ marketingAction: vi.fn() }));
import Page, { metadata } from './page';
import Loading from './loading';
function context({ role = 'ADMIN', organizationId = 'org', reports = true } = {}) {
  return {
    session: { user: { id: 'user', role, organizationId, status: 'ACTIVE' } },
    entitlements: { organizationId: 'org', enabledModules: reports ? ['pharmacy-reports'] : [] },
    db: { organization: { findFirst: async () => ({ requireApprovalAuthenticator: true }) } },
  };
}
const campaign = {
  id: 'campaign-a',
  name: 'Autumn store update',
  status: 'DRAFT',
  scheduledAt: new Date('2026-10-07T07:00:00Z'),
  quietHours: { startHour: 22, endHour: 8 },
  frequencyCap: { max: 1, windowDays: 7 },
};
beforeEach(() => {
  vi.resetAllMocks();
  mocks.context.mockResolvedValue(context());
  mocks.can.mockResolvedValue(true);
  mocks.readiness.mockResolvedValue({ availability: { available: true, unavailableReason: null } });
  mocks.growthHistory.mockResolvedValue({ insights: [], reviews: [] });
  mocks.basketHistory.mockResolvedValue({ insights: [], reviews: [] });
  mocks.deliveryHistory.mockResolvedValue({
    accepted: 0,
    delivered: 0,
    failed: 0,
    unknown: 0,
    suppressed: 0,
    attempts: [],
  });
  mocks.branches.mockResolvedValue([{ id: 'branch-a', name: 'Main branch' }]);
  mocks.vouchers.mockResolvedValue([]);
  mocks.voucherApprovers.mockResolvedValue([]);
  mocks.history.mockResolvedValue({ campaigns: [], templates: [], timezone: 'Asia/Karachi' });
  mocks.review.mockResolvedValue({
    campaign,
    quietHours: campaign.quietHours,
    frequencyCap: campaign.frequencyCap,
    template: { body: 'Visit our store this week. Reply STOP to opt out.' },
    rules: { version: 1, all: [{ field: 'receiptCount', operator: 'gte', value: 1 }] },
  });
});
function snapshot(name: string, content: React.ReactNode) {
  if (!process.env.MARKETING_VISUAL_OUTPUT) return;
  mkdirSync(process.env.MARKETING_VISUAL_OUTPUT, { recursive: true });
  writeFileSync(
    `${process.env.MARKETING_VISUAL_OUTPUT}/${name}.html`,
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><link rel="stylesheet" href="studio.css"><title>Marketing synthetic review</title></head><body style="padding:24px;background:var(--surface-page);color:var(--text-body)">${renderToStaticMarkup(content)}</body></html>`
  );
}
it('shows empty and disabled states with honest preparation language', async () => {
  const page = await Page({ searchParams: Promise.resolve({}) });
  snapshot('empty', page);
  render(page);
  expect(screen.getByRole('heading', { name: 'Marketing & growth', level: 1 })).toBeInTheDocument();
  expect(screen.getByText(/No campaigns yet/)).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeDisabled();
  expect(screen.getByText(/No customer messages are sent/)).toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Win-back preview' })).toHaveAttribute(
    'href',
    '/pharmacy/reports?branch=branch-a&section=win-back-preview'
  );
});
it('links to the open branch’s read-only preview without carrying campaign or report inputs', async () => {
  const branch = 'west & east#1';
  mocks.branches.mockResolvedValue([
    { id: 'branch-a', name: 'Main branch' },
    { id: branch, name: 'West and East' },
  ]);
  render(
    await Page({
      searchParams: Promise.resolve({ branch, campaign: campaign.id, page: '3', section: 'sales' }),
    })
  );
  const link = screen.getByRole('link', { name: 'Win-back preview' });
  expect(link).toHaveAttribute(
    'href',
    '/pharmacy/reports?branch=west+%26+east%231&section=win-back-preview'
  );
  expect(link).toHaveAccessibleDescription(/West and East.*read-only/);
  expect(link.closest('form')).toBeNull();
  expect(link.tabIndex).toBe(0);
  link.focus();
  expect(link).toHaveFocus();
});
it.each([
  { role: 'EMPLOYEE' },
  { organizationId: 'another-org' },
  { reports: false },
  { denied: 'reports:operational' },
  { denied: 'reports:financial' },
])('keeps Marketing open without the preview when access is missing %j', async (access) => {
  if ('denied' in access) {
    mocks.can.mockImplementation(async (_, action) => action !== access.denied);
  } else {
    mocks.context.mockResolvedValue(context(access));
  }
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.queryByRole('link', { name: 'Win-back preview' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Open branch' })).toBeInTheDocument();
});
it.each([{ branch: 'unlisted' }, { branch: ['branch-a', 'branch-b'] }])(
  'does not offer a preview for an unknown or ambiguous branch %j',
  async ({ branch }) => {
    render(await Page({ searchParams: Promise.resolve({ branch }) }));
    expect(screen.queryByRole('link', { name: 'Win-back preview' })).not.toBeInTheDocument();
  }
);
it('keeps drafts available when report permissions cannot be checked', async () => {
  mocks.can.mockRejectedValue(new Error('unavailable'));
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.queryByRole('link', { name: 'Win-back preview' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
});
it('shows a saved draft with review before approval', async () => {
  mocks.history.mockResolvedValue({
    campaigns: [campaign],
    templates: [{ id: 'template-a', name: 'Store welcome' }],
    timezone: 'Asia/Karachi',
  });
  const page = await Page({ searchParams: Promise.resolve({ campaign: 'campaign-a' }) });
  snapshot('review', page);
  render(page);
  expect(screen.getByRole('checkbox', { name: /I reviewed the copy/ })).toBeRequired();
  expect(screen.getByRole('button', { name: 'Approve campaign' })).toBeInTheDocument();
  expect(screen.queryByRole('button', { name: 'Save prepared captures' })).not.toBeInTheDocument();
});
it('shows an explicit permission-denied state', async () => {
  mocks.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  const page = await Page({ searchParams: Promise.resolve({}) });
  snapshot('denied', page);
  render(page);
  expect(screen.getByRole('alert')).toHaveTextContent('owner account');
  expect(mocks.history).not.toHaveBeenCalled();
  expect(mocks.can).not.toHaveBeenCalled();
  expect(screen.queryByRole('link', { name: 'Win-back preview' })).not.toBeInTheDocument();
});
it('names the single missing requirement from the server denial', async () => {
  mocks.branches.mockRejectedValue(
    new TRPCError({
      code: 'FORBIDDEN',
      message: 'An owner account is required. Ask a workspace owner to open Marketing.',
    })
  );
  render(await Page({ searchParams: Promise.resolve({}) }));
  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('An owner account is required. Ask a workspace owner');
  expect(alert).not.toHaveTextContent('Pharmacy CRM license');
});
it('shows retry guidance on data errors', async () => {
  mocks.history.mockRejectedValue(new Error('database unavailable'));
  const page = await Page({ searchParams: Promise.resolve({}) });
  snapshot('error', page);
  render(page);
  expect(screen.getByRole('link', { name: 'Try again' })).toHaveAttribute(
    'href',
    '/pharmacy/marketing'
  );
});
it('uses plain words, says once that messages are not sent yet, and matches the menu name (QA 11.10, 11.12)', async () => {
  mocks.history.mockResolvedValue({
    campaigns: [campaign],
    templates: [],
    timezone: 'Asia/Karachi',
  });
  const page = await Page({ searchParams: Promise.resolve({ campaign: 'campaign-a' }) });
  const { container } = render(page);
  // The AI growth card is its own component (growth-panel.tsx), outside this pack.
  const text = Array.from(container.querySelectorAll('[data-slot="section-card"]'))
    .filter((card) => !card.textContent?.startsWith('AI growth insights'))
    .map((card) => card.textContent)
    .join(' ');
  for (const banned of [
    /sandbox/i,
    /bounded batch/i,
    /adapter fault/i,
    /causal uplift/i,
    /churn score/i,
  ]) {
    expect(text).not.toMatch(banned);
  }
  expect(text.match(/No customer messages are sent yet/g)).toHaveLength(1);
  expect(screen.getByRole('heading', { name: 'Marketing & growth', level: 1 })).toBeInTheDocument();
  expect(metadata.title).toMatch(/^Marketing & growth/);
});
it('shows one plain not-open card with no retry link when access is refused (QA 11.10)', async () => {
  mocks.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByText('Marketing is not open to your role')).toBeInTheDocument();
  expect(screen.queryByRole('link', { name: /reload|try again/i })).not.toBeInTheDocument();
  expect(screen.getByRole('link', { name: 'Back to the dashboard' })).toHaveAttribute(
    'href',
    '/pharmacy'
  );
});
it('exposes loading status without motion dependence', () => {
  const page = <Loading />;
  snapshot('loading', page);
  render(page);
  expect(screen.getByRole('status')).toBeInTheDocument();
});

it('offers persisted sandbox outcomes and confirmed-rejection retry with visible simulated history', async () => {
  mocks.review.mockResolvedValue({
    campaign: { ...campaign, status: 'CAPTURED' },
    quietHours: campaign.quietHours,
    frequencyCap: campaign.frequencyCap,
    template: { body: 'Store update. Reply STOP.' },
    rules: { all: [] },
  });
  mocks.deliveryHistory.mockResolvedValue({
    accepted: 0,
    delivered: 0,
    failed: 1,
    unknown: 0,
    suppressed: 0,
    attempts: [
      {
        id: 'attempt-a',
        provider: 'sandbox',
        attemptNumber: 1,
        reservedAt: new Date('2026-10-06T12:00:00Z'),
        retryable: true,
      },
    ],
  });
  render(await Page({ searchParams: Promise.resolve({ campaign: 'campaign-a' }) }));
  expect(screen.getByRole('button', { name: 'Run practice send' })).toBeInTheDocument();
  expect(screen.getByRole('combobox', { name: 'Practice result' })).toBeInTheDocument();
  expect(
    screen.getByRole('checkbox', { name: /Retry confirmed rejections only/ })
  ).toBeInTheDocument();
  expect(screen.getByText(/Confirmed rejection — retry available/)).toBeInTheDocument();
});

it('uses the stored locale for growth and keeps provider diagnostics private', async () => {
  mocks.growthHistory.mockResolvedValue({ insights: [], reviews: [], locale: 'ur' });
  mocks.readiness.mockResolvedValue({
    availability: { available: false, unavailableReason: 'AI_NOT_CONFIGURED' },
    provider: { missing: ['AI_PROVIDER'] },
  });
  const { container } = render(await Page({ searchParams: Promise.resolve({}) }));
  expect(container.querySelector('[lang="ur"][dir="rtl"]')).toHaveTextContent('سروس کی ترتیب');
  expect(container).not.toHaveTextContent('AI_PROVIDER');
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
});
it('keeps manual drafts available when growth history fails', async () => {
  mocks.growthHistory.mockRejectedValue(new Error('synthetic failure'));
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('alert')).toHaveTextContent('Insight history is unavailable');
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
});
it('shows explicit unavailable model status without inventing recommendations', async () => {
  mocks.growthHistory.mockResolvedValue({
    insights: [
      {
        id: 'synthetic',
        status: 'UNAVAILABLE',
        failureCode: 'CONFIGURATION',
        provider: null,
        model: null,
        createdAt: new Date('2026-10-07'),
        snapshot: {
          current: { from: '2026-09-01T00:00:00Z', cutoff: '2026-10-01T00:00:00Z' },
          comparison: { from: '2026-08-02T00:00:00Z', cutoff: '2026-09-01T00:00:00Z' },
          currency: 'PKR',
          facts: [
            {
              ref: 'e1',
              metric: 'receipt_count',
              value: '25',
              period: 'CURRENT',
              cohortSize: 12,
              coverage: 'PARTIAL',
              freshAt: '2026-10-01T00:00:00Z',
            },
          ],
        },
        output: null,
      },
    ],
    reviews: [],
  });
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByText('Suggestions unavailable', { exact: true })).toBeInTheDocument();
  expect(screen.getByText('AI was not configured when this result was saved.')).toBeInTheDocument();
  expect(screen.queryByText(/CONFIGURATION/)).not.toBeInTheDocument();
  expect(screen.getByText('Receipts for known customers: 25')).toBeInTheDocument();
  expect(screen.getByText(/incomplete data · group size: 12/)).toHaveTextContent(
    'anonymous receipts excluded'
  );
  expect(screen.getByText(/Comparison:/)).toHaveTextContent('2 Aug 2026, 5:00 AM PKT');
  expect(screen.queryByRole('button', { name: 'Save review decision' })).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeInTheDocument();
});

it('shows suppressed evidence without zero counts or invented recommendations', async () => {
  mocks.growthHistory.mockResolvedValue({
    insights: [
      {
        id: 'small',
        status: 'INSUFFICIENT_DATA',
        createdAt: new Date('2026-10-07'),
        snapshot: {
          current: { from: '2026-09-01', cutoff: '2026-10-01' },
          comparison: { from: '2026-08-02', cutoff: '2026-09-01' },
          currency: 'PKR',
          facts: [],
        },
        output: null,
      },
    ],
    reviews: [],
  });
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByText(/No publishable facts/)).toBeInTheDocument();
  expect(screen.getByText(/Comparison:/)).toHaveTextContent('unknown, not zero');
  expect(screen.queryByRole('button', { name: 'Save review decision' })).not.toBeInTheDocument();
});

it('keeps manual drafting enabled without AI when a reviewed template exists', async () => {
  mocks.growthHistory.mockRejectedValue(new Error('unavailable'));
  mocks.history.mockResolvedValue({
    campaigns: [],
    templates: [{ id: 't1', name: 'Generic' }],
    timezone: 'UTC',
  });
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('button', { name: 'Save draft' })).toBeEnabled();
});

it('distinguishes accepted, failed and conflicting evidence and disables unsafe retry', async () => {
  mocks.review.mockResolvedValue({
    campaign: { ...campaign, status: 'CAPTURED' },
    quietHours: campaign.quietHours,
    frequencyCap: campaign.frequencyCap,
    template: { body: 'Reply STOP.' },
    rules: { all: [] },
  });
  mocks.deliveryHistory.mockResolvedValue({
    attempted: 3,
    accepted: 2,
    delivered: 1,
    failed: 2,
    unknown: 2,
    suppressed: 0,
    attempts: [
      { id: 'a', accepted: true },
      { id: 'b', failed: true },
      { id: 'c', contradictory: true, delivered: true, failed: true },
    ].map((a) => ({
      ...a,
      provider: 'sandbox',
      attemptNumber: 1,
      reservedAt: new Date('2026-10-07'),
    })),
  });
  render(await Page({ searchParams: Promise.resolve({ campaign: 'campaign-a' }) }));
  expect(screen.getByText(/Accepted; delivery unknown/)).toBeInTheDocument();
  expect(screen.getByText(/Failed — resend blocked/)).toBeInTheDocument();
  expect(screen.getByText(/Conflicting evidence — resend blocked/)).toBeInTheDocument();
  expect(screen.getByRole('checkbox', { name: /Retry confirmed rejections only/ })).toBeDisabled();
  expect(screen.getByText(/Attempted: 3/)).toHaveTextContent('Simulated delivery: 1');
});

it('opens the persisted campaign after a saved insight approval without offering another decision', async () => {
  mocks.growthHistory.mockResolvedValue({
    insights: [
      {
        id: 'ready',
        status: 'READY',
        createdAt: new Date('2026-10-07'),
        snapshot: {
          current: { from: '2026-09-01', cutoff: '2026-10-01' },
          comparison: { from: '2026-08-02', cutoff: '2026-09-01' },
          currency: 'PKR',
          facts: [
            {
              ref: 'e1',
              metric: 'receipt_count',
              value: '25',
              period: 'CURRENT',
              cohortSize: 12,
              coverage: 'COMPLETE',
              freshAt: '2026-10-01',
            },
          ],
          actions: [{ ref: 'a1', kind: 'RETAIL_REVIEW' }],
        },
        output: {
          recommendations: [
            {
              evidenceRefs: ['e1'],
              actionRef: 'a1',
              hypothesis: 'REVIEW_RETAIL',
              limitations: ['OBSERVATIONAL'],
            },
          ],
        },
      },
    ],
    reviews: [{ insightId: 'ready', recommendation: 0, decision: 'APPROVE', campaignId: 'saved' }],
  });
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('link', { name: 'Open campaign review' })).toHaveAttribute(
    'href',
    '/pharmacy/marketing?branch=branch-a&campaign=saved'
  );
  expect(screen.queryByRole('button', { name: 'Save review decision' })).not.toBeInTheDocument();
  expect(
    screen.getByText(/Message cost is unavailable; net campaign profit is unknown/)
  ).toBeInTheDocument();
});

it('shows loyalty and inventory-cost insights as review-only with workspace links', async () => {
  const fact = {
    period: 'CURRENT',
    cohortSize: 12,
    coverage: 'COMPLETE',
    freshAt: '2026-10-01T00:00:00Z',
  };
  mocks.growthHistory.mockResolvedValue({
    insights: [
      {
        id: 'ready-review',
        status: 'READY',
        createdAt: new Date('2026-10-07'),
        snapshot: {
          vertical: 'PHARMACY',
          current: { from: '2026-09-01T00:00:00Z', cutoff: '2026-10-01T00:00:00Z' },
          comparison: { from: '2026-08-02T00:00:00Z', cutoff: '2026-09-01T00:00:00Z' },
          currency: 'PKR',
          facts: [
            { ...fact, ref: 'e1', metric: 'loyalty_eligible_count', value: '14' },
            { ...fact, ref: 'e2', metric: 'wastage_minor', value: '45000' },
          ],
          actions: [
            { ref: 'a1', kind: 'RETAIL_REVIEW' },
            { ref: 'a2', kind: 'LOYALTY_REVIEW' },
            { ref: 'a3', kind: 'INVENTORY_COST_REVIEW' },
          ],
        },
        output: {
          recommendations: [
            {
              evidenceRefs: ['e1'],
              actionRef: 'a2',
              hypothesis: 'REVIEW_RETENTION',
              limitations: ['OBSERVATIONAL'],
            },
            {
              evidenceRefs: ['e2'],
              actionRef: 'a3',
              hypothesis: 'REVIEW_INVENTORY_COST',
              limitations: ['OBSERVATIONAL'],
            },
          ],
        },
      },
    ],
    reviews: [
      { insightId: 'ready-review', recommendation: 1, decision: 'REJECT', campaignId: null },
    ],
  });
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(screen.getByRole('link', { name: 'Open loyalty review' })).toHaveAttribute(
    'href',
    '/pharmacy/loyalty?branchId=branch-a'
  );
  expect(screen.getByRole('link', { name: 'Open inventory review' })).toHaveAttribute(
    'href',
    '/pharmacy/inventory?branch=branch-a'
  );
  // Only the unresolved loyalty card offers a decision, and it can only reject.
  expect(screen.getAllByRole('button', { name: 'Reject insight' })).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'Save review decision' })).not.toBeInTheDocument();
  expect(screen.queryByText(/Approve insight and create draft/)).not.toBeInTheDocument();
  expect(screen.getByText('Rejected. No campaign created.')).toBeInTheDocument();
});
it('asks for local send times and never for replay keys or UTC timestamps', async () => {
  mocks.history.mockResolvedValue({
    campaigns: [{ ...campaign, status: 'CAPTURED' }],
    templates: [{ id: 'template-a', name: 'Store welcome' }],
    timezone: 'Asia/Karachi',
  });
  const page = await Page({ searchParams: Promise.resolve({}) });
  const { container } = render(page);
  expect(screen.queryByLabelText(/request key/i)).not.toBeInTheDocument();
  const batch = screen
    .getByRole('button', { name: 'Run due campaigns (practice)' })
    .closest('form')!;
  expect(batch.querySelector('input[type="hidden"][name="requestKey"]')).not.toHaveValue('');
  expect(screen.getByLabelText('Send date and time (Pakistan time (PKT))')).toHaveAttribute(
    'type',
    'datetime-local'
  );
  expect(screen.getByText('7 Oct 2026, 12:00')).toBeInTheDocument();
  expect(container).not.toHaveTextContent(/ISO UTC|UTC ISO|\(UTC|explicit UTC|2026-10-07T07/);
});

it('DEV-780: shows the branch vouchers with uses left and keeps the page when they fail', async () => {
  mocks.vouchers.mockResolvedValue([
    {
      id: 'voucher-a',
      code: 'GIFT10',
      name: 'Gift sets',
      discountMinor: 15_000,
      maxUses: 2,
      usedCount: 2,
      validUntil: new Date(Date.now() + 86_400_000),
      active: true,
      revokedAt: null,
      messages: { whatsapp: 'Rs 150 off.', print: 'Rs 150 off.' },
    },
  ]);
  render(await Page({ searchParams: Promise.resolve({}) }));
  expect(mocks.vouchers).toHaveBeenCalledWith({ branchId: 'branch-a' });
  expect(mocks.voucherApprovers).toHaveBeenCalledWith({ branchId: 'branch-a' });
  expect(screen.getByRole('heading', { name: 'Vouchers' })).toBeInTheDocument();
  expect(screen.getByText('2 of 2')).toBeInTheDocument();
  expect(screen.getByText('Used up')).toBeInTheDocument();

  mocks.vouchers.mockRejectedValue(new Error('synthetic failure'));
  const { container } = render(await Page({ searchParams: Promise.resolve({}) }));
  expect(container).toHaveTextContent('Vouchers could not be loaded');
  expect(screen.getAllByRole('button', { name: 'Save draft' }).length).toBeGreaterThan(0);
});
