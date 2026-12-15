import { renderToStaticMarkup } from 'react-dom/server';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
// OW4: these pages offer the branches the person reaches. The reach rule has its own tests; here
// the person reaches every branch the page lists.
vi.mock('@/lib/pharmacy/finance-branch-reach', async (original) => ({
  ...(await original<typeof import('@/lib/pharmacy/finance-branch-reach')>()),
  reachedBranchFilter: async () => () => true,
}));

const mocks = vi.hoisted(() => ({
  resolveTenantActor: vi.fn(),
  createTRPCContext: vi.fn(),
  financialStatements: vi.fn(),
  branches: vi.fn(),
  mutation: vi.fn(),
}));

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: mocks.resolveTenantActor }));
vi.mock('@/server/trpc', () => ({ createTRPCContext: mocks.createTRPCContext }));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: {
    createCaller: () => ({
      financialStatements: mocks.financialStatements,
      postBookkeepingTransaction: mocks.mutation,
      reverseBookkeepingTransaction: mocks.mutation,
    }),
  },
}));

import LiquidityKpiPage from './page';

const actor = {
  session: { user: { id: 'user-1', organizationId: 'org-1', role: 'ADMIN' } },
  organization: { id: 'org-1' },
  support: null,
};

function account(accountCode: string, currency: string, closingMinor: string) {
  return {
    accountCode,
    currency,
    openingMinor: '0',
    debitMinor: '0',
    creditMinor: '0',
    closingMinor,
  };
}

function report(accounts: unknown = [], overrides: Record<string, unknown> = {}) {
  return {
    accounts,
    scope: { organizationId: 'org-1', branchId: 'branch-1' },
    from: new Date('2026-02-01T00:00:00.000Z'),
    to: new Date('2026-02-02T00:00:00.000Z'),
    freshness: { retrievedAt: new Date('2026-02-02T03:04:05.000Z') },
    get journal(): never {
      throw new Error('journal must not be consumed');
    },
    ...overrides,
  };
}

const query = { branch: 'branch-1', cutoff: '2026-02-01' };

async function html(params: Record<string, string | string[] | undefined>) {
  return renderToStaticMarkup(await LiquidityKpiPage({ searchParams: Promise.resolve(params) }));
}

describe('LiquidityKpiPage', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.resolveTenantActor.mockResolvedValue(actor);
    mocks.createTRPCContext.mockResolvedValue({
      session: actor.session,
      db: { pharmacyBranch: { findMany: mocks.branches } },
    });
    mocks.branches.mockResolvedValue([
      { id: 'branch-1', name: 'Main Branch' },
      { id: 'branch-2', name: 'Gulshan Branch' },
    ]);
    mocks.financialStatements.mockResolvedValue(report());
  });

  // DEV-103: the branch picker reads the owner's branch names, and nothing else, before a branch
  // is chosen: one actor resolution and one branch list, never a financial source.
  const expectOnlyTheBranchList = () => {
    expect(mocks.resolveTenantActor).toHaveBeenCalledTimes(1);
    expect(mocks.createTRPCContext).toHaveBeenCalledTimes(1);
    expect(mocks.branches).toHaveBeenCalledTimes(1);
    expect(mocks.branches).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', active: true },
      orderBy: { name: 'asc' },
      select: { id: true, name: true },
    });
    expect(mocks.financialStatements).not.toHaveBeenCalled();
  };

  it('renders initial controls reading only the branch list, no financial source', async () => {
    const output = await html({});
    expect(output).toContain('No financial source has been read');
    expect(output).toContain('name="cutoff"');
    expectOnlyTheBranchList();
  });

  it.each([
    { branch: 'branch-1' },
    { branch: ['branch-1', 'branch-2'], cutoff: '2026-02-01' },
    { branch: '  ', cutoff: '2026-02-01' },
    { branch: 'branch-1', cutoff: '2026-02-30' },
    { branch: 'x'.repeat(129), cutoff: '2026-02-01' },
  ])('rejects invalid controls before any read', async (params) => {
    expect(await html(params)).toContain('role="alert"');
    expectOnlyTheBranchList();
  });

  it('reads the guarded report once and renders per-currency exact coverage', async () => {
    mocks.financialStatements.mockResolvedValue(
      report([
        account('CASH', 'PKR', '900719925474099301'),
        account('BANK', 'PKR', '9'),
        account('ACCOUNTS_PAYABLE', 'PKR', '-300'),
        account('GOODS_RECEIVED_ACCRUAL', 'PKR', '-100'),
        account('CASH', 'USD', '50'),
        account('ACCOUNTS_PAYABLE', 'USD', '-200'),
      ])
    );
    const output = await html(query);
    expect(mocks.financialStatements).toHaveBeenCalledTimes(1);
    expect(mocks.financialStatements).toHaveBeenCalledWith({
      branchId: 'branch-1',
      from: '2026-02-01T00:00:00.000Z',
      to: '2026-02-02T00:00:00.000Z',
      page: 1,
    });
    expect(mocks.mutation).not.toHaveBeenCalled();
    expect(output).toContain('9007199254740993.01');
    expect(output).toContain('9007199254740993.10 / 4.00');
    expect(output).toContain('2251799813685248.2750');
    expect(output).toContain('0.50 / 2.00');
    expect(output).toContain('0.2500');
    expect(output).toContain('Export KPI CSV');
    expect(output).toMatch(/Retrieved\s+2 Feb 2026, 3:04 AM UTC/);
    expect(output).not.toContain('finance_journal_lines');
    expect(output).not.toContain('Infinity');
  });

  it('explains the coverage formula in plain words, never as account codes', async () => {
    mocks.financialStatements.mockResolvedValue(report([account('CASH', 'PKR', '10')]));
    const output = await html(query);
    expect(output).toContain('Coverage = (cash + bank)');
    expect(output).not.toMatch(/\bCASH\b|\bBANK\b/);
    mocks.financialStatements.mockResolvedValue(report([account('INVENTORY', 'PKR', '10')]));
    const empty = await html(query);
    expect(empty).toContain('No posted cash, bank, accounts payable');
    expect(empty).not.toMatch(/\bCASH\b|\bBANK\b/);
  });

  it('shows unavailable coverage and flags for zero, missing and unusual balances', async () => {
    mocks.financialStatements.mockResolvedValue(
      report([
        account('CASH', 'PKR', '-5'),
        account('ACCOUNTS_PAYABLE', 'PKR', '7'),
        account('CASH', 'USD', '10'),
      ])
    );
    const output = await html(query);
    expect(output).toContain('Unavailable: liabilities ≤ 0');
    expect(output).toContain('Unavailable: no liabilities');
    expect(output).toContain('Negative cash');
    expect(output).toContain('Debit payables');
    expect(output).not.toContain('Infinity');
    expect(output).not.toContain('NaN');
  });

  it('renders an explicit empty state without an export', async () => {
    mocks.financialStatements.mockResolvedValue(report([account('INVENTORY', 'PKR', '10')]));
    const output = await html(query);
    expect(output).toContain('No posted cash or liability balances');
    expect(output).not.toContain('Export KPI CSV');
  });

  it('maps authorization failures to denied without showing data', async () => {
    mocks.financialStatements.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    const output = await html(query);
    expect(output).toContain('Posted cash coverage unavailable');
    expect(output).not.toContain('Coverage by recorded currency');
    mocks.resolveTenantActor.mockResolvedValue(null);
    expect(await html(query)).toContain('Posted cash coverage unavailable');
  });

  it.each([
    ['source error', () => mocks.financialStatements.mockRejectedValue(new Error('db down'))],
    [
      'invalid balance',
      () => mocks.financialStatements.mockResolvedValue(report([account('CASH', 'PKR', '1.5')])),
    ],
    [
      'foreign organization',
      () =>
        mocks.financialStatements.mockResolvedValue(
          report([], { scope: { organizationId: 'org-2', branchId: 'branch-1' } })
        ),
    ],
    [
      'other branch',
      () =>
        mocks.financialStatements.mockResolvedValue(
          report([], { scope: { organizationId: 'org-1', branchId: 'branch-2' } })
        ),
    ],
    [
      'wrong cutoff',
      () =>
        mocks.financialStatements.mockResolvedValue(
          report([], { to: new Date('2026-03-01T00:00:00.000Z') })
        ),
    ],
  ])('fails closed on %s', async (_label, arrange) => {
    arrange();
    const output = await html(query);
    expect(output).toContain('Posted-ledger source unavailable');
    expect(output).not.toContain('Coverage by recorded currency');
  });

  it('reads the cutoff day on the organization clock and names the zone', async () => {
    mocks.resolveTenantActor.mockResolvedValue({
      ...actor,
      organization: { id: 'org-1', timezone: 'Asia/Karachi' },
    });
    const output = await html({ branch: 'branch-1', cutoff: '2026-02-01' });
    // 1 February in PKT ends at 19:00 UTC, exclusive.
    expect(mocks.financialStatements).toHaveBeenCalledWith({
      branchId: 'branch-1',
      from: '2026-01-31T19:00:00.000Z',
      to: '2026-02-01T19:00:00.000Z',
      page: 1,
    });
    expect(output).toContain('To (PKT)');
  });

  describe('DEV-103 branch picker', () => {
    it('offers the active branches of the signed-in organization by name, not a typed ID', async () => {
      const output = await html({});
      expect(output).toContain('<select');
      expect(output).toContain('>Main Branch</option>');
      expect(output).toContain('>Gulshan Branch</option>');
      expect(output).not.toContain('Branch ID');
      expect(output).not.toMatch(/<input[^>]*name="branch"/);
    });

    it('selects the requested branch', async () => {
      expect(await html(query)).toMatch(/<option value="branch-1" selected="">/);
    });

    it('shows the prompt, not another branch, for an unlisted branch and leaves it to the router', async () => {
      mocks.financialStatements.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
      const output = await html({ ...query, branch: 'branch-other' });
      expect(output).toContain('<option value="">Choose a branch</option>');
      expect(output).not.toMatch(/<option value="branch-[12]" selected/);
      expect(mocks.financialStatements).toHaveBeenCalledWith(
        expect.objectContaining({ branchId: 'branch-other' })
      );
      expect(output).toContain('Posted cash coverage unavailable');
    });

    it('offers no branches to someone who is not an owner', async () => {
      mocks.createTRPCContext.mockResolvedValue({
        session: { user: { id: 'u', organizationId: 'org-1', role: 'EMPLOYEE' } },
        db: { pharmacyBranch: { findMany: mocks.branches } },
      });
      const output = await html({});
      expect(mocks.branches).not.toHaveBeenCalled();
      expect(output).not.toContain('Main Branch');
    });
  });
});
