import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { beforeEach, expect, it, vi } from 'vitest';
import { FinanceContent } from './finance-content';

vi.mock('./operational-finance', () => ({ OperationalFinance: () => null }));

const queries = vi.hoisted(() => ({
  pnl: vi.fn(),
  chart: vi.fn(),
  retry: vi.fn(),
  failed: false,
  cached: true,
  free: false,
  outstanding: 0,
}));

beforeEach(() => {
  vi.clearAllMocks();
  queries.failed = false;
  queries.cached = true;
  queries.free = false;
  queries.outstanding = 0;
});

const saveTransaction = vi.hoisted(() => vi.fn<(onSuccess: () => void) => void>());

vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ enabledModules: ['finance', 'projects', 'clients'] }),
  useWorkspaceTimeZone: () => 'UTC',
}));
vi.mock('./invoices-tab', () => ({ InvoicesTab: () => null }));
vi.mock('@/components/finance/invoice-manage-panel', () => ({ InvoiceManagePanel: () => null }));
vi.mock('@/lib/trpc', () => {
  const date = new Date('2026-12-10T00:00:00Z');
  const empty = { useQuery: () => ({ data: [] }) };
  const mutation = { useMutation: () => ({}) };
  const expense = {
    type: 'EXPENSE',
    amount: 20,
    currency: 'USD',
    category: 'HOSTING',
    date,
    project: null,
    client: null,
  };
  return {
    trpc: {
      useUtils: () => ({
        dashboard: {
          getStats: { invalidate: vi.fn() },
          getRevenueChart: { invalidate: queries.chart },
        },
        finance: {
          getPnlReport: { invalidate: queries.pnl },
          getBudgetVsActuals: { invalidate: vi.fn() },
          getTransactions: { invalidate: vi.fn() },
          getFinancialSummary: { invalidate: vi.fn() },
        },
      }),
      clients: { getAll: empty },
      projects: { getAll: empty },
      finance: {
        getFinancialSummary: {
          useQuery: () => ({
            data: {
              monthlyIncome: [],
              monthlyExpense: [],
              monthlyProfit: [],
              totalOutstanding: [],
              outstandingCount: queries.outstanding,
              unsupported: [],
            },
          }),
        },
        getTransactions: {
          useQuery: () => ({
            isError: queries.failed,
            refetch: queries.retry,
            data: !queries.cached
              ? undefined
              : [
                  { ...expense, id: 'manual', description: 'Synthetic hosting' },
                  {
                    ...expense,
                    id: 'linked',
                    type: 'INCOME',
                    description: 'Synthetic payment revenue',
                    paymentId: 'payment',
                  },
                ],
          }),
        },
        getInvoices: {
          useQuery: () => ({
            data: [
              {
                id: 'invoice',
                invoiceNumber: 'SYNTH-001',
                status: 'SENT',
                currency: 'USD',
                total: queries.free ? 0 : 100,
                amountPaid: queries.free ? 0 : 20,
                balance: queries.free ? 0 : 80,
                client: { name: 'Synthetic client' },
                payments: queries.free
                  ? []
                  : [{ id: 'payment', amount: 20, currency: 'USD', paidAt: date }],
              },
            ],
          }),
        },
        getRecurringExpenses: empty,
        getBudgetVsActuals: empty,
        createRecurringExpense: mutation,
        deleteRecurringExpense: mutation,
        postDueRecurringExpenses: mutation,
        createTransaction: {
          useMutation: ({ onSuccess }: { onSuccess: () => void }) => ({
            mutate: () => saveTransaction(onSuccess),
          }),
        },
        deleteTransaction: mutation,
        updateTransaction: mutation,
        markOverdueInvoices: mutation,
        addPayment: mutation,
        deletePayment: mutation,
      },
    },
  };
});

function openButton(name: string | RegExp) {
  fireEvent.click(screen.getByRole('button', { name }));
}

function openTab(name: string) {
  fireEvent.click(screen.getByRole('tab', { name }));
}

it.each([
  [0, '0 invoices'],
  [1, '1 invoice'],
  [2, '2 invoices'],
] as const)('displays the correct label for %i outstanding invoices', (count, label) => {
  queries.outstanding = count;
  render(<FinanceContent />);
  expect(screen.getByText(label)).toBeVisible();
});

it.each([false, true])('shows failed transactions and disables export (cached=%s)', (cached) => {
  queries.failed = true;
  queries.cached = cached;
  render(<FinanceContent />);
  expect(screen.getByRole('alert')).toHaveTextContent(/load transactions/);
  expect(screen.queryByText('No transactions found')).not.toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Export CSV' })).toBeDisabled();
  expect(Boolean(screen.queryByText('Synthetic hosting'))).toBe(cached);
  openButton('Retry');
  expect(queries.retry).toHaveBeenCalledOnce();
});

it('does not offer payments on a fully discounted sent invoice', () => {
  queries.free = true;
  render(<FinanceContent />);
  openTab('Invoices');
  openButton(/SYNTH-001/);
  expect(screen.getByText('No payment due')).toBeVisible();
  expect(screen.queryByText('Paid in full')).not.toBeInTheDocument();
  expect(screen.queryByPlaceholderText('0.00')).not.toBeInTheDocument();
});

it('names the manual transaction delete action without exposing it on invoice revenue', () => {
  render(<FinanceContent />);
  expect(
    screen.getByRole('button', { name: 'Delete transaction: Synthetic hosting' })
  ).toBeVisible();
  expect(screen.getAllByRole('button', { name: /^Delete transaction:/ })).toHaveLength(1);
});

it('associates names with the inline transaction date and expense category', () => {
  render(<FinanceContent />);
  openButton('Edit');
  expect(screen.getByLabelText('Date')).toHaveAttribute('type', 'date');
  expect(screen.getByRole('combobox', { name: 'Category' })).toBeVisible();
});

it('associates the new transaction labels with inputs and interactive selects', () => {
  render(<FinanceContent />);
  openButton('Add Transaction');
  expect(screen.getByLabelText('Date')).toHaveAttribute('type', 'date');
  expect(screen.getByRole('spinbutton', { name: 'Amount *' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Description *' })).toBeVisible();
  for (const name of ['Category', 'Project', 'Client']) {
    expect(screen.getByRole('combobox', { name })).toHaveAttribute('data-select-field-trigger');
  }
  openButton('Close new transaction');
  expect(screen.queryByLabelText('Date')).not.toBeInTheDocument();
});

it('exposes the active transaction type and keeps its color in sync with the category field', () => {
  render(<FinanceContent />);
  openButton('Add Transaction');
  const expense = screen.getByRole('button', { name: 'Expense', pressed: true });
  const income = screen.getByRole('button', { name: 'Income', pressed: false });
  expect(expense).toHaveClass('text-destructive', 'bg-destructive/10');

  fireEvent.click(income);
  expect(income).toHaveAttribute('aria-pressed', 'true');
  expect(income).toHaveClass('text-success', 'bg-success/10');
  expect(expense).toHaveAttribute('aria-pressed', 'false');
  expect(screen.queryByRole('combobox', { name: 'Category' })).not.toBeInTheDocument();

  fireEvent.click(expense);
  expect(expense).toHaveAttribute('aria-pressed', 'true');
  expect(screen.getByRole('combobox', { name: 'Category' })).toBeVisible();
});

it.each(['Close new transaction', 'Cancel'])(
  'returns focus to Add Transaction after %s',
  (action) => {
    render(<FinanceContent />);
    const trigger = screen.getByRole('button', { name: 'Add Transaction' });
    fireEvent.click(trigger);
    const dismiss = screen.getByRole('button', { name: action });
    dismiss.focus();
    fireEvent.click(dismiss);
    expect(screen.queryByText('New Transaction')).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
  }
);

it('does not steal focus when a pending transaction save succeeds', () => {
  saveTransaction.mockClear();
  render(<FinanceContent />);
  openButton('Add Transaction');
  fireEvent.change(screen.getByRole('spinbutton', { name: 'Amount *' }), {
    target: { value: '12' },
  });
  fireEvent.change(screen.getByRole('textbox', { name: 'Description *' }), {
    target: { value: 'Synthetic payment' },
  });
  openButton('Save Transaction');
  expect(saveTransaction).toHaveBeenCalledOnce();

  const otherControl = screen.getByRole('button', { name: 'Export CSV' });
  otherControl.focus();
  act(() => saveTransaction.mock.calls[0]![0]());
  expect(screen.queryByText('New Transaction')).not.toBeInTheDocument();
  expect(otherControl).toHaveFocus();
  expect(queries.pnl).toHaveBeenCalledOnce();
  expect(queries.chart).toHaveBeenCalledOnce();
});

it('associates labels with the new recurring expense controls', () => {
  render(<FinanceContent />);
  openTab('Recurring');
  openButton('Add Recurring');
  expect(screen.getByLabelText('Next Due *')).toHaveAttribute('type', 'date');
  expect(screen.getByRole('textbox', { name: 'Name *' })).toBeVisible();
  expect(screen.getByRole('textbox', { name: 'Vendor' })).toBeVisible();
  expect(screen.getByRole('spinbutton', { name: 'Amount *' })).toBeVisible();
  for (const name of ['Category', 'Interval']) {
    expect(screen.getByRole('combobox', { name })).toHaveAttribute('data-select-field-trigger');
  }
  openButton('Close new recurring expense');
  expect(screen.queryByLabelText('Next Due *')).not.toBeInTheDocument();
});

it('associates labels with the invoice payment inputs', () => {
  render(<FinanceContent />);
  openTab('Invoices');
  openButton(/^SYNTH-001/);
  const panel = within(screen.getByRole('tabpanel'));
  expect(panel.getByLabelText('Date')).toHaveAttribute('type', 'date');
  expect(panel.getByRole('spinbutton', { name: 'Amount (USD) *' })).toBeVisible();
  expect(panel.getByRole('textbox', { name: 'Method' })).toBeVisible();
});
