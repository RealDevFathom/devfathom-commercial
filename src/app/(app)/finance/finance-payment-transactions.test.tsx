import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { TRPCClientError } from '@trpc/client';
import { observable } from '@trpc/server/observable';
import { expect, it, vi } from 'vitest';
import { trpc } from '@/lib/trpc';
import { FinanceContent } from './finance-content';

vi.mock('./operational-finance', () => ({ OperationalFinance: () => null }));

vi.mock('./invoices-tab', () => ({ InvoicesTab: () => null }));
vi.mock('@/components/finance/invoice-manage-panel', () => ({ InvoiceManagePanel: () => null }));

const invoiceNumber = 'INV-QA-2826';
const description = `Payment for ${invoiceNumber}`;
const refusedMessage = 'Payment exceeds the outstanding balance of 500.00.';
const date = new Date('2026-12-13T00:00:00Z');
const payment = { id: 'payment-2826', amount: 1000, currency: 'USD', paidAt: date };
const transaction = {
  ...payment,
  id: 'transaction-2826',
  type: 'INCOME',
  description,
  date,
  client: null,
  project: null,
  category: null,
  paymentId: payment.id,
};

function renderFinance({ refuse = false } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { staleTime: 60_000, refetchOnWindowFocus: false, retry: false } },
  });
  let recorded = false;
  const getTransactions = vi.fn(() => (recorded ? [transaction] : []));
  const addPayment = vi.fn((input: unknown) => {
    if (!input) throw new TRPCClientError('Expected payment input');
    if (refuse) throw new TRPCClientError(refusedMessage);
    recorded = true;
    return { payment, balance: 1500, amountPaid: 1000, status: 'SENT' };
  });
  const handlers = {
    'finance.getTransactions': getTransactions,
    'finance.getFinancialSummary': () => null,
    'finance.getInvoices': () => [
      {
        id: 'invoice-2826',
        invoiceNumber,
        status: 'SENT',
        currency: 'USD',
        total: 2500,
        dueDate: date,
        balance: recorded ? 1500 : 2500,
        amountPaid: recorded ? 1000 : 0,
        client: { name: 'Synthetic Agency Client' },
        payments: recorded ? [payment] : [],
      },
    ],
    'finance.addPayment': addPayment,
  };
  const client = trpc.createClient({
    links: [
      () =>
        ({ op }) =>
          observable((observer) => {
            try {
              const handler = handlers[op.path as keyof typeof handlers];
              if (!handler) throw new TRPCClientError(`Unexpected procedure ${op.path}`);
              observer.next({ result: { data: handler(op.input) } });
              observer.complete();
            } catch (error) {
              observer.error(
                error instanceof TRPCClientError ? error : new TRPCClientError(String(error))
              );
            }
          }),
    ],
  });
  render(
    <trpc.Provider client={client} queryClient={queryClient}>
      <QueryClientProvider client={queryClient}>
        <FinanceContent />
      </QueryClientProvider>
    </trpc.Provider>
  );
  return { getTransactions, addPayment };
}

function selectTab(name: 'Invoices' | 'Transactions') {
  fireEvent.click(screen.getByRole('tab', { name }));
}

async function recordPayment() {
  // Prime the fresh Transactions cache before moving to the invoices tab.
  await screen.findByText('No transactions found');
  selectTab('Invoices');
  fireEvent.click(await screen.findByRole('button', { name: new RegExp(invoiceNumber) }));
  const amount = screen.getByPlaceholderText('0.00');
  fireEvent.change(amount, { target: { value: '1000' } });
  fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
  return amount;
}

it('shows the recorded payment once on the first visit to Transactions without a reload', async () => {
  const { addPayment, getTransactions } = renderFinance();
  const amount = await recordPayment();
  await waitFor(() => expect(amount).toHaveDisplayValue(''));
  expect(addPayment).toHaveBeenCalledOnce();

  selectTab('Transactions');
  expect(await screen.findByText(description)).toBeVisible();
  expect(screen.getAllByText(description)).toHaveLength(1);
  expect(getTransactions).toHaveBeenCalledTimes(2);

  selectTab('Invoices');
  selectTab('Transactions');
  expect(screen.getAllByText(description)).toHaveLength(1);
});

it('does not add or refresh a ledger row when the server refuses the payment', async () => {
  const { addPayment, getTransactions } = renderFinance({ refuse: true });
  await recordPayment();
  expect(await screen.findByText(refusedMessage)).toBeVisible();
  expect(addPayment).toHaveBeenCalledOnce();

  selectTab('Transactions');
  expect(await screen.findByText('No transactions found')).toBeVisible();
  expect(screen.queryByText(description)).not.toBeInTheDocument();
  expect(getTransactions).toHaveBeenCalledOnce();
});

it('reuses a payment key after an error and changes it when the amount is edited', async () => {
  const { addPayment } = renderFinance({ refuse: true });
  const amount = await recordPayment();
  await screen.findByText(refusedMessage);
  const submit = () => fireEvent.click(screen.getByRole('button', { name: /^Add$/ }));
  submit();
  await waitFor(() => expect(addPayment).toHaveBeenCalledTimes(2));
  await screen.findByText(refusedMessage);
  fireEvent.change(amount, { target: { value: '400' } });
  submit();
  await waitFor(() => expect(addPayment).toHaveBeenCalledTimes(3));
  await screen.findByText(refusedMessage);
  const keys = addPayment.mock.calls.map(
    ([input]) => (input as { idempotencyKey: string }).idempotencyKey
  );
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/i);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
