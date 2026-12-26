import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { selectFieldControl } from '@/lib/testing/select-field';
import { ClientDetailContent } from './client-detail-content';

const access = vi.hoisted(() => ({
  role: 'ADMIN',
  enabledModules: ['clients', 'projects', 'finance', 'notes'],
}));
vi.mock('@/components/entitlements-provider', () => ({ useEntitlements: () => access }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: access.role } } }),
}));
vi.mock('@/app/(app)/notes/notes-content', () => ({ NotesContent: () => null }));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ reset: vi.fn() }) };
  const client = {
    id: 'sample',
    name: 'Example client',
    status: 'ACTIVE',
    contacts: [{ id: 'contact', name: 'Example Contact', isPrimary: false }],
    invoices: [],
    projects: [{ id: 'alpha', name: 'Atlas' }],
    contracts: [{ id: 'agreement', title: 'Service', status: 'SIGNED', currency: 'PKR' }],
  };
  return {
    trpc: {
      useUtils: () => ({}),
      clients: {
        getById: { useQuery: () => ({ data: client }) },
        contractedValue: { useQuery: () => ({ data: [] }) },
        addContact: mutation,
        updateContact: mutation,
        deleteContact: mutation,
        update: mutation,
        delete: mutation,
        addContract: mutation,
        updateContract: mutation,
        setContractStatus: mutation,
        deleteContract: mutation,
        generateInvoiceFromContract: mutation,
        sweepExpiredContracts: mutation,
      },
    },
  };
});

describe('client contract dropdowns', () => {
  it('keeps contracts usable without licensed project, finance and notes integrations', () => {
    const modules = access.enabledModules;
    access.enabledModules = ['clients'];
    try {
      render(<ClientDetailContent clientId="sample" />);
      for (const name of [/Projects/, /Invoices/, /Notes/]) {
        expect(screen.queryByRole('tab', { name })).toBeNull();
      }
      fireEvent.click(screen.getByRole('tab', { name: 'Contracts (1)' }));
      fireEvent.click(screen.getByRole('button', { name: 'New Contract' }));
      expect(screen.getByRole('combobox', { name: 'Contract value currency' })).toBeVisible();
      expect(screen.queryByRole('combobox', { name: 'Linked Project' })).toBeNull();
      expect(screen.queryByRole('button', { name: /Generate invoice/i })).toBeNull();
    } finally {
      access.enabledModules = modules;
    }
  });
  it.each([
    ['Status', 'DRAFT'],
    ['Contract value currency', 'USD'],
    ['Linked Project', ''],
    ['Contract status', 'SIGNED'],
  ])('exposes %s independently of the selected option', (name, value) => {
    render(<ClientDetailContent clientId="sample" />);
    fireEvent.click(screen.getByRole('tab', { name: 'Contracts (1)' }));
    fireEvent.click(screen.getByRole('button', { name: 'New Contract' }));

    const trigger = screen.getByRole('combobox', { name });
    expect(trigger).toBeVisible();
    expect(selectFieldControl(trigger)).toHaveValue(value);
  });
});

it('shows contacts to employees without offering admin changes', () => {
  access.role = 'EMPLOYEE';
  try {
    render(<ClientDetailContent clientId="sample" />);
    expect(screen.queryByRole('button', { name: 'Edit' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete client' })).toBeNull();
    fireEvent.click(screen.getByRole('tab', { name: /Contacts/ }));
    expect(screen.getByText('Example Contact')).toBeVisible();
    expect(
      screen.queryByRole('button', { name: /Add Contact|Set primary|Edit|Delete/ })
    ).toBeNull();
  } finally {
    access.role = 'ADMIN';
  }
});
