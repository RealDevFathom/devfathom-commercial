import { TRPCError } from '@trpc/server';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// OW4: these pages offer the branches the person reaches. The reach rule has its own tests; here
// the person reaches every branch the page lists.
vi.mock('@/lib/pharmacy/finance-branch-reach', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/finance-branch-reach')>()),
  reachedBranchFilter: async () => () => true,
}));

const mocks = vi.hoisted(() => ({
  tenantContext: vi.fn(),
  can: vi.fn(),
  hasModule: vi.fn(),
  branches: vi.fn(),
  workspace: vi.fn(),
}));
vi.mock('../../purchasing/_lib/console', () => ({ tenantContext: mocks.tenantContext }));
vi.mock('@/lib/abac', () => ({ can: mocks.can, subjectFromSession: (user: unknown) => user }));
vi.mock('@/lib/entitlements', () => ({ hasModule: mocks.hasModule }));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: { createCaller: () => ({ workspace: mocks.workspace }) },
}));

import Page from './page';

const context = () => ({
  session: { user: { id: 'owner', role: 'ADMIN' } },
  entitlements: { organizationId: 'org-1' },
  organization: { id: 'org-1' },
  requestMeta: { ip: null },
  db: { pharmacyBranch: { findMany: mocks.branches } },
});
const cheque = (index: number) => ({
  id: `tx-${index}`,
  kind: 'CHEQUE',
  reference: `CH-${index}`,
  status: 'POSTED',
  chequeStatus: 'PDC',
  chequeDueAt: new Date('2026-10-28T23:59:59Z'),
  amountMinor: 100,
  currency: 'PKR',
});
const show = async (branch: string | string[] | undefined = 'branch-1') =>
  render(await Page({ searchParams: Promise.resolve({ branch }) }));

beforeEach(() => {
  vi.resetAllMocks();
  mocks.tenantContext.mockResolvedValue(context());
  mocks.can.mockResolvedValue(true);
  mocks.hasModule.mockReturnValue(true);
  mocks.branches.mockResolvedValue([{ id: 'branch-1', name: 'Main' }]);
  mocks.workspace.mockResolvedValue({ transactions: [] });
});
afterEach(cleanup);

describe('cheque maturity accounts page', () => {
  it.each(['session', 'capability', 'module'])(
    'denies missing %s before workspace reads',
    async (reason) => {
      if (reason === 'session') mocks.tenantContext.mockResolvedValue(null);
      if (reason === 'capability') mocks.can.mockResolvedValue(false);
      if (reason === 'module') mocks.hasModule.mockReturnValue(false);
      await show();
      expect(
        screen.getByRole('heading', { name: 'Financial report access required' })
      ).toBeVisible();
      expect(mocks.workspace).not.toHaveBeenCalled();
    }
  );

  it('labels empty and exact-cap live reads without claiming completeness', async () => {
    const view = await show();
    expect(screen.getByText(/No cheques were found in the latest records/i)).toBeVisible();
    const coverage = screen.getByText(/full branch coverage unknown/i);
    expect(coverage.closest('details')).not.toHaveAttribute('open');
    coverage.closest('details')!.open = true;
    expect(coverage).toBeVisible();
    view.unmount();
    mocks.workspace.mockResolvedValue({
      transactions: Array.from({ length: 50 }, (_, index) => cheque(index)),
    });
    await show();
    const limits = screen
      .getByText(/exactly 50 means the read cap was reached/i)
      .closest('details')!;
    expect(limits).not.toHaveAttribute('open');
    limits.open = true;
    expect(screen.getByText(/exactly 50 means the read cap was reached/i)).toBeVisible();
    expect(screen.getAllByText('Post-dated')).toHaveLength(50);
    expect(screen.getAllByText('PKR 1.00')).toHaveLength(50);
    expect(screen.queryByText(/^100 PKR$/)).toBeNull();
  });

  it('rejects foreign branch input and contains reader errors without writes or leaked details', async () => {
    const view = await show(['branch-1', 'foreign']);
    expect(screen.getByText(/Select an authorized active branch/)).toBeVisible();
    expect(mocks.workspace).not.toHaveBeenCalled();
    view.unmount();
    mocks.workspace.mockRejectedValue(new Error('secret database detail'));
    await show();
    expect(
      screen.getByText(/No cached data is shown and no financial record was changed/)
    ).toBeVisible();
    expect(screen.queryByText(/secret database detail/)).toBeNull();
  });

  it.each([
    { branch: 'foreign' },
    { branch: ['branch-1'] },
    { branch: ['foreign', 'branch-1'] },
    { branch: [] },
  ])('rejects an invalid explicit branch selection: $branch', async ({ branch }) => {
    await show(branch);
    expect(screen.getByRole('heading', { name: 'Branch unavailable' })).toBeVisible();
    expect(mocks.workspace).not.toHaveBeenCalled();
  });

  it.each([0, 1, 2])(
    'defaults an absent branch parameter only with one active branch (%i available)',
    async (count) => {
      mocks.branches.mockResolvedValue(
        Array.from({ length: count }, (_, index) => ({
          id: `branch-${index + 1}`,
          name: `Branch ${index + 1}`,
        }))
      );
      render(await Page({ searchParams: Promise.resolve({}) }));
      if (count === 1) {
        expect(mocks.workspace).toHaveBeenCalledExactlyOnceWith({ branchId: 'branch-1' });
      } else {
        expect(screen.getByRole('heading', { name: 'Choose a branch' })).toBeVisible();
        expect(mocks.workspace).not.toHaveBeenCalled();
      }
    }
  );
  it('keeps unknown-currency raw amounts in Details without guessing a scale', async () => {
    mocks.workspace.mockResolvedValue({
      transactions: [{ ...cheque(0), amountMinor: 12500, currency: 'JPY' }],
    });
    await show();
    expect(screen.getByText('Amount unavailable (currency not confirmed)')).toBeVisible();
    const raw = screen.getByText('12500 JPY (smallest unit)');
    expect(raw.closest('details')).not.toHaveAttribute('open');
    expect(raw).not.toBeVisible();
    raw.closest('details')!.open = true;
    expect(raw).toBeVisible();
    expect(screen.queryByText('JPY 125.00')).not.toBeInTheDocument();
    expect(screen.getByText('Post-dated')).toBeVisible();
  });
  it('shows bounced cheques in the danger colour', async () => {
    mocks.workspace.mockResolvedValue({
      transactions: [{ ...cheque(0), chequeStatus: 'BOUNCED' }],
    });
    await show();
    const pill = screen.getByText('Bounced');
    expect(pill.className).toContain('text-destructive');
    expect(pill.className).not.toContain('text-warning');
  });
});

it('explains a finance refusal and who can grant access', async () => {
  mocks.workspace.mockRejectedValueOnce(
    new TRPCError({ code: 'FORBIDDEN', message: 'private detail' })
  );
  await show();
  expect(screen.getByText(/Ask your workspace owner for finance access/)).toBeVisible();
  expect(screen.queryByText(/private detail/)).toBeNull();
});
