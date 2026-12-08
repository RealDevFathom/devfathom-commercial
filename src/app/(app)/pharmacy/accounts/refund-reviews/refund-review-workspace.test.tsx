import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RefundReviewWorkspace, openFor } from './refund-review-workspace';

const api = vi.hoisted(() => ({
  branches: vi.fn(),
  read: vi.fn(),
  recheck: vi.fn(),
  resolve: vi.fn(),
  invalidate: vi.fn(),
  device: vi.fn(),
  drawer: vi.fn(),
  day: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyProviderRefunds: { open: { invalidate: api.invalidate } } }),
    useQueries: (build: (t: unknown) => { branchId: string }[]) =>
      build({ pharmacyProviderRefunds: { open: (input: { branchId: string }) => input } }).map(
        (input) => api.read(input.branchId)
      ),
    pharmacySales: {
      counterBranches: { useQuery: api.branches },
      drawerStatus: { useQuery: api.drawer },
      tradingDayStatus: { useQuery: api.day },
    },
    pharmacyProviderRefunds: {
      recheck: { useMutation: () => ({ mutateAsync: api.recheck, isPending: false }) },
      resolve: { useMutation: () => ({ mutateAsync: api.resolve, isPending: false }) },
    },
  },
}));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({ organizationId: 'org-1' }),
}));
vi.mock('@/components/pharmacy/counter/use-counter-device-id', () => ({
  useCounterDeviceId: api.device,
}));

const review = {
  id: 'attempt-review',
  receiptNumber: 1042,
  tenderLabel: 'Card',
  providerName: 'Acme Pay',
  amountMinor: 125050,
  createdAt: new Date(Date.now() - 3 * 3_600_000),
  updatedAt: new Date(),
  originalTenderId: 'tender-1',
  needsReview: true,
  statusText: 'Needs a person to check',
  note: 'The payment provider cannot tell us if this refund went through. Check with them before refunding again.',
  providerApproved: false,
  recheckedAt: null,
};
const waiting = {
  ...review,
  id: 'attempt-waiting',
  receiptNumber: null,
  needsReview: false,
  statusText: 'Refund sent, waiting for the payment provider',
  note: null,
  amountMinor: 500,
};
const approved = { ...review, id: 'attempt-approved', providerApproved: true, note: null };

const show = (focus?: string) => render(<RefundReviewWorkspace focusBranchId={focus} />);

beforeEach(() => {
  vi.resetAllMocks();
  api.device.mockReturnValue('counter-7');
  api.drawer.mockReturnValue({
    isPending: false,
    isError: false,
    isSuccess: true,
    data: { openDrawer: { id: 'drawer-1' } },
  });
  api.day.mockReturnValue({
    isPending: false,
    isError: false,
    isSuccess: true,
    data: { dayClosed: false },
  });
  api.invalidate.mockResolvedValue(undefined);
  api.branches.mockReturnValue({
    data: { branches: [{ id: 'b1', name: 'Main branch' }] },
  });
  api.read.mockReturnValue({ data: [review, waiting], refetch: vi.fn() });
});

describe('refunds waiting for a person', () => {
  it('lists each open refund in plain words with the amount in PKR', () => {
    show();
    const table = screen.getByRole('region', { name: 'Refunds waiting at Main branch' });
    expect(table).toHaveAttribute('tabindex', '0');
    expect(table.className).toContain('focus-visible:outline-2');
    expect(screen.getByRole('heading', { level: 2, name: 'Main branch' })).toBeVisible();
    const rows = within(table).getAllByRole('row');
    expect(rows).toHaveLength(3);
    expect(rows[1]).toHaveTextContent('#1042');
    expect(rows[1]).toHaveTextContent('Card');
    expect(rows[1]).toHaveTextContent('Acme Pay');
    expect(rows[1]).toHaveTextContent('PKR 1250.50');
    expect(rows[1]).toHaveTextContent('Needs a person to check');
    expect(rows[1]).toHaveTextContent('3 h 0 min');
    expect(rows[2]).toHaveTextContent('No receipt number');
    expect(rows[2]).toHaveTextContent('Refund sent, waiting for the payment provider');
    expect(document.body.textContent).not.toMatch(/NEEDS_REVIEW|PENDING|UNKNOWN/);
  });

  it('offers only what the router allows for each state', () => {
    api.read.mockReturnValue({ data: [review, waiting, approved], refetch: vi.fn() });
    show();
    const rows = screen.getAllByRole('row');
    // A refund waiting on the provider can only be checked again.
    expect(within(rows[2]).getByRole('button', { name: 'Check again' })).toBeVisible();
    expect(within(rows[2]).queryByRole('button', { name: /Record as refunded/ })).toBeNull();
    expect(within(rows[2]).queryByRole('button', { name: /Close without a refund/ })).toBeNull();
    // One that needs a person can be recorded or closed.
    expect(within(rows[1]).getByRole('button', { name: 'Record as refunded' })).toBeVisible();
    expect(within(rows[1]).getByRole('button', { name: 'Close without a refund' })).toBeVisible();
    // One the provider already approved can be recorded, never closed.
    expect(within(rows[3]).getByRole('button', { name: 'Record as refunded' })).toBeVisible();
    expect(within(rows[3]).queryByRole('button', { name: 'Close without a refund' })).toBeNull();
    expect(rows[3]).toHaveTextContent('The payment provider approved it. It only needs recording.');
  });

  it('shows an empty branch in plain words', () => {
    api.read.mockReturnValue({ data: [], refetch: vi.fn() });
    show();
    expect(screen.getByText('No refunds are waiting.')).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
  });

  it('shows loading and a load failure', () => {
    api.branches.mockReturnValue({ isPending: true });
    const view = show();
    expect(screen.getByRole('status')).toHaveTextContent('Loading refunds');
    expect(document.querySelector('[data-slot="skeleton"]')).not.toBeNull();
    api.branches.mockReturnValue({ isPending: false, error: new Error('network') });
    view.rerender(<RefundReviewWorkspace />);
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load refunds');
  });

  it('shows no refund and no link to a person the server refuses', () => {
    api.read.mockReturnValue({
      isPending: false,
      error: { data: { code: 'FORBIDDEN' } },
      data: undefined,
    });
    show();
    expect(
      screen.getByText('Only a manager or owner can review a refund that did not finish.')
    ).toBeVisible();
    expect(screen.queryByRole('table')).toBeNull();
    expect(screen.queryByRole('button')).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
  });

  it('lists only the branches the server allows, and the linked branch first', () => {
    api.branches.mockReturnValue({
      data: {
        branches: [
          { id: 'b1', name: 'Main branch' },
          { id: 'b2', name: 'Second branch' },
          { id: 'b3', name: 'Closed to me' },
        ],
      },
    });
    api.read.mockImplementation((branchId: string) =>
      branchId === 'b3'
        ? { isPending: false, error: { data: { code: 'FORBIDDEN' } }, data: undefined }
        : { data: [], refetch: vi.fn() }
    );
    show('b2');
    const headings = screen.getAllByRole('heading', { level: 2 }).map((h) => h.textContent);
    expect(headings).toEqual(['Second branch', 'Main branch']);
  });

  it('checks a refund again and says what came of it', async () => {
    api.recheck.mockResolvedValue({ outcome: 'WAITING' });
    show();
    fireEvent.click(screen.getAllByRole('button', { name: 'Check again' })[1]);
    await waitFor(() =>
      expect(api.recheck).toHaveBeenCalledWith({ branchId: 'b1', attemptId: 'attempt-waiting' })
    );
    expect(await screen.findByText(/has not answered yet/)).toBeVisible();
    expect(api.invalidate).toHaveBeenCalledWith({ branchId: 'b1' });
  });

  it('closes without a refund only after a reason and a plain confirmation', async () => {
    api.resolve.mockResolvedValue({ outcome: 'RELEASED', replayed: false });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Close without a refund' }));
    const form = screen.getByRole('form', { name: 'Close this refund without recording it' });

    // A missing reason stops here; nothing is sent.
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    expect(within(form).getByText('Say why in a few words.')).toBeVisible();
    expect(api.resolve).not.toHaveBeenCalled();

    fireEvent.change(within(form).getByLabelText(/Why/), {
      target: { value: 'The provider says it was not refunded' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    // The confirmation says what happens to the money record, and sends nothing yet.
    expect(within(form).getByRole('alert')).toHaveTextContent(
      'This closes the PKR 1250.50 refund without recording any money.'
    );
    expect(api.resolve).not.toHaveBeenCalled();

    // Going back keeps what was typed.
    fireEvent.click(within(form).getByRole('button', { name: 'Go back' }));
    expect(within(form).getByLabelText(/Why/)).toHaveValue('The provider says it was not refunded');
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Yes, close without a refund' }));

    await waitFor(() =>
      expect(api.resolve).toHaveBeenCalledWith({
        decision: 'RELEASE',
        branchId: 'b1',
        attemptId: 'attempt-review',
        note: 'The provider says it was not refunded',
      })
    );
    expect(
      await screen.findByText('The PKR 1250.50 refund is closed. Nothing was recorded.')
    ).toBeVisible();
    expect(api.invalidate).toHaveBeenCalled();
    expect(screen.queryByRole('form')).toBeNull();
  });

  it('records a refund only with the reference the manager saw, this counter and a reason', async () => {
    api.resolve.mockResolvedValue({ outcome: 'BOOKED', replayed: false, refundId: 'refund-1' });
    show();
    fireEvent.click(screen.getAllByRole('button', { name: 'Record as refunded' })[0]);
    const form = screen.getByRole('form', { name: 'Record this refund' });
    fireEvent.change(within(form).getByLabelText(/Why/), {
      target: { value: 'Saw it on the provider statement' },
    });
    // Without the reference there is no confirmation.
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    expect(within(form).getByText('Enter the reference you saw.')).toBeVisible();
    expect(within(form).queryByRole('alert')).toBeNull();

    fireEvent.change(within(form).getByLabelText('Reference from the payment provider'), {
      target: { value: 'RF-9921' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    expect(within(form).getByRole('alert')).toHaveTextContent(
      "This records a PKR 1250.50 refund against the customer's original payment, on today's open business day at this counter."
    );
    fireEvent.click(within(form).getByRole('button', { name: 'Yes, record the refund' }));
    await waitFor(() =>
      expect(api.resolve).toHaveBeenCalledWith({
        decision: 'BOOK',
        branchId: 'b1',
        attemptId: 'attempt-review',
        note: 'Saw it on the provider statement',
        providerRef: 'RF-9921',
        deviceId: 'counter-7',
      })
    );
    expect(await screen.findByText('The PKR 1250.50 refund is recorded.')).toBeVisible();
  });

  const openBookForm = () => {
    show();
    fireEvent.click(screen.getAllByRole('button', { name: 'Record as refunded' })[0]);
    return screen.getByRole('form', { name: 'Record this refund' });
  };

  it('will not record a refund from a browser that cannot name a counter', () => {
    api.device.mockReturnValue(null);
    const form = openBookForm();
    expect(within(form).getByText('Open the counter on this computer first.')).toBeVisible();
    expect(within(form).getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('will not record a refund from a computer whose counter was never opened', () => {
    api.drawer.mockReturnValue({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { openDrawer: null },
    });
    const form = openBookForm();
    expect(within(form).getByText('Open the counter on this computer first.')).toBeVisible();
    expect(within(form).getByRole('button', { name: 'Continue' })).toBeDisabled();
    expect(api.resolve).not.toHaveBeenCalled();
  });

  it('will not record a refund when the business day is closed or the counter cannot be read', () => {
    api.day.mockReturnValue({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { dayClosed: true },
    });
    let form = openBookForm();
    expect(within(form).getByText('Open the counter on this computer first.')).toBeVisible();
    cleanup();
    api.day.mockReturnValue({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { dayClosed: false },
    });
    api.drawer.mockReturnValue({ isPending: false, isError: true, isSuccess: false });
    form = openBookForm();
    expect(within(form).getByText('Open the counter on this computer first.')).toBeVisible();
    expect(within(form).getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('waits for the counter check before deciding', () => {
    api.drawer.mockReturnValue({ isPending: true, isError: false, isSuccess: false });
    const form = openBookForm();
    expect(within(form).getByText(/Checking this computer/)).toBeVisible();
    expect(within(form).queryByText('Open the counter on this computer first.')).toBeNull();
    expect(within(form).getByRole('button', { name: 'Continue' })).toBeDisabled();
  });

  it('closing without a refund does not need a counter', async () => {
    api.drawer.mockReturnValue({
      isPending: false,
      isError: false,
      isSuccess: true,
      data: { openDrawer: null },
    });
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Close without a refund' }));
    const form = screen.getByRole('form', { name: 'Close this refund without recording it' });
    expect(within(form).getByRole('button', { name: 'Continue' })).toBeEnabled();
    expect(within(form).queryByText('Open the counter on this computer first.')).toBeNull();
  });

  it('says where the reference comes from, and says plainly when it does not match, without showing the stored one', async () => {
    api.resolve.mockRejectedValue(
      Object.assign(
        new Error(
          'That is not the reference the payment provider gave for this refund. Enter the reference you saw.'
        ),
        { data: { code: 'CONFLICT' } }
      )
    );
    const form = openBookForm();
    expect(
      within(form).getByText(/portal, on their statement, or on the refund slip/)
    ).toBeVisible();
    fireEvent.change(within(form).getByLabelText(/Why/), {
      target: { value: 'Saw the statement' },
    });
    fireEvent.change(within(form).getByLabelText('Reference from the payment provider'), {
      target: { value: 'WRONG-1' },
    });
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Yes, record the refund' }));
    const message = await within(form).findByText(/That does not match the reference/);
    expect(message).toBeVisible();
    expect(within(form).getByLabelText('Reference from the payment provider')).toHaveAttribute(
      'aria-invalid',
      'true'
    );
    expect(within(form).getByLabelText('Reference from the payment provider')).toHaveValue(
      'WRONG-1'
    );
  });

  it('shows a branch that failed to load with a retry, never as nothing waiting', () => {
    const refetch = vi.fn();
    api.branches.mockReturnValue({
      data: {
        branches: [
          { id: 'b1', name: 'Main branch' },
          { id: 'b2', name: 'Second branch' },
        ],
      },
    });
    api.read.mockImplementation((branchId: string) =>
      branchId === 'b2'
        ? {
            isPending: false,
            isFetching: false,
            error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
            data: undefined,
            refetch,
          }
        : { data: [], refetch: vi.fn() }
    );
    show();
    expect(screen.getByText('Could not load refunds for Second branch. Try again.')).toBeVisible();
    expect(screen.getAllByText('No refunds are waiting.')).toHaveLength(1);
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalledTimes(1);
  });

  it('shows a failed branch even when it is the only one', () => {
    api.read.mockReturnValue({
      isPending: false,
      isFetching: false,
      error: { data: { code: 'INTERNAL_SERVER_ERROR' } },
      data: undefined,
      refetch: vi.fn(),
    });
    show();
    expect(screen.getByText('Could not load refunds for Main branch. Try again.')).toBeVisible();
    expect(screen.queryByText('No refunds are waiting.')).toBeNull();
    expect(screen.queryByText(/Only a manager or owner/)).toBeNull();
  });

  it('shows a refusal from the server in plain words and keeps the refund listed', async () => {
    api.resolve.mockRejectedValue(
      Object.assign(new Error('This refund is no longer waiting for a person.'), {
        data: { code: 'CONFLICT' },
      })
    );
    show();
    fireEvent.click(screen.getByRole('button', { name: 'Close without a refund' }));
    const form = screen.getByRole('form', { name: 'Close this refund without recording it' });
    fireEvent.change(within(form).getByLabelText(/Why/), { target: { value: 'Not refunded' } });
    fireEvent.click(within(form).getByRole('button', { name: 'Continue' }));
    fireEvent.click(within(form).getByRole('button', { name: 'Yes, close without a refund' }));
    expect(await within(form).findByText(/no longer waiting for a person/)).toBeVisible();
    expect(screen.getByRole('region', { name: /Refunds waiting at/ })).toBeVisible();
  });
});

describe('how long a refund has been open', () => {
  const now = Date.parse('2026-12-08T12:00:00Z');
  it.each([
    ['2026-12-08T11:59:30Z', 'Under a minute'],
    ['2026-12-08T11:15:00Z', '45 min'],
    ['2026-12-08T08:30:00Z', '3 h 30 min'],
    ['2026-12-05T08:00:00Z', '3 d 4 h'],
  ])('%s reads %s', (since, words) => expect(openFor(since, now)).toBe(words));
});
