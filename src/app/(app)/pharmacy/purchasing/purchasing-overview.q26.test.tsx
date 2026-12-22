import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import Overview from './page';

const reads = vi.hoisted(() => ({
  workspace: vi.fn(),
  purchaseOrders: vi.fn(),
  receivingExceptionQueue: vi.fn(),
  purchaseReturns: vi.fn(),
}));

vi.mock('./_lib/console', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./_lib/console')>()),
  tenantContext: async () => ({
    entitlements: {},
    session: { user: { id: 'buyer' } },
    organization: { currency: 'PKR' },
  }),
  purchasingCaller: async () => reads,
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/lib/pharmacy/procurement-access', () => ({ actorCanProcure: async () => true }));
vi.mock('@/lib/pharmacy/advice-access', () => ({
  readPharmacyAdviceAccess: async () => ({ reorder: false }),
}));
vi.mock('./suppliers/_lib/supplier-compliance', () => ({}));

const east = { id: 'east', name: 'East Pharmacy', code: 'EAST', city: 'Test City' };
const west = { id: 'west', name: 'West Pharmacy', code: 'WEST', city: 'Test City' };
const prompt = 'Choose a branch to see its orders';
const show = async (branch?: string) =>
  render(
    await Overview({
      searchParams: Promise.resolve(branch ? { branch } : {}),
    })
  );

beforeEach(() => {
  vi.clearAllMocks();
  reads.purchaseOrders.mockResolvedValue([]);
  reads.receivingExceptionQueue.mockResolvedValue([]);
  reads.purchaseReturns.mockResolvedValue([]);
});

function setBranches(reachableBranchIds: string[], branches = [east, west]) {
  reads.workspace.mockResolvedValue({
    branches,
    reachableBranchIds,
    suppliers: [{ eligibility: { orderable: true } }],
    medicines: [{ packs: [{}] }],
    stockLocations: [{}],
  });
}

describe('purchasing overview branch selection', () => {
  it('opens the only admitted branch even when the workspace has other branches', async () => {
    setBranches(['west']);
    await show();
    expect(reads.receivingExceptionQueue).toHaveBeenCalledExactlyOnceWith({
      branchId: 'west',
      status: 'OPEN',
    });
    expect(reads.purchaseReturns).toHaveBeenCalledExactlyOnceWith({ branchId: 'west' });
    expect(screen.getByText(/West Pharmacy · Current open receiving exceptions/)).toBeVisible();
    expect(screen.queryByText(prompt)).not.toBeInTheDocument();
  });

  it('offers two admitted branches instead of showing empty orders or unselected totals', async () => {
    setBranches(['east', 'west']);
    await show();
    expect(screen.getByRole('heading', { name: prompt })).toBeVisible();
    expect(screen.getByRole('link', { name: /East Pharmacy/ })).toHaveAttribute(
      'href',
      '/pharmacy/purchasing?branch=east'
    );
    expect(screen.getByRole('link', { name: /West Pharmacy/ })).toBeVisible();
    expect(screen.queryByText('Unselected')).not.toBeInTheDocument();
    expect(screen.queryByText(/No purchase orders/)).not.toBeInTheDocument();
    expect(reads.receivingExceptionQueue).not.toHaveBeenCalled();
    expect(reads.purchaseReturns).not.toHaveBeenCalled();
  });

  it.each([
    ['no active branches', []],
    ['no branch assignments', [east, west]],
  ])('explains %s without offering an unavailable branch', async (_, branches) => {
    setBranches([], branches);
    await show();
    expect(screen.getByRole('heading', { name: prompt })).toBeVisible();
    expect(screen.queryByRole('link', { name: /East Pharmacy|West Pharmacy/ })).toBeNull();
    expect(screen.queryByText('Unselected')).not.toBeInTheDocument();
    expect(screen.queryByText(/No purchase orders/)).not.toBeInTheDocument();
    expect(reads.receivingExceptionQueue).not.toHaveBeenCalled();
    expect(reads.purchaseReturns).not.toHaveBeenCalled();
  });

  it('shows an empty order state for the selected branch, not for the whole workspace', async () => {
    setBranches(['east', 'west']);
    reads.purchaseOrders.mockResolvedValue([{ branchId: 'east', status: 'SUBMITTED' }]);
    await show('west');
    expect(
      screen.getByRole('heading', { name: 'No purchase orders for West Pharmacy' })
    ).toBeVisible();
    expect(reads.receivingExceptionQueue).toHaveBeenCalledExactlyOnceWith({
      branchId: 'west',
      status: 'OPEN',
    });
  });

  it('does not substitute the sole admitted branch for an unavailable selection', async () => {
    setBranches(['west']);
    await show('east');
    expect(
      screen.getByText('The requested branch is not available in this workspace.')
    ).toBeVisible();
    expect(reads.receivingExceptionQueue).not.toHaveBeenCalled();
    expect(reads.purchaseReturns).not.toHaveBeenCalled();
  });
});
