import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

import { selectFieldControl } from '@/lib/testing/select-field';
import { ClientDetailContent } from './client-detail-content';

vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: 'ADMIN' } } }),
}));
vi.mock('@/app/(app)/notes/notes-content', () => ({ NotesContent: () => null }));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ reset: vi.fn() }) };
  const client = {
    id: 'sample',
    name: 'Example client',
    status: 'ACTIVE',
    contacts: [],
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
