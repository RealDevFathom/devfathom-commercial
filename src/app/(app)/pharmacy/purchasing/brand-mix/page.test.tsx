import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, within } from '@testing-library/react';
import { TRPCError } from '@trpc/server';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  context: vi.fn(),
  module: vi.fn(),
  access: vi.fn(),
  reach: vi.fn(),
  branches: vi.fn(),
  count: vi.fn(),
  mix: vi.fn(),
}));
vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.context }));
vi.mock('@/lib/entitlements', () => ({ hasModule: mocks.module }));
vi.mock('@/lib/pharmacy/brand-mix-access', () => ({
  BRAND_MIX_MODULE: 'pharmacy-counter',
  readBrandMixAccess: mocks.access,
}));
vi.mock('@/lib/pharmacy/branch-admission', () => ({
  branchReach: mocks.reach,
  SWITCHED_PATH_REACH: {},
}));
vi.mock('@/server/routers/pharmacy-purchasing', () => ({
  pharmacyPurchasingRouter: { createCaller: vi.fn() },
}));
vi.mock('@/server/routers/pharmacy-sales', () => ({
  pharmacySalesRouter: { createCaller: () => ({ higherMarginBrandMix: mocks.mix }) },
}));

import BrandMixPage from './page';
import Loading from './loading';

const BRANCH = { id: 'branch-a', code: 'MAIN', name: 'Main branch', city: 'Karachi' };
const GROUP = {
  strength: '500 mg',
  dosageForm: 'Tablet',
  route: 'Oral',
  equivalenceBasis: 'same',
  brands: [
    {
      medicineId: 'med-b',
      displayName: 'Brand B',
      presentationId: 'p-b',
      availableCanonicalUnits: 120,
      unitsPerPack: 10,
      packMarginMinor: 15_000,
      marginBasisPoints: 3_000,
    },
    {
      medicineId: 'med-a',
      displayName: 'Brand A',
      presentationId: 'p-a',
      availableCanonicalUnits: 40,
      unitsPerPack: 10,
      packMarginMinor: 10_000,
      marginBasisPoints: 2_000,
    },
  ],
  lowerMarginMedicineIds: ['med-a'],
};

async function open(query: Record<string, string> = {}) {
  render(await BrandMixPage({ searchParams: Promise.resolve(query) }));
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.actor.mockResolvedValue({ session: { user: { id: 'user' } }, organization: { id: 'org' } });
  mocks.context.mockResolvedValue({
    session: { user: { id: 'user' } },
    entitlements: { organizationId: 'org' },
    db: { pharmacyBranch: { findMany: mocks.branches, count: mocks.count } },
  });
  mocks.module.mockReturnValue(true);
  mocks.access.mockResolvedValue(true);
  mocks.reach.mockResolvedValue({ organisationWide: false, reason: null, branchIds: [BRANCH.id] });
  mocks.branches.mockResolvedValue([BRANCH]);
  mocks.count.mockResolvedValue(1);
  mocks.mix.mockResolvedValue([GROUP]);
});
afterEach(cleanup);

it('shows which brand earns more, in plain words and PKR', async () => {
  await open();
  expect(screen.getByRole('heading', { level: 1, name: 'Brand mix' })).toBeTruthy();
  expect(screen.getByRole('heading', { level: 2, name: '500 mg · Tablet · Oral' })).toBeTruthy();
  expect(mocks.mix).toHaveBeenCalledWith({ branchId: 'branch-a' });
  // The table scrolls inside a named region the keyboard can reach.
  const region = screen.getByRole('region', {
    name: 'Brands of 500 mg · Tablet · Oral, by what they earn',
  });
  expect(region.getAttribute('tabindex')).toBe('0');
  const table = within(region).getByRole('table');
  const rows = within(table).getAllByRole('row');
  expect(within(rows[1]!).getByText('Brand B')).toBeTruthy();
  expect(within(rows[1]!).getByText('PKR 150.00')).toBeTruthy();
  expect(within(rows[1]!).getByText('Earns more per pack')).toBeTruthy();
  expect(within(rows[2]!).getByText('Earns less per pack')).toBeTruthy();
  expect(screen.getByText('Brand B earns PKR 50.00 more per pack than Brand A.')).toBeTruthy();
  // The Brand mix tab is current and offered.
  expect(screen.getByRole('link', { name: 'Brand mix' }).getAttribute('aria-current')).toBe('page');
});

it('says it is advice only and offers nothing that changes an order, price or stock', async () => {
  await open();
  expect(screen.getByRole('note').textContent).toMatch(/advice only/i);
  expect(screen.getByRole('note').textContent).toMatch(
    /does not change any order, price or stock/i
  );
  expect(screen.getByRole('note').textContent).toMatch(/pharmacist decides/i);
  expect(screen.queryByRole('button')).toBeNull();
  expect(document.querySelector('form')).toBeNull();
});

it('says so plainly when there is nothing to suggest', async () => {
  mocks.mix.mockResolvedValue([]);
  await open();
  expect(screen.getByRole('heading', { name: 'Nothing to suggest right now' })).toBeTruthy();
  expect(screen.queryByRole('table')).toBeNull();
});

it('shows the no-access state when the person may not see brand mix', async () => {
  mocks.access.mockResolvedValue(false);
  await open();
  expect(screen.getByRole('heading', { name: 'You do not have access to brand mix' })).toBeTruthy();
  expect(mocks.mix).not.toHaveBeenCalled();
  expect(screen.queryByRole('link', { name: 'Brand mix' })).toBeNull();
});

it('shows the no-access state when the server refuses the read', async () => {
  mocks.mix.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
  await open();
  expect(screen.getByRole('heading', { name: 'You do not have access to brand mix' })).toBeTruthy();
});

it('says the module is missing, not that the person lacks permission', async () => {
  mocks.module.mockReturnValue(false);
  await open();
  expect(screen.getByRole('heading', { name: 'Brand mix is not available' })).toBeTruthy();
  expect(mocks.mix).not.toHaveBeenCalled();
});

it('shows a retry, and that nothing changed, when the read fails', async () => {
  mocks.mix.mockRejectedValue(new Error('boom'));
  await open();
  expect(screen.getByRole('heading', { name: 'Brand mix could not load' })).toBeTruthy();
  expect(screen.getByText(/Nothing was changed/)).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Try again' }).getAttribute('href')).toBe(
    '/pharmacy/purchasing/brand-mix?branch=branch-a'
  );
});

it('asks which branch when the person reaches several, and reads nothing until they choose', async () => {
  mocks.branches.mockResolvedValue([BRANCH, { ...BRANCH, id: 'branch-b', name: 'Second branch' }]);
  await open();
  expect(screen.getByRole('heading', { name: 'Choose a branch' })).toBeTruthy();
  expect(mocks.mix).not.toHaveBeenCalled();
  mocks.mix.mockClear();
  await open({ branch: 'branch-b' });
  expect(mocks.mix).toHaveBeenCalledWith({ branchId: 'branch-b' });
});

it('only offers branches the person reaches, and says so when there are none', async () => {
  mocks.reach.mockResolvedValue({ organisationWide: false, reason: null, branchIds: [] });
  mocks.branches.mockResolvedValue([]);
  await open();
  expect(screen.getByText('You are not assigned to a branch')).toBeTruthy();
  expect(mocks.branches.mock.calls[0]![0].where.id).toEqual({ in: [] });
  expect(mocks.mix).not.toHaveBeenCalled();
});

it('has a loading state shaped like the page', () => {
  render(<Loading />);
  expect(screen.getByRole('status', { name: 'Loading Brand mix' })).toBeTruthy();
});
