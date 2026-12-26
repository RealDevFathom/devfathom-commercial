import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CreateInvoiceForm, InvoicesTab } from './invoices-tab';
import type { InvoiceStatusValue } from '@/lib/finance/invoice-status';

const mocks = vi.hoisted(() => ({
  enabledModules: ['finance', 'clients', 'projects'],
  mutate: vi.fn(),
  invalidate: vi.fn(),
  balance: 100,
  status: 'PAID' as InvoiceStatusValue,
}));

vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ enabledModules: mocks.enabledModules }),
}));

vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: () => ({
    getTotalSize: () => 65,
    getVirtualItems: () => [{ index: 0, start: 0 }],
    measureElement: vi.fn(),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ finance: { getInvoices: { invalidate: mocks.invalidate } } }),
    clients: { getAll: { useQuery: () => ({ data: [{ id: 'client-1', name: 'Acme' }] }) } },
    projects: { getAll: { useQuery: () => ({ data: [] }) } },
    finance: {
      getInvoices: {
        useQuery: () => ({
          data: [
            {
              id: 'invoice-1',
              invoiceNumber: 'INV-1',
              status: mocks.status,
              currency: 'USD',
              total: 100,
              balance: mocks.balance,
              dueDate: '2026-11-01',
              client: { name: 'Acme' },
              project: null,
            },
          ],
          isLoading: false,
        }),
      },
      updateInvoiceStatus: { useMutation: () => ({ mutate: mocks.mutate }) },
      createInvoice: {
        useMutation: () => ({ mutate: mocks.mutate, isPending: false }),
      },
    },
  },
}));

afterEach(() => {
  mocks.balance = 100;
  mocks.enabledModules = ['finance', 'clients', 'projects'];
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('invoice status menu', () => {
  it('dismisses on Escape, restores focus, and excludes overdue after the balance reaches zero', async () => {
    mocks.status = 'SENT';
    mocks.balance = 0;
    render(<InvoicesTab />);
    const trigger = screen.getByRole('button', { name: 'Status for INV-1: Sent' });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    const menu = await screen.findByRole('menu');
    expect(screen.queryByRole('menuitem', { name: 'Overdue' })).not.toBeInTheDocument();
    fireEvent.keyDown(menu, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('menu')).not.toBeInTheDocument());
    expect(trigger).toHaveFocus();
  });

  it('shows allowed statuses and applies the chosen status to the matching invoice', async () => {
    mocks.status = 'SENT';
    render(<InvoicesTab />);
    const trigger = screen.getByRole('button', { name: 'Status for INV-1: Sent' });
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });

    const overdue = await screen.findByRole('menuitem', { name: 'Overdue' });
    expect(screen.queryByRole('menuitem', { name: 'Paid' })).not.toBeInTheDocument();
    fireEvent.click(overdue);
    expect(mocks.mutate).toHaveBeenCalledWith({ id: 'invoice-1', status: 'OVERDUE' });
  });
});

describe('CreateInvoiceForm', () => {
  beforeEach(() => {
    mocks.mutate.mockClear();
  });

  it('names the close button and associates the invoice fields with their labels', () => {
    const onClose = vi.fn();
    render(<CreateInvoiceForm onClose={onClose} />);

    expect(screen.getByRole('combobox', { name: 'Saved client' })).toBeInTheDocument();
    expect(screen.getByRole('combobox', { name: 'Project' })).toBeInTheDocument();
    expect(screen.getByLabelText('Due Date *')).toHaveAttribute('type', 'date');
    expect(screen.getByLabelText('Notes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Close new invoice form' }));
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('creates a PKR invoice with a billing contact when only Finance is enabled', () => {
    mocks.enabledModules = ['finance'];
    render(<CreateInvoiceForm onClose={vi.fn()} />);
    expect(screen.queryByRole('combobox', { name: 'Saved client' })).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Project' })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText('Billing name *'), {
      target: { value: '  Maya Khan  ' },
    });
    const email = screen.getByLabelText('Billing email (optional)');
    fireEvent.change(email, { target: { value: 'nope' } });
    fireEvent.change(selectFieldControl(screen.getByRole('combobox', { name: 'Currency' })), {
      target: { value: 'PKR' },
    });
    fireEvent.change(screen.getByLabelText('Due Date *'), { target: { value: '2026-12-01' } });
    fireEvent.change(screen.getByPlaceholderText('Description'), { target: { value: 'Service' } });
    fireEvent.change(screen.getByPlaceholderText('Rate'), { target: { value: '2500' } });
    const create = screen.getByRole('button', { name: 'Create Invoice' });
    expect(create).toBeDisabled();
    expect(email).toHaveAttribute('aria-invalid', 'true');
    fireEvent.change(email, { target: { value: 'maya@example.com' } });
    fireEvent.click(create);
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        billingName: 'Maya Khan',
        billingEmail: 'maya@example.com',
        currency: 'PKR',
        total: 2500,
      })
    );
    expect(mocks.mutate.mock.calls[0][0]).not.toHaveProperty('clientId');
  });

  it('keeps the only line item and prevents an empty invoice submission', () => {
    render(<CreateInvoiceForm onClose={vi.fn()} />);

    const removeButton = screen.getByRole('button', { name: 'Remove line item' });
    expect(removeButton).toBeDisabled();

    fireEvent.click(removeButton);
    expect(screen.getByPlaceholderText('Description')).toBeInTheDocument();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });

  it('allows a line item to be removed when another line remains', () => {
    render(<CreateInvoiceForm onClose={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'Add line item' }));
    const removeButtons = screen.getAllByRole('button', { name: 'Remove line item' });
    expect(removeButtons).toHaveLength(2);
    expect(removeButtons[0]).toBeEnabled();

    fireEvent.click(removeButtons[0]);
    expect(screen.getAllByPlaceholderText('Description')).toHaveLength(1);
    expect(screen.getByRole('button', { name: 'Remove line item' })).toBeDisabled();
  });
});

describe('invoice create adjustments', () => {
  beforeEach(() => mocks.mutate.mockClear());
  function fillForm() {
    const { container } = render(<CreateInvoiceForm onClose={vi.fn()} />);
    fireEvent.change(selectFieldControl(screen.getAllByRole('combobox')[0]), {
      target: { value: 'client-1' },
    });
    fireEvent.change(container.querySelector('input[type="date"]')!, {
      target: { value: '2026-12-01' },
    });
    fireEvent.change(screen.getByPlaceholderText('Description'), {
      target: { value: 'Consulting' },
    });
    fireEvent.change(screen.getByPlaceholderText('Rate'), { target: { value: '1.005' } });
  }
  it('focuses the first incomplete line and describes its missing value', () => {
    fillForm();
    const description = screen.getByPlaceholderText('Description');
    fireEvent.change(description, { target: { value: '   ' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create Invoice' }));
    expect(mocks.mutate).not.toHaveBeenCalled();
    expect(description).toHaveFocus();
    expect(description).toHaveAccessibleDescription('Line 1. Enter a description.');
    fireEvent.change(description, { target: { value: ' Design ' } });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Create Invoice' }));
    expect(mocks.mutate.mock.calls[0][0].items[0].description).toBe('Design');
  });

  it('previews and submits nonzero tax and discount with rounded amounts', () => {
    fillForm();
    fireEvent.change(screen.getByLabelText('Tax (USD)'), { target: { value: '0.005' } });
    fireEvent.change(screen.getByLabelText('Discount (USD)'), { target: { value: '0.005' } });
    expect(screen.getByText('Total').nextElementSibling).toHaveTextContent('$1.01');
    fireEvent.click(screen.getByRole('button', { name: 'Create Invoice' }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        subtotal: 1.01,
        tax: 0.01,
        discount: 0.01,
        total: 1.01,
        items: [{ description: 'Consulting', quantity: 1, rate: 1.005, amount: 1.01 }],
      })
    );
  });
  it.each(['-1', '1.02', '10000000000'])(
    'blocks invalid discount %s and preserves its value',
    (discount) => {
      fillForm();
      fireEvent.change(screen.getByLabelText('Discount (USD)'), { target: { value: discount } });
      expect(screen.getByRole('alert')).toBeInTheDocument();
      expect(screen.getByLabelText('Discount (USD)')).toHaveValue(Number(discount));
      expect(screen.getByRole('button', { name: 'Create Invoice' })).toBeDisabled();
      expect(mocks.mutate).not.toHaveBeenCalled();
    }
  );
});
