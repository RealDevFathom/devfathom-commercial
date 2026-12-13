import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
// OW4: these pages offer the branches the person reaches. The reach rule has its own tests; here
// the person reaches every branch the page lists.
vi.mock('@/lib/pharmacy/finance-branch-reach', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/finance-branch-reach')>()),
  reachedBranchFilter: async () => () => true,
}));

const mocks = vi.hoisted(() => ({
  branches: vi.fn(),
  financialStatements: vi.fn(),
  projection: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({ session: {}, organization: { id: 'org' } }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    entitlements: { organizationId: 'org' },
    session: { user: { id: 'user-1' } },
    db: {
      pharmacyBranch: { findMany: mocks.branches },
      $transaction: (read: (transaction: object) => unknown) => read({}),
    },
  }),
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: {
    createCaller: () => ({ financialStatements: mocks.financialStatements }),
  },
}));
vi.mock('@/lib/pharmacy/accounts/cash-flow', () => ({
  loadCashFlowProjection: mocks.projection,
}));

import CashFlowPage from './page';

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it.each([
  { query: '', expected: 'first-branch' },
  { query: 'branch=', expected: 'first-branch' },
  { query: 'branch=second-branch', expected: 'second-branch' },
])('loads the report for the branch shown with query "$query"', async ({ query, expected }) => {
  mocks.branches.mockResolvedValue([
    { id: 'first-branch', name: 'First branch' },
    { id: 'second-branch', name: 'Second branch' },
  ]);
  mocks.financialStatements.mockResolvedValue({
    scope: { organizationId: 'org', branchId: expected },
    accounts: [],
  });
  mocks.projection.mockResolvedValue({
    evidence: [],
    totals: [],
    metadata: { retrievedAt: new Date('2026-10-31T12:00:00Z'), completenessReason: 'Test' },
  });

  render(
    await CashFlowPage({
      searchParams: Promise.resolve(Object.fromEntries(new URLSearchParams(query))),
    })
  );
  const form = screen.getByRole('button', { name: 'Show cash flow' }).closest('form')!;

  expect(new FormData(form).get('branch')).toBe(expected);
  expect(mocks.financialStatements).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ branchId: expected })
  );
  expect(screen.getByRole('heading', { name: 'Opening and closing cash' })).toBeVisible();
  expect(screen.queryByRole('alert')).not.toBeInTheDocument();
});
