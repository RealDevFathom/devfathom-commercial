import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TRPCError } from '@trpc/server';
const mocks = vi.hoisted(() => ({
  branches: vi.fn(),
  ledger: vi.fn(),
  sendReminder: vi.fn(),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: vi.fn().mockResolvedValue({}) }));
import { createTRPCContext } from '@/server/trpc';
vi.mock('./khata-router', () => ({ pharmacyKhataRouter: { createCaller: () => mocks } }));
import KhataPage from './page';
import KhataLoading from './loading';

beforeEach(() => {
  vi.clearAllMocks();
  mocks.branches.mockResolvedValue([
    { id: 'branch-a', name: 'Main' },
    { id: 'branch-b', name: 'Gulberg' },
  ]);
  mocks.ledger.mockResolvedValue({
    truncated: false,
    totals: { owedMinor: 250_000, owingCount: 1, overdueCount: 1 },
    accounts: [
      {
        id: 'fam-a',
        displayName: 'Ahmed household',
        payerName: 'Ahmed',
        phoneLast4: '4567',
        balanceMinor: 250_000,
        creditLimitMinor: 300_000,
        lastPaymentAt: new Date('2026-11-01T09:00:00Z'),
        oldestOverdueAt: new Date('2026-10-05T00:00:00Z'),
      },
      {
        id: 'fam-c',
        displayName: 'Clear household',
        payerName: 'Chaudhry',
        phoneLast4: null,
        balanceMinor: 0,
        creditLimitMinor: 0,
        lastPaymentAt: null,
        oldestOverdueAt: null,
      },
    ],
  });
});
afterEach(cleanup);
async function show(params: Record<string, string> = {}) {
  render(await KhataPage({ searchParams: Promise.resolve(params) }));
}

describe('DEV-730 Khata page', () => {
  it('shows who owes what: name, phone, balance, limit, last payment and actions', async () => {
    await show();
    expect(screen.getByRole('heading', { level: 1, name: 'Khata' })).toBeInTheDocument();
    expect(mocks.ledger).toHaveBeenCalledWith({ branchId: 'branch-a' });
    const table = screen.getByRole('table');
    for (const column of ['Account', 'Phone', 'Balance', 'Limit', 'Last payment', 'Status'])
      expect(within(table).getByRole('columnheader', { name: column })).toBeInTheDocument();
    const row = within(table).getByRole('row', { name: /Ahmed household/ });
    for (const text of [
      'Payer: Ahmed',
      'ending 4567',
      'PKR 2500.00',
      'PKR 3000.00',
      '2026-11-01',
      'Overdue since 2026-10-05',
    ])
      expect(within(row).getByText(text)).toBeInTheDocument();
    expect(
      within(row).getByRole('link', { name: 'Collect payment from Ahmed household at the counter' })
    ).toHaveAttribute('href', '/pharmacy/counter?branchId=branch-a&khataAccountId=fam-a');
    expect(
      within(row).getByRole('button', { name: 'Send reminder to Ahmed household' })
    ).toHaveAttribute('type', 'submit');
    const clear = within(table).getByRole('row', { name: /Clear household/ });
    expect(within(clear).getByText('No payment yet')).toBeInTheDocument();
    expect(within(clear).getByText('Nothing owed')).toBeInTheDocument();
    expect(within(clear).queryByRole('button')).not.toBeInTheDocument();
    expect(screen.getByText('Total owed').parentElement).toHaveTextContent('PKR 2500.00');
  });

  it('P34: shows branch totals over every account, not the sum of the visible page', async () => {
    const ledger = await mocks.ledger();
    mocks.ledger.mockResolvedValueOnce({
      ...ledger,
      truncated: true,
      totals: { owedMinor: 1_007_777, owingCount: 501, overdueCount: 37 },
    });
    await show();
    expect(screen.getByText('Total owed').parentElement).toHaveTextContent('PKR 10077.77');
    expect(screen.getByText('Accounts owing').parentElement).toHaveTextContent('501');
    expect(screen.getByText('Overdue accounts').parentElement).toHaveTextContent('37');
    expect(screen.getByText(/Showing the first 500 accounts by name/)).toHaveTextContent(
      'The totals above count every account on this branch.'
    );
  });

  it('reports the action outcome carried on the redirect', async () => {
    await show({ notice: 'reminder-no-consent' });
    expect(screen.getByRole('alert')).toHaveTextContent('has not consented');
    cleanup();
    await show({ notice: 'reminder-quiet-hours' });
    expect(screen.getByRole('alert')).toHaveTextContent('only between 9 am and 10 pm');
    cleanup();
    await show({ notice: 'reminder-sent' });
    expect(screen.getAllByRole('status')[0]).toHaveTextContent('WhatsApp reminder sent');
    cleanup();
    // There is no in-page payment form: money is taken only at the counter.
    await show({ accountId: 'fam-a' });
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
  });

  it('explains an empty branch', async () => {
    mocks.ledger.mockResolvedValue({
      accounts: [],
      truncated: false,
      totals: { owedMinor: 0, owingCount: 0, overdueCount: 0 },
    });
    await show();
    expect(screen.getByRole('status')).toHaveTextContent('No Khata accounts on this branch yet');
  });

  it('rejects a forged branch before reading balances', async () => {
    await show({ branchId: 'foreign' });
    expect(screen.getByRole('alert')).toHaveTextContent('could not be loaded');
    expect(mocks.ledger).not.toHaveBeenCalled();
  });

  it('explains permission denial and exposes no accounts', async () => {
    mocks.branches.mockRejectedValue(new TRPCError({ code: 'FORBIDDEN' }));
    await show();
    expect(screen.getByRole('alert')).toHaveTextContent('You do not have access to Khata');
    expect(screen.getByRole('alert')).toHaveTextContent('ask the owner');
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute(
      'href',
      '/dashboard'
    );
    expect(screen.queryByRole('link', { name: /retry/i })).not.toBeInTheDocument();
    expect(screen.queryByText('Ahmed household')).not.toBeInTheDocument();
  });

  it('has a textual loading state', () => {
    const { container } = render(<KhataLoading />);
    expect(screen.queryByRole('main')).not.toBeInTheDocument();
    expect(container.querySelector('[aria-busy="true"]')).not.toBeNull();
    expect(screen.getByRole('status')).toHaveTextContent('Loading branch balances');
  });
});

describe('DEV-943 Khata dates use the shop’s day', () => {
  it.each([
    // 19:30 UTC is already the next day in Karachi; 18:59 UTC is still the same day.
    ['Asia/Karachi', '2026-11-01T19:30:00Z', '2026-11-02', '2026-10-05T19:30:00Z', '2026-10-06'],
    ['Asia/Karachi', '2026-11-01T18:59:00Z', '2026-11-01', '2026-10-05T18:59:00Z', '2026-10-05'],
    // A UTC organisation keeps the UTC day, exactly as before.
    ['UTC', '2026-11-01T19:30:00Z', '2026-11-01', '2026-10-05T19:30:00Z', '2026-10-05'],
  ])('in %s a payment at %s reads %s', async (timezone, paidAt, paidDay, overdueAt, overdueDay) => {
    vi.mocked(createTRPCContext).mockResolvedValueOnce({
      organization: { timezone },
    } as never);
    const ledger = await mocks.ledger();
    mocks.ledger.mockResolvedValueOnce({
      ...ledger,
      accounts: [
        {
          ...ledger.accounts[0],
          lastPaymentAt: new Date(paidAt),
          oldestOverdueAt: new Date(overdueAt),
        },
      ],
    });
    await show();
    const row = within(screen.getByRole('table')).getByRole('row', { name: /Ahmed household/ });
    expect(within(row).getByText(paidDay)).toBeInTheDocument();
    expect(within(row).getByText(`Overdue since ${overdueDay}`)).toBeInTheDocument();
  });
});
