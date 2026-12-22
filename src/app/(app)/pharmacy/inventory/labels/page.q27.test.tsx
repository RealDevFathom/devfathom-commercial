import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

const branch = { id: 'example-branch', name: 'Example Pharmacy', city: 'Karachi' };

vi.mock('@/lib/abac', () => ({ can: async () => true, subjectFromSession: () => ({}) }));
vi.mock('@/lib/entitlements', () => ({ hasModule: () => true }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: async () => ({}) }));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => ({
    session: { user: { role: 'ADMIN' } },
    organization: { id: 'example-pharmacy' },
    db: {
      pharmacyBranch: { findMany: async () => [branch] },
      pharmacyGoodsReceipt: {
        findMany: async () => [{ id: 'receipt-1', reference: 'R-1', supplierInvoiceRef: 'I-1' }],
      },
    },
  }),
}));
vi.mock('@/server/routers/pharmacy-inventory', () => ({
  admittedInventoryBranchIds: async () => new Set([branch.id]),
  pharmacyInventoryRouter: {
    createCaller: () => ({
      shelfLabels: async () => ({
        title: 'Medicines found',
        rows: [
          {
            inventoryLotId: 'lot-1',
            name: 'Example medicine',
            strength: '500 mg',
            batchNumber: 'B-1',
            expiry: '2028-06',
            packMrpMinor: 12_000,
            stripMrpMinor: 1_200,
            code: '2000000000000001',
            defaultCount: 1,
            unavailableReason: null,
          },
        ],
      }),
    }),
  },
}));

import Page from './page';

afterEach(cleanup);

it('explains how to print labels using familiar words', async () => {
  render(await Page({ searchParams: Promise.resolve({}) }));

  expect(screen.getByRole('heading', { name: 'Print labels', level: 1 })).toBeVisible();
  expect(screen.getByRole('combobox', { name: 'Delivery receipt' })).toBeVisible();
  expect(screen.getByRole('searchbox', { name: 'Medicine' })).toBeVisible();
  expect(screen.queryByText(/branch-scoped|legacy packs|posted goods receipt/i)).toBeNull();
  expect(screen.getByRole('button', { name: 'Show labels' })).toHaveClass('h-11');
});

it('shows medicine, shelf prices and a touch-sized print button for a search result', async () => {
  render(await Page({ searchParams: Promise.resolve({ q: 'Example' }) }));

  expect(screen.getByRole('columnheader', { name: 'Medicine' })).toBeVisible();
  expect(screen.getByRole('columnheader', { name: 'Price per pack' })).toBeVisible();
  expect(screen.getByRole('columnheader', { name: 'Price per strip' })).toBeVisible();
  const print = screen.getByRole('button', { name: 'Print 1 label' });
  expect(print).toBeEnabled();
  expect(print).toHaveClass('h-11');
});
