import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { CardTerminalCounterView } from '@/lib/pharmacy/card-terminal/counter-view';

const mocks = vi.hoisted(() => ({ resolveReview: vi.fn() }));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: false } }) } },
    pharmacyCardTerminal: {
      resolveReview: {
        useMutation: () => ({ mutateAsync: mocks.resolveReview, isPending: false }),
      },
    },
  },
}));

import { CounterCardTerminalReview } from './counter-card-terminal-review';

const view: CardTerminalCounterView = {
  attemptKey: 'ct:key-1',
  phase: 'MANUAL_REVIEW',
  amountMinor: 150_000,
  currency: 'PKR',
  open: true,
  canCheckStatus: false,
  statusChecks: 0,
  cardBrand: null,
  cardLast4: null,
  declineCode: null,
  reviewReason: 'Terminal approved a different amount',
  chargeReported: true,
  needsVerifiedAmount: true,
};

function renderReview() {
  render(
    <CounterCardTerminalReview
      branchId="branch-1"
      view={view}
      mayPostRefund
      onResolved={async () => undefined}
    />
  );
  // Everything except the verified amount is valid, so only the amount decides the button.
  fireEvent.change(screen.getByLabelText(/reference on the terminal slip/i), {
    target: { value: 'RRN-1' },
  });
  fireEvent.change(screen.getByLabelText(/^reason$/i), {
    target: { value: 'Checked the statement' },
  });
  fireEvent.change(screen.getByLabelText(/manager or owner pin/i), { target: { value: '1234' } });
  return {
    amount: screen.getByLabelText('Amount verified on the statement (PKR)'),
    record: screen.getByRole('button', { name: 'Record review' }),
  };
}

describe('verified amount on the card terminal review', () => {
  beforeEach(() => {
    mocks.resolveReview.mockReset().mockResolvedValue({});
  });

  it('turns rupees into paisa exactly', async () => {
    const { amount, record } = renderReview();
    fireEvent.change(amount, { target: { value: '1250.50' } });
    expect(record).toBeEnabled();
    fireEvent.click(record);
    await waitFor(() => expect(mocks.resolveReview).toHaveBeenCalledTimes(1));
    expect(mocks.resolveReview).toHaveBeenCalledWith(
      expect.objectContaining({ outcome: 'REVERSED', verifiedAmountMinor: 125050 })
    );
  });

  it.each(['1,000.50', '10.005', '-5', '-1250.50', '', '0', '0.00'])(
    'keeps Record review disabled for %j',
    (value) => {
      const { amount, record } = renderReview();
      fireEvent.change(amount, { target: { value } });
      expect(record).toBeDisabled();
    }
  );
});
