import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { RefundWorkspace } from './refund-workspace';
const api = vi.hoisted(() => ({
  list: vi.fn(),
  history: vi.fn(),
  mutate: vi.fn(),
  invalidate: vi.fn(),
  refetch: vi.fn(),
  mode: vi.fn(),
  zone: { value: 'UTC' },
}));
vi.mock('@/components/entitlements-provider', () => ({
  useWorkspaceTimeZone: () => api.zone.value,
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyCardTerminal: { reviewHistory: { invalidate: api.invalidate } } }),
    pharmacyCardTerminal: {
      providerRefunds: { useQuery: api.list },
      reviewHistory: { useQuery: api.history },
      recordRefundAction: { useMutation: () => ({ mutateAsync: api.mutate, isPending: false }) },
    },
  },
}));
vi.mock('@/components/pharmacy/own-approval-copy', () => ({ useApprovalSecretKind: api.mode }));
const row = {
  id: 'refund-1',
  attemptKey: 'synthetic-terminal',
  reference: 'Slip 42',
  kind: 'OWED',
  amountMinor: 755,
  remainingMinor: 755,
  actorId: 'owner',
  originalActorId: 'owner',
  createdAt: new Date('2026-11-15'),
  refundId: null,
  terminalConfirmed: false,
};
const data = {
  today: '2026-11-22',
  records: [row],
  historical: [],
  pendingApprovals: [],
  peers: [],
  owner: true,
  actorId: 'owner',
  canWrite: true,
};
const show = () => render(<RefundWorkspace branches={[{ id: 'b', name: 'Branch' }]} />);
beforeEach(() => {
  vi.resetAllMocks();
  api.mode.mockReturnValue('CODE');
  api.list.mockReturnValue({ data, refetch: api.refetch });
  api.history.mockReturnValue({ data: { attempt: { status: 'REVERSED' }, events: [] } });
  api.mutate.mockResolvedValue({ id: 'result' });
});
describe('provider refund accounts workspace', () => {
  it('shows loading, an empty branch and an access refusal', () => {
    api.list.mockReturnValue({ isPending: true });
    const view = show();
    expect(screen.getByRole('status')).toHaveTextContent('Loading branch refunds');
    api.list.mockReturnValue({ data: { ...data, records: [] } });
    view.rerender(<RefundWorkspace branches={[{ id: 'b', name: 'Branch' }]} />);
    expect(screen.getByText(/No card provider refunds/)).toBeVisible();
    api.list.mockReturnValue({ error: { data: { code: 'FORBIDDEN' } } });
    view.rerender(<RefundWorkspace branches={[{ id: 'b', name: 'Branch' }]} />);
    expect(screen.getByRole('alert')).toHaveTextContent('Finance read access');
  });
  it('lists a late approval even when the original bill is no longer at the counter', () => {
    api.list.mockReturnValue({
      data: {
        ...data,
        pendingApprovals: [
          {
            attemptKey: 'earlier',
            approvedAmountMinor: 1234,
            reviewReason: 'Late approval: customer may have been charged twice',
            reviewAccess: { mayResolve: false, askName: 'Manager A' },
          },
        ],
      },
    });
    show();
    expect(screen.getByRole('heading', { name: 'Payments awaiting review' })).toBeVisible();
    expect(screen.getByText('Terminal approved PKR 12.34')).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Late approval: customer may have been charged twice. Ask Manager A'
    );
  });

  it('shows the balance and access required when actions are unavailable', () => {
    api.list.mockReturnValue({ data: { ...data, canWrite: false } });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'View Slip 42' }));
    expect(screen.getByText(/PKR 7\.55 outstanding ·/)).toBeVisible();
    expect(screen.queryByText('synthetic-terminal')).toBeNull();
    expect(screen.getByText(/Finance management access is required/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Record provider settlement' })).toBeNull();
  });
  it('shows reviewer and approver names and formats the linked amount in rupees', () => {
    api.history.mockReturnValue({
      data: {
        attempt: { status: 'REVERSED', reviewerName: 'Original Reviewer' },
        events: [
          {
            id: 'sample-event',
            kind: 'OWED',
            amountMinor: 755,
            actorId: 'actor-internal',
            actorName: 'Review Manager',
            secondApproverId: 'approver-internal',
            secondApproverName: 'Finance Owner',
            createdAt: row.createdAt,
            reason: 'Statement checked',
            slipRef: 'Slip 42',
          },
        ],
      },
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'View Slip 42' }));
    expect(screen.getByText('Reviewed by Original Reviewer')).toBeVisible();
    expect(screen.getByText(/Review Manager · Statement checked/)).toBeVisible();
    expect(screen.getByText('Approved by Finance Owner')).toBeVisible();
    expect(screen.getByText('Refund owed · PKR 7.55')).toBeVisible();
    expect(screen.queryByText(/actor-internal|approver-internal/)).toBeNull();
  });
  it('dates a review event on the workspace calendar at 02:00 Karachi', () => {
    api.zone.value = 'Asia/Karachi';
    try {
      api.history.mockReturnValue({
        data: {
          attempt: { status: 'REVERSED', reviewerName: 'Original Reviewer' },
          events: [
            {
              id: 'late-event',
              kind: 'OWED',
              amountMinor: 755,
              actorId: 'a',
              actorName: 'Review Manager',
              secondApproverId: null,
              secondApproverName: null,
              // 21:00 UTC on 15 November is 02:00 on 16 November in Karachi.
              createdAt: new Date('2026-11-15T21:00:00Z'),
              settledOn: null,
              reason: 'Statement checked',
              slipRef: 'Slip 42',
            },
          ],
        },
      });
      show();
      fireEvent.click(screen.getByRole('button', { name: 'View Slip 42' }));
      expect(screen.getByText(/2026-11-16 · Review Manager/)).toBeVisible();
    } finally {
      api.zone.value = 'UTC';
    }
  });
  it('submits the provider amount, date and reference and refreshes linked history', async () => {
    show();
    fireEvent.click(screen.getByRole('button', { name: 'View Slip 42' }));
    fireEvent.click(screen.getByRole('button', { name: 'Record provider settlement' }));
    const fill = (name: string, value: string) =>
      fireEvent.change(screen.getByLabelText(name), { target: { value } });
    fill('Amount (PKR)', '7.56');
    expect(screen.getByLabelText('Amount (PKR)')).toBeInvalid();
    fill('Amount (PKR)', '1.25');
    fill('Settlement date', '2026-11-23');
    expect(screen.getByLabelText('Settlement date')).toBeInvalid();
    fill('Settlement date', '2026-11-20');
    fill('Provider reference', 'SYNTH-125');
    fill('Reason', 'Provider statement checked');
    fill('Your authenticator code', '123456');
    fireEvent.click(screen.getByRole('button', { name: 'Save entry' }));
    await waitFor(() =>
      expect(api.mutate).toHaveBeenCalledWith(
        expect.objectContaining({
          settlementAmountMinor: 125,
          settledOn: '2026-11-20',
          slipRef: 'SYNTH-125',
          previousId: row.id,
          commandKey: expect.any(String),
        })
      )
    );
    expect(api.invalidate).toHaveBeenCalledWith({ branchId: 'b', attemptKey: row.attemptKey });
  });
  it('requires a declared sole-owner sign-off with the active credential mode', () => {
    api.mode.mockReturnValue('PIN');
    show();
    fireEvent.click(screen.getByRole('button', { name: 'View Slip 42' }));
    fireEvent.click(screen.getByRole('button', { name: 'Correct a review decision' }));
    expect(screen.getByLabelText('Your PIN')).toBeRequired();
    expect(screen.getByRole('checkbox')).toBeRequired();
    expect(screen.getByLabelText('Reason')).toBeRequired();
    expect(screen.getByRole('button', { name: 'Confirm correction' })).toBeVisible();
  });
});
