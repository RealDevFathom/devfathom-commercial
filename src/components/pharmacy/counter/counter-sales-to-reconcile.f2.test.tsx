import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';

import type { ReconcileSale } from '@/lib/pharmacy/counter-reconcile';

import { CounterSalesToReconcileList } from './counter-sales-to-reconcile';

vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyOffline: {
      recordUnsentOfflineSale: { useMutation: () => ({ isPending: false }) },
    },
  },
}));

const sale: ReconcileSale = {
  recordKey: 'synthetic-reconcile-record',
  deviceId: 'synthetic-till',
  counterName: 'Sample till',
  commandId: 'synthetic-sale',
  sequence: 1,
  receiptNumber: 42,
  soldAt: '2026-11-20T10:15:00.000Z',
  cashierName: null,
  amountMinor: 330,
  cashReceivedMinor: 500,
  sealHash: null,
  lines: [],
};

it('shows the shared export error and lets a successful retry clear it', () => {
  const createObjectURL = vi.fn(() => 'blob:synthetic-export');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const download = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  const settle = vi.fn();
  const view = { loaded: true, settle, reload: vi.fn() };

  try {
    const { rerender } = render(
      <CounterSalesToReconcileList
        view={{ ...view, sales: [{ ...sale, cashReceivedMinor: 500.5 }] }}
        branchId="synthetic-branch"
        online
      />
    );
    const button = screen.getByRole('button', { name: 'Export (CSV)' });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();

    fireEvent.click(button);

    expect(screen.getByRole('alert')).toHaveTextContent(
      'This screen could not be opened. Your work so far is safe. Try again, or tell the owner if it keeps happening.'
    );
    expect(createObjectURL).not.toHaveBeenCalled();
    expect(download).not.toHaveBeenCalled();
    expect(settle).not.toHaveBeenCalled();
    expect(screen.getByRole('heading', { name: 'Sales to reconcile (1)' })).toBeVisible();

    rerender(
      <CounterSalesToReconcileList
        view={{ ...view, sales: [sale] }}
        branchId="synthetic-branch"
        online
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));

    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(createObjectURL).toHaveBeenCalledOnce();
    expect(download).toHaveBeenCalledOnce();
    expect(download.mock.instances[0]).toHaveProperty(
      'download',
      'offline-sales-to-reconcile-receipts-42-42.csv'
    );
    expect(revokeObjectURL).toHaveBeenCalledWith('blob:synthetic-export');
  } finally {
    download.mockRestore();
    vi.unstubAllGlobals();
  }
});

it('recovers from a browser download failure without settling the sale', () => {
  const createObjectURL = vi.fn(() => 'blob:synthetic-export');
  const revokeObjectURL = vi.fn();
  vi.stubGlobal('URL', Object.assign(class extends URL {}, { createObjectURL, revokeObjectURL }));
  const download = vi
    .spyOn(HTMLAnchorElement.prototype, 'click')
    .mockImplementation(() => {})
    .mockImplementationOnce(() => {
      throw new TypeError('synthetic download failure');
    });
  const settle = vi.fn();
  try {
    render(
      <CounterSalesToReconcileList
        view={{ sales: [sale], loaded: true, settle, reload: vi.fn() }}
        branchId="synthetic-branch"
        online
      />
    );
    fireEvent.click(screen.getByRole('button', { name: 'Export (CSV)' }));
    expect(screen.getByRole('heading', { name: 'Screen unavailable' })).toBeVisible();
    expect(download.mock.instances[0]).not.toBeInTheDocument();
    expect(revokeObjectURL).toHaveBeenCalledOnce();

    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(download).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(settle).not.toHaveBeenCalled();
  } finally {
    download.mockRestore();
    vi.unstubAllGlobals();
  }
});
