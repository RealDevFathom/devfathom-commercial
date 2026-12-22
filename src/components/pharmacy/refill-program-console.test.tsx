import { selectFieldControl } from '@/lib/testing/select-field';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { RefillProgramConsole } from './refill-program-console';

type Query = { data?: unknown; isLoading?: boolean; isSuccess?: boolean; error?: unknown };

const mocks = vi.hoisted(() => ({
  required: false,
  program: {} as Query,
  prescriptions: {} as Query,
  approvers: {} as Query,
  catalog: {} as Query,
  customers: vi.fn(),
  setStatus: vi.fn(),
  openCycle: vi.fn(),
  openDue: vi.fn(),
  release: vi.fn(),
  checkout: vi.fn(),
  approve: vi.fn(),
  create: vi.fn(),
  invalidate: vi.fn(),
  mutation: (fn: (input: unknown) => Promise<unknown>) => ({
    useMutation: () => ({ mutateAsync: fn, isPending: false, data: undefined }),
  }),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: mocks.required } }) } },
    pharmacyOrdering: {
      branches: {
        useQuery: () => ({
          data: { branches: [{ id: 'branch-a', name: 'Main' }], currency: 'PKR' },
          isSuccess: true,
        }),
      },
      customers: { useQuery: mocks.customers },
      refillProgram: { useQuery: () => mocks.program },
      subscriptionCatalog: { useQuery: () => mocks.catalog },
      subscriptionCyclePrescriptions: { useQuery: () => mocks.prescriptions },
      subscriptionCycleApprovers: { useQuery: () => mocks.approvers },
      setSubscriptionStatus: mocks.mutation(mocks.setStatus),
      openSubscriptionCycle: mocks.mutation(mocks.openCycle),
      openDueSubscriptionCycles: mocks.mutation(mocks.openDue),
      releaseSubscriptionCycle: mocks.mutation(mocks.release),
      startSubscriptionCycleCheckout: mocks.mutation(mocks.checkout),
      approveSubscriptionCycle: mocks.mutation(mocks.approve),
      createSubscription: mocks.mutation(mocks.create),
    },
    useUtils: () => ({ pharmacyOrdering: { refillProgram: { invalidate: mocks.invalidate } } }),
  },
}));

const firstCustomer = { id: 'cust-1', displayName: 'Ayesha', phoneLast4: '4567' };
const DUE = new Date('2026-12-01T00:00:00.000Z');

function subscription(overrides: Record<string, unknown> = {}) {
  return {
    id: 'sub-1',
    status: 'ACTIVE',
    packsPerCycle: 3,
    cycleDays: 30,
    paymentMode: 'PREPAY',
    nextDueAt: new Date('2026-12-31T00:00:00.000Z'),
    customer: { id: 'cust-1', displayName: 'Ayesha', phoneLast4: '4567' },
    item: { productName: 'Metformin 500', presentation: 'Tablet', prescriptionOnly: true },
    cycles: [
      {
        id: 'cycle-1',
        status: 'AWAITING_PHARMACIST',
        dueAt: DUE,
        approvedAt: null,
        selfApproved: false,
      },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mocks.required = false;
  vi.clearAllMocks();
  mocks.customers.mockReturnValue({ data: [firstCustomer] });
  mocks.program = { data: [subscription()], isLoading: false };
  mocks.catalog = {
    data: [
      {
        medicineId: 'med-1',
        productName: 'Metformin 500',
        prescriptionOnly: true,
        presentationId: 'pres-1',
        presentation: 'Tablet',
        packLevelId: 'pack-1',
        packLabel: 'STRIP',
      },
    ],
    isLoading: false,
  };
  mocks.prescriptions = {
    data: [
      {
        id: 'rx-line-1',
        prescriberName: 'Dr Khan',
        validFrom: new Date('2026-11-01T00:00:00.000Z'),
        validUntil: new Date('2027-04-30T00:00:00.000Z'),
        remainingUnits: 180,
        repeatsLeft: 5,
      },
    ],
    isLoading: false,
  };
  mocks.approvers = {
    data: [{ id: 'staff-1', name: 'Owner', self: true }],
    isLoading: false,
    isSuccess: true,
  };
  for (const fn of [mocks.setStatus, mocks.openCycle, mocks.release, mocks.checkout])
    fn.mockResolvedValue({});
  mocks.approve.mockResolvedValue({ id: 'cycle-1' });
  mocks.create.mockResolvedValue({ id: 'sub-2' });
  mocks.openDue.mockResolvedValue({ opened: [], skipped: [] });
});

describe('DEV-73 refill program screen', () => {
  it('lists each subscription with its item, status and held cycle', () => {
    render(<RefillProgramConsole />);
    const table = screen.getByRole('region', { name: 'Refill subscriptions' });
    expect(within(table).getByText('Ayesha')).toBeInTheDocument();
    expect(within(table).getByText('Metformin 500')).toBeInTheDocument();
    expect(within(table).getByText('Held for pharmacist')).toBeInTheDocument();
    expect(within(table).getByText('Active')).toBeInTheDocument();
  });

  it('offers a prescription cycle only to the pharmacist, never straight to the counter', () => {
    render(<RefillProgramConsole />);
    expect(screen.getByRole('button', { name: 'Pharmacist sign-off' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Send to counter' })).not.toBeInTheDocument();
  });

  it.each([false, true])(
    'signs a cycle only with a covering prescription, a pharmacist and their credential (codes: %s)',
    async (required) => {
      mocks.required = required;
      render(<RefillProgramConsole />);
      fireEvent.click(screen.getByRole('button', { name: 'Pharmacist sign-off' }));
      const sign = screen.getByRole('button', { name: 'Sign and release cycle' });
      expect(screen.getByText(/no\s+emergency exception/i)).toBeInTheDocument();
      expect(sign).toBeDisabled();

      fireEvent.click(screen.getByRole('radio'));
      fireEvent.change(
        selectFieldControl(
          screen.getByLabelText('Signing pharmacist', {
            selector: ':not([data-select-field-native][aria-hidden="true"])',
          })
        ),
        {
          target: { value: 'staff-1' },
        }
      );
      expect(sign).toBeDisabled();
      const pin = screen.getByLabelText(
        required ? 'Pharmacist authenticator code' : 'Pharmacist PIN'
      );
      expect(pin).toHaveAttribute('maxlength', required ? '6' : '8');
      const entered = required ? '013579' : '7391';
      expect(pin).toHaveAttribute('type', 'password');
      fireEvent.change(pin, { target: { value: entered } });
      expect(sign).toBeEnabled();
      fireEvent.click(sign);

      await waitFor(() =>
        expect(mocks.approve).toHaveBeenCalledWith({
          branchId: 'branch-a',
          cycleId: 'cycle-1',
          prescriptionLineId: 'rx-line-1',
          pharmacistPin: { staffProfileId: 'staff-1', pin: entered },
        })
      );
    }
  );

  it('tells a non-pharmacist they cannot read or sign the prescription', () => {
    mocks.prescriptions = { error: { data: { code: 'FORBIDDEN' } }, isLoading: false };
    render(<RefillProgramConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Pharmacist sign-off' }));
    expect(screen.getByRole('alert')).toHaveTextContent(/only a pharmacist/i);
    expect(screen.getByRole('button', { name: 'Sign and release cycle' })).toBeDisabled();
  });

  it('keeps a held cycle held when no prescription covers it', () => {
    mocks.prescriptions = { data: [], isLoading: false };
    render(<RefillProgramConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Pharmacist sign-off' }));
    expect(screen.getByText(/No prescription on this customer/)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Sign and release cycle' })).toBeDisabled();
  });

  it('sends a ready cycle to the counter', async () => {
    mocks.program = {
      data: [
        subscription({
          item: { productName: 'Cetirizine', presentation: 'Tablet', prescriptionOnly: false },
          cycles: [
            {
              id: 'cycle-2',
              status: 'RESERVED',
              dueAt: DUE,
              approvedAt: null,
              selfApproved: false,
            },
          ],
        }),
      ],
    };
    render(<RefillProgramConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Send to counter' }));
    await waitFor(() =>
      expect(mocks.checkout).toHaveBeenCalledWith({ branchId: 'branch-a', cycleId: 'cycle-2' })
    );
    expect(await screen.findByRole('link', { name: 'Go to the counter' })).toHaveAttribute(
      'href',
      '/pharmacy/counter'
    );
  });

  it('lets a pharmacist sign an approved prescription cycle again before it reaches the counter', async () => {
    mocks.program = {
      data: [
        subscription({
          cycles: [
            {
              id: 'cycle-3',
              status: 'RESERVED',
              requiresPharmacist: true,
              dueAt: DUE,
              approvedAt: new Date('2026-11-28T09:00:00.000Z'),
              selfApproved: false,
            },
          ],
        }),
      ],
    };
    render(<RefillProgramConsole />);
    expect(screen.getByRole('button', { name: 'Send to counter' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Sign again' }));
    expect(screen.getByRole('button', { name: 'Sign and release cycle' })).toBeDisabled();
  });

  it('offers no new sign-off on a cycle without a prescription', () => {
    mocks.program = {
      data: [
        subscription({
          item: { productName: 'Cetirizine', presentation: 'Tablet', prescriptionOnly: false },
          cycles: [
            {
              id: 'cycle-4',
              status: 'RESERVED',
              requiresPharmacist: false,
              dueAt: DUE,
              approvedAt: null,
              selfApproved: false,
            },
          ],
        }),
      ],
    };
    render(<RefillProgramConsole />);
    expect(screen.queryByRole('button', { name: 'Sign again' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Pharmacist sign-off' })).not.toBeInTheDocument();
  });

  it('pauses a subscription and cancels one only after confirmation', async () => {
    render(<RefillProgramConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() =>
      expect(mocks.setStatus).toHaveBeenCalledWith({
        branchId: 'branch-a',
        subscriptionId: 'sub-1',
        action: 'pause',
      })
    );

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    expect(mocks.setStatus).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'Cancel subscription' }));
    await waitFor(() =>
      expect(mocks.setStatus).toHaveBeenLastCalledWith({
        branchId: 'branch-a',
        subscriptionId: 'sub-1',
        action: 'cancel',
      })
    );
  });

  it('shows a server refusal in plain words', async () => {
    mocks.release.mockRejectedValue(new Error('INVALID_STATE'));
    render(<RefillProgramConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Skip cycle' }));
    expect(await screen.findByRole('alert')).toHaveTextContent(/already moved on/);
  });

  it('creates a subscription only for the current search selection, including a later match', async () => {
    mocks.customers.mockImplementation(({ query }: { query: string }) => ({
      data:
        query === '8745'
          ? [{ id: 'cust-201', displayName: 'Zain', phoneLast4: '8745' }]
          : [firstCustomer],
    }));
    render(<RefillProgramConsole />);
    expect(mocks.customers).toHaveBeenCalledWith({ query: '' }, { retry: false });
    const search = screen.getByPlaceholderText('Search by name or phone');
    expect(search).toHaveAccessibleName('Customer');
    fireEvent.click(await screen.findByRole('option', { name: 'Ayesha · •••• 4567' }));
    fireEvent.change(
      selectFieldControl(
        screen.getByLabelText('Item and pack', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      ),
      {
        target: { value: 'med-1:pres-1:pack-1' },
      }
    );
    fireEvent.change(screen.getByLabelText('Packs per cycle'), { target: { value: '2' } });
    fireEvent.change(screen.getByLabelText('First due date'), {
      target: { value: '2026-12-10' },
    });
    const create = screen.getByRole('button', { name: 'Create subscription' });
    expect(create).toBeEnabled();

    // A new search must clear the old choice even when the same customer still matches.
    search.focus();
    fireEvent.input(search, { target: { value: ' Aye ' }, inputType: 'insertText' });
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: 'Aye' }, { retry: false });
    expect(create).toBeDisabled();
    fireEvent.submit(create.closest('form')!);
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.input(search, { target: { value: '8745' }, inputType: 'insertText' });
    expect(mocks.customers).toHaveBeenLastCalledWith({ query: '8745' }, { retry: false });
    const match = await screen.findByRole('option', { name: 'Zain · •••• 8745' });
    expect(create).toBeDisabled();
    fireEvent.keyDown(search, { key: 'ArrowDown' });
    await waitFor(() => expect(match).toHaveAttribute('data-highlighted'));
    fireEvent.keyDown(search, { key: 'Enter' });
    await waitFor(() => expect(create).toBeEnabled());
    expect(search).toHaveAccessibleDescription('Selected Zain · •••• 8745.');
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(create);
    await waitFor(() =>
      expect(mocks.create).toHaveBeenCalledWith(
        expect.objectContaining({
          branchId: 'branch-a',
          customerId: 'cust-201',
          medicineId: 'med-1',
          presentationId: 'pres-1',
          packLevelId: 'pack-1',
          packsPerCycle: 2,
          cycleDays: 30,
          reminderLeadDays: 3,
          paymentMode: 'PREPAY',
          // Midday UTC: the reminder's UTC date is the date that was picked.
          firstDueAt: new Date('2026-12-10T12:00:00.000Z'),
        })
      )
    );
  });

  it('withholds stale matches while searching or after a failed or empty result', () => {
    mocks.customers.mockReturnValue({ data: [firstCustomer], isFetching: true });
    const { rerender } = render(<RefillProgramConsole />);
    const search = screen.getByPlaceholderText('Search by name or phone');
    expect(search).toHaveAccessibleDescription('Searching customers…');
    expect(screen.queryByRole('option', { name: /Ayesha/ })).toBeNull();

    mocks.customers.mockReturnValue({ data: [firstCustomer], isError: true });
    rerender(<RefillProgramConsole />);
    expect(search).toHaveAccessibleDescription(/Customers could not be loaded/);
    expect(screen.queryByRole('option', { name: /Ayesha/ })).toBeNull();

    mocks.customers.mockReturnValue({ data: [] });
    rerender(<RefillProgramConsole />);
    expect(search).toHaveAccessibleDescription(/No matching customers/);
    expect(search).toBeEnabled();
  });

  it('explains the empty list and a refused role', () => {
    mocks.program = { data: [], isLoading: false };
    const { unmount } = render(<RefillProgramConsole />);
    expect(screen.getByText(/No refill subscriptions at this branch yet/)).toBeInTheDocument();
    unmount();

    mocks.program = { error: { data: { code: 'FORBIDDEN' } }, isLoading: false };
    render(<RefillProgramConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(/cannot manage refill subscriptions/);
    expect(screen.queryByRole('button', { name: 'Create subscription' })).not.toBeInTheDocument();
  });
});
