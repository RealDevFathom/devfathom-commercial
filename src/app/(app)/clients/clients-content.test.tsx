import { fireEvent, render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { ClientsContent } from './clients-content';

const { mutate, access, clientsQuery } = vi.hoisted(() => ({
  mutate: vi.fn(),
  access: { role: 'ADMIN' },
  clientsQuery: vi.fn(),
}));

vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ enabledModules: ['projects', 'finance'] }),
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: access.role } } }),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ clients: { getAll: { invalidate: vi.fn() } } }),
    clients: {
      getAll: { useQuery: clientsQuery },
      create: { useMutation: () => ({ mutate, isPending: false }) },
    },
  },
}));

function startClientDraft() {
  render(<ClientsContent />);
  fireEvent.click(screen.getByRole('button', { name: 'Add Client' }));
  const company = screen.getByPlaceholderText('Acme Corp');
  fireEvent.change(company, { target: { value: 'Example Agency Client' } });
  return {
    company,
    name: screen.getByPlaceholderText('Name', { exact: true }),
    email: screen.getByPlaceholderText('Email', { exact: true }),
    submit: screen.getByRole('button', { name: 'Create Client' }),
  };
}

describe('client creation', () => {
  beforeEach(() => {
    mutate.mockClear();
    access.role = 'ADMIN';
    clientsQuery.mockReturnValue({ data: [], isLoading: false });
  });

  it('does not offer client creation to employees', () => {
    access.role = 'EMPLOYEE';
    render(<ClientsContent />);
    expect(screen.queryByRole('button', { name: 'Add Client' })).toBeNull();
    expect(screen.queryByText(/Add your first client/)).toBeNull();
  });

  it('offers a retry instead of an empty list and keeps cached clients visible', () => {
    const refetch = vi.fn();
    clientsQuery.mockReturnValue({ isError: true, refetch });
    const view = render(<ClientsContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('clients');
    expect(screen.queryByText(/No clients|0 clients/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(refetch).toHaveBeenCalledOnce();

    clientsQuery.mockReturnValue({
      isError: true,
      refetch,
      data: [
        {
          id: 'client',
          name: 'Example client',
          status: 'ACTIVE',
          contacts: [],
          _count: { projects: 1, invoices: 0 },
          totalRevenue: [],
        },
      ],
    });
    view.rerender(<ClientsContent />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    expect(screen.getByText('Example client')).toBeInTheDocument();
  });

  it.each(['', '   '])('preserves a contact email when the name is %j', (blankName) => {
    const { company, name, email, submit } = startClientDraft();
    fireEvent.change(name, { target: { value: blankName } });
    fireEvent.change(email, { target: { value: 'contact@example.test' } });
    fireEvent.click(submit);

    expect(mutate).not.toHaveBeenCalled();
    expect(screen.getByRole('alert')).toHaveTextContent('Enter a contact name to save this email.');
    expect(company).toHaveValue('Example Agency Client');
    expect(email).toHaveValue('contact@example.test');
    expect(name).toHaveFocus();
    expect(name).toHaveAttribute('aria-invalid', 'true');
    expect(name).toHaveAccessibleDescription('Enter a contact name to save this email.');

    fireEvent.change(name, { target: { value: '  Example Contact  ' } });
    expect(name).not.toHaveAttribute('aria-invalid', 'true');
    fireEvent.click(submit);

    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        name: 'Example Agency Client',
        contacts: [{ name: 'Example Contact', email: 'contact@example.test', isPrimary: true }],
      })
    );
  });

  it('submits a named primary contact without requiring a retry', () => {
    const { name, email, submit } = startClientDraft();
    fireEvent.change(name, { target: { value: 'Example Contact' } });
    fireEvent.change(email, { target: { value: 'contact@example.test' } });
    fireEvent.click(submit);

    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        contacts: [{ name: 'Example Contact', email: 'contact@example.test', isPrimary: true }],
      })
    );
  });

  it('still creates a client without a primary contact', () => {
    const { submit } = startClientDraft();
    fireEvent.click(submit);

    expect(mutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ name: 'Example Agency Client', contacts: [] })
    );
  });
});
