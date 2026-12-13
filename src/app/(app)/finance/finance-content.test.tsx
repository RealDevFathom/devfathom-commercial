import { fireEvent, render, screen, within } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { FinanceContent } from './finance-content';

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
      useUtils: () => ({}),
      clients: { getAll: empty },
      projects: { getAll: empty },
      finance: {
        getFinancialSummary: { useQuery: () => ({}) },
        getTransactions: {
          useQuery: () => ({
            data: [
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
                total: 100,
                amountPaid: 20,
                balance: 80,
                client: { name: 'Synthetic client' },
                payments: [{ id: 'payment', amount: 20, currency: 'USD', paidAt: date }],
              },
            ],
          }),
        },
        getRecurringExpenses: empty,
        getBudgetVsActuals: empty,
        createRecurringExpense: mutation,
        deleteRecurringExpense: mutation,
        postDueRecurringExpenses: mutation,
        createTransaction: mutation,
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
