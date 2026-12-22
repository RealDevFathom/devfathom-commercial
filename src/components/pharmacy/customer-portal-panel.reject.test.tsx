import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CustomerPortalPanel } from './customer-portal-panel';

const mocks = vi.hoisted(() => ({
  decide: vi.fn(async () => ({})),
  queue: {
    canSendCodes: true,
    canConfirmPayments: true,
    canVerifyPrescriptions: true,
    requests: [
      {
        id: 'request-1',
        kind: 'KHATA_PAYMENT',
        customer: { displayName: 'Ali Khan' },
        amountMinor: 50000,
        payerReference: 'REF1',
        note: null,
        prescriptionFileRef: null,
        refillSale: null,
      },
    ],
  },
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyOrdering: { portalQueue: { invalidate: vi.fn() } } }),
    pharmacyOrdering: {
      branches: {
        useQuery: () => ({ data: { branches: [{ id: 'b1', name: 'Pharmacy' }], currency: 'PKR' } }),
      },
      customers: { useQuery: () => ({ data: [] }) },
      portalQueue: { useQuery: () => ({ data: mocks.queue }) },
      portalLink: { useMutation: () => ({}) },
      portalDecide: { useMutation: () => ({ mutateAsync: mocks.decide, isPending: false }) },
      portalConfirmPayment: { useMutation: () => ({ isPending: false }) },
    },
  },
}));

afterEach(cleanup);

describe('customer app requests', () => {
  it('asks before rejecting and uses full-size row buttons', async () => {
    render(<CustomerPortalPanel />);
    const confirmPayment = screen.getByRole('button', { name: 'Confirm payment' });
    expect(confirmPayment.className).toContain('h-11');
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    expect(mocks.decide).not.toHaveBeenCalled();
    expect(screen.getByText('Reject this request?')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Keep request' }));
    expect(mocks.decide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Reject' }));
    fireEvent.click(screen.getByRole('button', { name: 'Reject request' }));
    await waitFor(() =>
      expect(mocks.decide).toHaveBeenCalledWith({
        branchId: 'b1',
        requestId: 'request-1',
        decision: 'REJECT',
      })
    );
  });
});
