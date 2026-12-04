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

it('shows the inline export error and lets a successful retry clear it', () => {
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
      'This download could not be made because one sale has an amount that cannot be read. Tell your manager.'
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
    fireEvent.click(button);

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
