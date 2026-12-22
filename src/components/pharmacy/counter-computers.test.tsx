import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  counters: vi.fn(),
  gaps: vi.fn(),
  history: vi.fn(),
  matches: vi.fn(),
  reconnect: vi.fn(() => ({ data: { hours: 8, canChange: false } })),
  branches: vi.fn(),
  enroll: vi.fn(),
  bind: vi.fn(),
  save: vi.fn(),
  revoke: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyOffline: { counters: { invalidate: vi.fn() } } }),
    pharmacySales: { counterBranches: { useQuery: mocks.branches } },
    approvalAuthenticator: { mode: { useQuery: () => ({ data: { required: true } }) } },
    pharmacyOffline: {
      counters: { useQuery: mocks.counters },
      receiptNumberGaps: { useQuery: mocks.gaps },
      refusedReceipts: { useQuery: mocks.history },
      reconnectLimit: { useQuery: mocks.reconnect },
      setReconnectLimit: { useMutation: () => ({ isPending: false }) },
      matchingUnpaidSales: { useQuery: mocks.matches },
      resolveCash: { useMutation: () => ({ isPending: false }) },
      offlineCashSelling: { useQuery: () => ({ data: { enabled: false } }) },
      rotate: { useMutation: () => ({ isPending: false, reset: vi.fn() }) },
      revoke: { useMutation: () => ({ isPending: false, mutateAsync: mocks.revoke }) },
      enroll: {
        useMutation: () => ({ isPending: false, reset: vi.fn(), mutateAsync: mocks.enroll }),
      },
      preparationPlan: { useQuery: () => ({ isLoading: false, isError: false, data: undefined }) },
    },
  },
}));
vi.mock('./counter/use-counter-offline', () => ({
  browserCounterOfflineDeps: {},
  useCounterEnrolment: () => null,
}));
vi.mock('@/lib/pharmacy/counter-snapshot-verifier', () => ({
  ed25519Supported: async () => true,
}));
vi.mock('@/lib/pharmacy/counter-device-signing', () => ({
  importCounterSigningKey: async () => 'synthetic-signing-key',
}));
vi.mock('@/lib/pharmacy/counter-device-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/counter-device-store')>()),
  indexedDbDeviceKeyBackend: () => 'synthetic-device-key-backend',
  saveCounterEnrolment: mocks.save,
}));
vi.mock('@/lib/pharmacy/counter-offline-transport', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/pharmacy/counter-offline-transport')>()),
  bindCounterBrowser: mocks.bind,
}));

import { PharmacyCounterComputersConsole } from './counter-computers';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function show(timezone: string) {
  mocks.branches.mockReturnValue({
    isLoading: false,
    isError: false,
    data: {
      branches: [{ id: 'b1', code: 'MAIN', name: 'Main', city: 'Karachi' }],
      setupReason: null,
      canFixSetup: false,
      timezone,
    },
  });
  mocks.counters.mockReturnValue({
    isLoading: false,
    isError: false,
    data: [
      {
        id: 'c1',
        name: 'Front till',
        status: 'REVOKED',
        // 02:05 on 8 December in Karachi is 21:05 UTC on the 7th.
        enrolledAt: '2026-12-07T21:05:00.000Z',
        revokedAt: '2026-12-07T21:05:00.000Z',
        lastSeenAt: null,
        credentialExpiresAt: null,
        credentialExpired: false,
        failedOfflineSales: 0,
        receiptNumbersLeft: 0,
        offlineUnitsLeft: 0,
      },
    ],
  });
  mocks.gaps.mockReturnValue({ isLoading: false, isError: false, data: [] });
  return render(<PharmacyCounterComputersConsole canManage organizationId="org" />);
}

describe('counter computers screen', () => {
  it('tells an unassigned administrator to ask for an assignment instead of adding a branch', () => {
    mocks.branches.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { branches: [], setupReason: 'BRANCH_NOT_ASSIGNED', canFixSetup: false },
    });
    render(<PharmacyCounterComputersConsole canManage organizationId="org" />);

    expect(screen.getByText(/you are not assigned to an active pharmacy branch/i)).toBeVisible();
    expect(screen.getByText(/ask the owner to assign you to a branch/i)).toBeVisible();
    expect(screen.queryByText(/add or activate a branch/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: 'Branch' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enrol this computer' })).not.toBeInTheDocument();
  });

  it('keeps branch setup guidance when a workspace-wide administrator has no active branch', () => {
    mocks.branches.mockReturnValue({
      isLoading: false,
      isError: false,
      data: { branches: [], setupReason: null, canFixSetup: true },
    });
    render(<PharmacyCounterComputersConsole canManage organizationId="org" />);

    expect(screen.getByText(/add or activate a branch first/i)).toBeVisible();
    expect(screen.queryByText(/ask the owner to assign you/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Enrol this computer' })).not.toBeInTheDocument();
  });

  it('keeps the enrollment form for an administrator with an assigned branch', () => {
    show('Asia/Karachi');

    expect(screen.getByRole('combobox', { name: 'Branch' })).toHaveTextContent('Main (MAIN)');
    expect(screen.getByRole('button', { name: 'Enrol this computer' })).toBeVisible();
    expect(mocks.history).not.toHaveBeenCalled();
    expect(screen.queryByText('Offline receipt history')).not.toBeInTheDocument();
    const selling = screen.getByRole('switch', { name: 'Offline cash selling' });
    expect(selling).toHaveAttribute('aria-checked', 'false');
    expect(selling).toHaveAttribute('aria-disabled', 'true');
    expect(screen.getByRole('spinbutton', { name: 'Maximum hours offline' })).toBeDisabled();
    expect(screen.queryByText(/add or activate a branch/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ask the owner to assign you/i)).not.toBeInTheDocument();
  });

  it('retries the same confirmation after a lost response and binds the original key once', async () => {
    vi.stubGlobal('indexedDB', {});
    const secret = 'synthetic-device-secret';
    const enrollmentToken = 'synthetic-enrollment-ticket';
    const device = { id: 'original-counter', branchId: 'b1', name: 'Front counter' };
    mocks.enroll
      .mockResolvedValueOnce({ stage: 'prepared', secret, enrollmentToken })
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce({ stage: 'enrolled', device });
    show('Asia/Karachi');
    const name = screen.getByRole('textbox', { name: 'Counter name' });
    const submit = screen.getByRole('button', { name: 'Enrol this computer' });
    fireEvent.change(name, { target: { value: 'Front counter' } });
    fireEvent.click(submit);
    expect(await screen.findByText(/check the connection and retry here/i)).toBeVisible();
    expect(name).toHaveValue(device.name);
    expect(mocks.bind).not.toHaveBeenCalled();

    fireEvent.click(submit);
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    const input = { branchId: 'b1', name: device.name };
    expect(mocks.enroll.mock.calls).toEqual([
      [input],
      [{ ...input, enrollmentToken }],
      [{ ...input, enrollmentToken }],
    ]);
    expect(mocks.bind.mock.calls).toEqual([[secret]]);
    expect(mocks.save).toHaveBeenCalledWith(
      'synthetic-device-key-backend',
      expect.objectContaining({
        organizationId: 'org',
        branchId: 'b1',
        deviceId: device.id,
        signingKey: 'synthetic-signing-key',
      })
    );
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it('prepares a new ticket only when the cashier resubmits after a definitive stale confirmation', async () => {
    vi.stubGlobal('indexedDB', {});
    const input = { branchId: 'b1', name: 'Front counter' };
    const first = { enrollmentToken: 'synthetic-ticket-a', secret: 'synthetic-secret-a' };
    const second = { enrollmentToken: 'synthetic-ticket-b', secret: 'synthetic-secret-b' };
    const device = { ...input, id: 'replacement-counter' };
    mocks.enroll
      .mockResolvedValueOnce({ stage: 'prepared', ...first })
      .mockRejectedValueOnce(
        Object.assign(new Error('STALE_ENROLLMENT'), { data: { code: 'CONFLICT' } })
      )
      .mockResolvedValueOnce({ stage: 'prepared', ...second })
      .mockResolvedValueOnce({ stage: 'enrolled', device });
    show('Asia/Karachi');
    const name = screen.getByRole('textbox', { name: 'Counter name' });
    const submit = screen.getByRole('button', { name: 'Enrol this computer' });
    fireEvent.change(name, { target: { value: input.name } });
    fireEvent.click(submit);
    const notice = await screen.findByRole('alert');
    expect(notice).toHaveTextContent(/check the counter list.*select enrol this computer again/i);
    expect(name).toHaveValue(input.name);
    expect(mocks.enroll.mock.calls).toEqual([
      [input],
      [{ ...input, enrollmentToken: first.enrollmentToken }],
    ]);
    expect(mocks.bind).not.toHaveBeenCalled();

    fireEvent.click(submit);
    await waitFor(() => expect(mocks.enroll).toHaveBeenNthCalledWith(3, input));
    await waitFor(() => expect(mocks.save).toHaveBeenCalledOnce());
    expect(mocks.enroll).toHaveBeenCalledTimes(4);
    expect(mocks.enroll).toHaveBeenNthCalledWith(4, {
      ...input,
      enrollmentToken: second.enrollmentToken,
    });
    expect(mocks.bind.mock.calls).toEqual([[second.secret]]);
    expect(mocks.save).toHaveBeenCalledWith(
      'synthetic-device-key-backend',
      expect.objectContaining({
        organizationId: 'org',
        branchId: input.branchId,
        deviceId: device.id,
      })
    );
    expect(mocks.revoke).not.toHaveBeenCalled();
  });

  it('writes dates on the pharmacy clock, not the browser clock, without seconds', () => {
    show('Asia/Karachi');
    expect(screen.getByText(/Enrolled 08-Dec-2026, 2:05 am/i)).toBeVisible();
    expect(screen.getByText(/revoked 08-Dec-2026, 2:05 am/i)).toBeVisible();
    expect(screen.queryByText(/07-Dec-2026/)).not.toBeInTheDocument();
  });

  it('keeps the technical revoke paragraph behind More detail', () => {
    const { container } = show('Asia/Karachi');
    const rule = container.querySelector('[data-counter-revoke-rule]') as HTMLElement;
    expect(rule).toHaveTextContent('Sales to reconcile');
    const details = rule.querySelector('details')!;
    expect(details).not.toHaveAttribute('open');
    expect(within(details).getByText('More detail')).toBeVisible();
    expect(details).toHaveTextContent(/deletes its price lists/);
    // The short statement sits outside the disclosure.
    expect(rule.firstElementChild!.tagName).toBe('P');
    expect(rule.firstElementChild).not.toHaveTextContent(/price lists/);
  });

  it('no longer uses the engineer wording', () => {
    const { container } = show('Asia/Karachi');
    expect(container).not.toHaveTextContent('rotated from the computer that holds it');
    expect(container).not.toHaveTextContent('Revoking from another computer');
  });
});

describe('offline receipt history', () => {
  const reader = () => (
    <PharmacyCounterComputersConsole canManage={false} canReadHistory organizationId="org" />
  );
  const refused = {
    id: 'event-private',
    deviceId: 'device-private',
    device: { name: 'Side till' },
    receiptNumber: 7841,
    kind: 'REFUSED',
    reason: 'DRAWER_NOT_OPEN',
    createdAt: new Date('2026-12-07T21:05:00.000Z'),
  };
  const rejected = {
    ...refused,
    id: 'event-rejected',
    receiptNumber: 7840,
    kind: 'REJECTED',
    reason: 'MANAGER_REJECTED',
  };
  const data = { rows: [refused, rejected], nextCursor: null };

  beforeEach(() => {
    mocks.branches.mockReturnValue({
      data: {
        branches: [
          { id: 'b1', code: 'MAIN', name: 'Main', city: 'Karachi' },
          { id: 'b2', code: 'EAST', name: 'East', city: 'Karachi' },
        ],
        timezone: 'Asia/Karachi',
      },
    });
    mocks.history.mockReturnValue({ data });
  });

  it('does not query history until a branch is assigned', () => {
    mocks.branches.mockReturnValue({
      data: { branches: [], setupReason: 'BRANCH_NOT_ASSIGNED', canFixSetup: false },
    });
    render(reader());
    expect(screen.getByText(/ask the owner to assign you/i)).toBeVisible();
    expect(mocks.history).not.toHaveBeenCalled();
  });

  it('keeps enrolment alongside permitted history and hides unrecognized reason text', () => {
    const { rerender, container } = show('Asia/Karachi');
    const row = { ...refused, reason: 'Private note' };
    mocks.history.mockReturnValue({ data: { rows: [row], nextCursor: null } });
    rerender(<PharmacyCounterComputersConsole canManage canReadHistory organizationId="org" />);
    expect(screen.getByRole('button', { name: 'Enrol this computer' })).toBeVisible();
    expect(screen.getByText('Refused')).toBeVisible();
    expect(container).not.toHaveTextContent('Private note');
  });

  it('shows branch summaries on the pharmacy clock without exposing private data or actions', () => {
    const extra = {
      customerName: 'Private Customer',
      phone: '03001112222',
      total: 98765,
      evidence: { note: 'Private note' },
    };
    mocks.history.mockReturnValue({
      data: { ...data, rows: [{ ...refused, ...extra }, rejected] },
    });
    const { container } = render(reader());

    expect(screen.getByRole('heading', { name: 'Offline receipt history' })).toBeVisible();
    expect(container).toHaveTextContent('Side till');
    expect(container).toHaveTextContent('7841');
    expect(container).toHaveTextContent('7840');
    expect(container).toHaveTextContent(/08-Dec-2026, 2:05 am/i);
    expect(screen.getByText('Refused')).toBeVisible();
    expect(screen.getByText('Rejected')).toBeVisible();
    expect(container).toHaveTextContent('The drawer was closed.');
    expect(container).toHaveTextContent('Rejected by a manager');
    expect(container).not.toHaveTextContent(
      /private|03001112222|98765|cash|amount|PKR|DRAWER_NOT_OPEN|MANAGER_REJECTED/i
    );
    expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(
      screen.queryByRole('button', {
        name: /enrol|revoke|rotate|approve|reject|retry|replay|print/i,
      })
    ).not.toBeInTheDocument();
    expect(mocks.counters).not.toHaveBeenCalled();
    expect(mocks.gaps).not.toHaveBeenCalled();
    expect(mocks.matches).not.toHaveBeenCalled();
    expect(mocks.reconnect).not.toHaveBeenCalled();
  });

  it('offers the assigned supervisor a single review for held cash without enrolment controls', () => {
    mocks.matches.mockReturnValue({ data: { rows: [] } });
    mocks.history.mockReturnValue({
      data: {
        rows: [
          { ...rejected, cashState: 'held' },
          { ...refused, kind: 'RETRIED', reason: 'MANAGER_RETRIED', cashState: null },
          {
            ...refused,
            id: 'quarantined',
            kind: 'QUARANTINED',
            reason: 'MANAGER_QUARANTINED',
            cashState: 'resolved',
          },
        ],
        nextCursor: null,
      },
    });
    const { container } = render(reader());
    expect(screen.getByText('Resolve held cash')).toBeVisible();
    expect(screen.getByText('Cash resolved')).toBeVisible();
    expect(screen.getByText('Booked after review')).toBeVisible();
    expect(screen.getByText('Quarantined')).toBeVisible();
    expect(container).not.toHaveTextContent(/MANAGER_|Write off as cash/);
    expect(screen.queryByRole('switch')).not.toBeInTheDocument();
    expect(mocks.counters).not.toHaveBeenCalled();
    expect(mocks.matches).toHaveBeenCalledWith(
      { branchId: 'b1', eventId: rejected.id, after: undefined },
      expect.objectContaining({ enabled: false })
    );
  });

  it('uses the server cursor after 25 rows and starts a new branch on its first page', () => {
    const rows = Array.from({ length: 25 }, (_, i) => ({
      ...refused,
      id: `event-${99 - i}`,
      receiptNumber: 7900 - i,
    }));
    const nextCursor = { at: refused.createdAt.toISOString(), id: 'event-75' };
    mocks.history.mockImplementation(({ branchId, after }) => {
      if (branchId === 'b2') return { data: { rows: [], nextCursor: null } };
      return { data: after ? data : { rows, nextCursor } };
    });
    render(reader());
    expect(screen.getAllByText('Refused')).toHaveLength(25);
    expect(screen.getByRole('button', { name: 'Previous' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));
    expect(mocks.history.mock.lastCall?.[0]).toEqual({ branchId: 'b1', after: nextCursor });
    expect(screen.getByText('Rejected')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Next' })).toBeDisabled();
    fireEvent.click(screen.getByRole('button', { name: 'Previous' }));
    expect(screen.getAllByText('Refused')).toHaveLength(25);
    fireEvent.click(screen.getByRole('button', { name: 'Next' }));

    const branch = screen.getByRole('combobox', { name: 'Branch' });
    mocks.history.mockClear();
    fireEvent.change(document.getElementById(branch.dataset.nativeControl!)!, {
      target: { value: 'b2' },
    });
    expect(screen.getByText('No offline receipt history for this branch.')).toBeVisible();
    expect(screen.queryByText('Rejected')).not.toBeInTheDocument();
    expect(mocks.history.mock.calls[0]?.[0]).toEqual({ branchId: 'b2', after: undefined });
  });

  it('offers a reload after a failed read without showing raw errors or cached rows', () => {
    const refetch = vi.fn();
    mocks.history.mockReturnValue({
      data,
      isError: true,
      error: new Error('Private note'),
      refetch,
    });
    const { container } = render(reader());
    expect(container).toHaveTextContent('Receipt history could not be loaded.');
    expect(container).not.toHaveTextContent(/Private note|7841/);
    fireEvent.click(screen.getByRole('button', { name: 'Reload' }));
    expect(refetch).toHaveBeenCalledOnce();
  });

  it('hides previously visible receipts during refresh and after permission is revoked', () => {
    const { container, rerender } = render(reader());
    expect(container).toHaveTextContent('7841');
    mocks.history.mockReturnValue({ data, isFetching: true });
    rerender(reader());
    expect(container).toHaveTextContent('Loading receipt history');
    expect(container).not.toHaveTextContent('7841');

    mocks.history.mockReturnValue({
      data,
      isError: true,
      error: { data: { code: 'FORBIDDEN' }, message: 'Private note' },
    });
    rerender(reader());
    expect(container).toHaveTextContent(/do not have permission to view/i);
    expect(container).not.toHaveTextContent(/Private note|7841|Side till/);
    expect(screen.queryByRole('button', { name: /reload|next|previous/i })).not.toBeInTheDocument();
  });
});
