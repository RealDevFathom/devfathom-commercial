import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { InvoiceManagePanel } from './invoice-manage-panel';

const mocks = vi.hoisted(() => ({ mutate: vi.fn(), savedClient: true, standalone: false }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      finance: {
        getInvoices: { invalidate: vi.fn() },
        getFinancialSummary: { invalidate: vi.fn() },
      },
    }),
    finance: {
      getInvoices: {
        useQuery: () => ({
          data: [
            {
              id: 'invoice-1',
              invoiceNumber: 'INV-1',
              status: 'DRAFT',
              currency: 'PKR',
              total: 95,
              tax: 5,
              discount: 10,
              dueDate: '2026-12-01',
              notes: 'Due on receipt',
              items: [{ description: 'Work', quantity: 1, rate: 100, amount: 100 }],
              client: mocks.savedClient ? { name: 'Acme' } : undefined,
              standalone: mocks.standalone,
              billingName: 'Acme',
              billingEmail: null,
              project: null,
            },
          ],
          isLoading: false,
        }),
      },
      updateInvoice: { useMutation: () => ({ mutate: mocks.mutate, isPending: false }) },
      sendInvoiceEmail: { useMutation: () => ({ mutate: vi.fn(), isPending: false }) },
    },
  },
}));
afterEach(cleanup);
beforeEach(() => {
  mocks.mutate.mockClear();
  mocks.savedClient = true;
  mocks.standalone = false;
});

describe('invoice edit adjustments', () => {
  function open() {
    render(<InvoiceManagePanel />);
    fireEvent.click(screen.getByRole('button', { name: /INV-1/, expanded: false }));
  }
  it('keeps a linked invoice editable without access to the CRM contact', () => {
    mocks.savedClient = false;
    open();
    expect(screen.getByText('Acme')).toBeInTheDocument();
    expect(screen.queryByTitle('Email this invoice to the recipient')).not.toBeInTheDocument();
    expect(screen.queryByLabelText('Billing name *')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeEnabled();
  });

  it('lets the user add an email address to a standalone bill', () => {
    mocks.savedClient = false;
    mocks.standalone = true;
    open();
    expect(screen.getByTitle('Edit this invoice to add a billing email')).toBeDisabled();
    expect(screen.getByLabelText('Billing name *')).toHaveValue('Acme');
    fireEvent.change(screen.getByLabelText('Billing email (optional)'), {
      target: { value: 'accounts@example.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ billingName: 'Acme', billingEmail: 'accounts@example.test' })
    );
  });
  it('associates the due date and notes with their labels', () => {
    open();
    expect(screen.getByLabelText('Due date *')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Notes')).toBeInTheDocument();
  });

  it.each(['', 'New terms'])('saves edited notes %j without shifting the due date', (notes) => {
    open();
    const input = screen.getByLabelText('Notes');
    expect(input).toHaveValue('Due on receipt');
    expect(screen.getByLabelText('Due date *')).toHaveValue('2026-12-01');
    fireEvent.change(input, { target: { value: notes } });
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ notes, dueDate: new Date('2026-12-01T00:00:00Z') })
    );
  });

  it('loads persisted adjustments and saves an edited discount with a matching preview', () => {
    open();
    expect(screen.getByLabelText('Tax (PKR)')).toHaveValue(5);
    expect(screen.getByLabelText('Discount (PKR)')).toHaveValue(10);
    fireEvent.change(screen.getByLabelText('Discount (PKR)'), { target: { value: '20' } });
    expect(screen.getByText('Total').nextElementSibling).toHaveTextContent('Rs 85');
    fireEvent.click(screen.getByRole('button', { name: 'Save changes' }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'invoice-1', tax: 5, discount: 20 })
    );
  });
  it('blocks an excessive discount without discarding the input', () => {
    open();
    fireEvent.change(screen.getByLabelText('Discount (PKR)'), { target: { value: '101' } });
    expect(screen.getByRole('alert')).toHaveTextContent('Discount cannot exceed the subtotal');
    expect(screen.getByRole('button', { name: 'Save changes' })).toBeDisabled();
    expect(screen.getByLabelText('Discount (PKR)')).toHaveValue(101);
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
});
