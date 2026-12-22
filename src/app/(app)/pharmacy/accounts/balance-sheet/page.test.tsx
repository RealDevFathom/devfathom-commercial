import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
// OW4: these pages offer the branches the person reaches. The reach rule has its own tests; here
// the person reaches every branch the page lists.
const reachMock = vi.hoisted(() => ({ reaches: (_id: string): boolean => true }));
vi.mock('@/lib/pharmacy/finance-branch-reach', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/finance-branch-reach')>()),
  reachedBranchFilter: async () => (id: string) => reachMock.reaches(id),
}));
import PharmacyBalanceSheetPage from './page';

const mocks = vi.hoisted(() => ({
  actor: vi.fn(),
  branches: vi.fn(),
  createCaller: vi.fn(() => ({ financialStatements: vi.fn() })),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.actor }));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: vi.fn(async () => ({
    session: { user: { role: 'ADMIN' } },
    entitlements: { organizationId: 'organization_1' },
    db: { pharmacyBranch: { findMany: mocks.branches } },
  })),
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: { createCaller: mocks.createCaller },
}));
vi.mock('./balance-sheet-report', () => ({
  BalanceSheetReport: ({
    branchId,
    cutoff,
    branches,
  }: {
    branchId: string;
    cutoff: string;
    branches: { id: string; name: string }[];
  }) => (
    <div
      data-testid="balance-sheet"
      data-branch={branchId}
      data-cutoff={cutoff}
      data-branches={branches.map((branch) => branch.name).join('|')}
    />
  ),
}));

beforeEach(() => {
  reachMock.reaches = () => true;
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-10-29T12:00:00.000Z'));
  vi.clearAllMocks();
  mocks.actor.mockResolvedValue({
    session: { user: { role: 'ADMIN' } },
    organization: { id: 'organization_1' },
  });
  mocks.branches.mockResolvedValue([
    { id: 'branch_1', name: 'Main Branch' },
    { id: 'branch_2', name: 'Gulshan Branch' },
  ]);
});

afterEach(() => vi.useRealTimers());

describe('PharmacyBalanceSheetPage', () => {
  it('scopes branch discovery to the tenant and composes an authorized cutoff report', async () => {
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({
        searchParams: Promise.resolve({ branch: 'branch_2', cutoff: '2026-10-28' }),
      })
    );

    expect(mocks.branches).toHaveBeenCalledWith({
      where: { organizationId: 'organization_1', active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    expect(html).toContain('data-branch="branch_2"');
    expect(html).toContain('data-cutoff="2026-10-28"');
    expect(mocks.createCaller).toHaveBeenCalledOnce();
  });

  it.each(['foreign-tenant-branch', 'inactive-branch', 'unknown-branch', ''])(
    'rejects the explicit unavailable branch %s without reading another branch',
    async (branch) => {
      const html = renderToStaticMarkup(
        await PharmacyBalanceSheetPage({
          searchParams: Promise.resolve({ branch, cutoff: '2026-10-28' }),
        })
      );

      expect(html).toContain('Branch unavailable');
      expect(html).toContain('No financial rows are shown.');
      expect(html).not.toContain('data-testid="balance-sheet"');
      expect(html).not.toContain('data-branch="branch_1"');
      expect(mocks.createCaller).not.toHaveBeenCalled();
    }
  );

  it('rejects repeated branch parameters instead of silently choosing a branch', async () => {
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({
        searchParams: Promise.resolve({ branch: ['branch_1', 'branch_2'] }),
      })
    );

    expect(html).toContain('Branch unavailable');
    expect(html).not.toContain('data-testid="balance-sheet"');
    expect(mocks.createCaller).not.toHaveBeenCalled();
  });

  it('defaults to the first active branch only when the branch is omitted', async () => {
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({
        searchParams: Promise.resolve({ cutoff: '2026-10-28' }),
      })
    );

    expect(html).toContain('data-branch="branch_1"');
    expect(html).toContain('data-cutoff="2026-10-28"');
    expect(mocks.createCaller).toHaveBeenCalledOnce();
  });

  it('defaults an invalid cutoff without changing an explicitly valid branch', async () => {
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({
        searchParams: Promise.resolve({ branch: 'branch_2', cutoff: '2026-02-30' }),
      })
    );

    expect(html).toContain('data-branch="branch_2"');
    expect(html).toContain('data-cutoff="2026-10-30"');
    expect(mocks.createCaller).toHaveBeenCalledOnce();
  });

  it('names the branch in the header and offers only the branches the person reaches', async () => {
    reachMock.reaches = (id) => id === 'branch_2';
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({ searchParams: Promise.resolve({ branch: 'branch_2' }) })
    );
    expect(html).toContain('Gulshan Branch. Classified posted balances');
    expect(html).toContain('data-branches="Gulshan Branch"');
    expect(html).not.toContain('Main Branch');
  });

  it('does not read a report when the tenant has no active branches', async () => {
    mocks.branches.mockResolvedValue([]);
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({ searchParams: Promise.resolve({}) })
    );

    expect(html).toContain('No active branch');
    expect(html).not.toContain('data-testid="balance-sheet"');
    expect(mocks.createCaller).not.toHaveBeenCalled();
  });

  it('tells a person who reaches no branch to ask the owner, not to create one', async () => {
    reachMock.reaches = () => false;
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({ searchParams: Promise.resolve({}) })
    );
    expect(html).toContain('No branch assigned to you');
    expect(html).toContain('You are not assigned to any branch yet.');
    expect(html).not.toContain('No active branch');
    expect(html).not.toContain('data-testid="balance-sheet"');
    expect(mocks.createCaller).not.toHaveBeenCalled();
  });

  it('does not default an explicit branch when the tenant has no active branches', async () => {
    mocks.branches.mockResolvedValue([]);
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({
        searchParams: Promise.resolve({ branch: 'unknown-branch' }),
      })
    );

    expect(html).toContain('Branch unavailable');
    expect(html).not.toContain('data-testid="balance-sheet"');
    expect(mocks.createCaller).not.toHaveBeenCalled();
  });

  it('fails closed before branch or report access for a non-admin actor', async () => {
    mocks.actor.mockResolvedValue(null);
    const html = renderToStaticMarkup(
      await PharmacyBalanceSheetPage({ searchParams: Promise.resolve({}) })
    );

    expect(html).toContain('Permission required');
    expect(mocks.branches).not.toHaveBeenCalled();
    expect(mocks.createCaller).not.toHaveBeenCalled();
  });
});
