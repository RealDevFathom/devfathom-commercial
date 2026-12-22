import { renderToString } from 'react-dom/server';
import { act, fireEvent, render, screen, cleanup, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  role: 'ADMIN',
  enabledModules: ['pharmacy-counter'],
  sessionStatus: 'authenticated',
  sessionRevoked: false,
  organizationId: 'org',
  accountId: 'owner',
  entitlementOrganizationId: 'org',
  fetching: false,
  mutationClose: null as Record<string, unknown> | null,
  mutationError: null as Error | null,
  refundReviewAccess: { isPending: false, error: null } as unknown,
  drawerId: 'd',
  branches: [{ id: 'b', name: 'Main' }] as {
    id: string;
    name: string;
    businessDayEndsAtHistory?: { from: string; hour: number }[];
  }[],
  /** The server's day-close refusal, if any (DEV-505). */
  branchesError: null as { message: string; data?: { code: string } } | null,
  loading: false,
  error: null as Error | null,
  close: null as Record<string, unknown> | null,
  mutate: vi.fn(),
  /** The options the day-close mutation was created with (its onSuccess). */
  closeOptions: vi.fn(),
  reopenMutate: vi.fn(),
  approvalCodeRequired: false,
  reopenError: null as Error | null,
  reopenAccessInput: vi.fn(),
  invalidateTradingDay: vi.fn(),
  /** Whether the server says this actor may reopen a day (owner or manager). */
  reopenAuthorized: true,
  /** Whether the recorded close superseded an owner's reopen for trading. */
  closeFollowsReopen: false,
  previewInput: vi.fn(),
  printZReport: vi.fn(),
  /** The zone the workspace has stored. */
  zone: '',
  /** Findings the read-only cash-close check returns for a closed day. */
  checkFindings: [] as Array<{ kind: string; severity: string; explanation: string }>,
  /** The error the cash-close check query returns, if any. */
  checkError: null as { message: string; data?: { code: string } } | null,
  /** Drawers beyond the one every fixture has, e.g. a second open counter. */
  extraDrawers: [] as Array<Record<string, unknown>>,
  extraTenders: [] as Array<Record<string, unknown>>,
  openBills: undefined as { open: number; held: number } | undefined,
  /** The rail capability read (DEV-127): who it answered for and what it granted. */
  accessUserId: 'owner',
  accessOrganizationId: 'org',
  accessInput: vi.fn(),
  accessCapabilities: [] as string[],
  accessLoading: false,
  accessError: null as { message: string; data?: { code: string } } | null,
  accessOptions: vi.fn(),
}));
/**
 * The workspace's zone in these fixtures: neither Asia/Karachi (which the screen
 * used to assume) nor the zone the tests run in, so a time or a date that ignored
 * it could not come out right by accident.
 */
const WORKSPACE_ZONE = 'Asia/Tokyo';
vi.mock('next-auth/react', () => ({
  useSession: () => ({
    status: mocks.sessionStatus,
    data: {
      user: {
        id: mocks.accountId,
        role: mocks.role,
        organizationId: mocks.organizationId,
        status: 'ACTIVE',
        sessionRevoked: mocks.sessionRevoked,
      },
    },
  }),
}));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({
    organizationId: mocks.entitlementOrganizationId,
    enabledModules: mocks.enabledModules,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyProviderRefunds: { open: { useQuery: () => mocks.refundReviewAccess } },
    useUtils: () => ({
      pharmacySales: { tradingDayStatus: { invalidate: mocks.invalidateTradingDay } },
    }),
    approvalAuthenticator: {
      mode: { useQuery: () => ({ data: { required: mocks.approvalCodeRequired } }) },
    },
    pharmacyAccess: {
      navigation: {
        useQuery: (input: unknown, options: { enabled: boolean }) => {
          mocks.accessInput(input);
          mocks.accessOptions(options);
          if (!options.enabled) return { isLoading: false, data: undefined };
          if (mocks.accessError)
            return { isLoading: false, isError: true, error: mocks.accessError, data: undefined };
          return mocks.accessLoading
            ? { isLoading: true, data: undefined }
            : {
                isLoading: false,
                data: {
                  userId: mocks.accessUserId,
                  organizationId: mocks.accessOrganizationId,
                  capabilities: mocks.accessCapabilities,
                },
              };
        },
      },
    },
    pharmacySales: {
      dayCloseBranches: {
        useQuery: () =>
          mocks.branchesError
            ? { error: mocks.branchesError, isSuccess: false, refetch: vi.fn() }
            : {
                data: { branches: mocks.branches, currency: 'USD', timezone: mocks.zone },
                isSuccess: true,
              },
      },
      closePreview: {
        useQuery: (input: unknown) => {
          mocks.previewInput(input);
          return {
            isLoading: mocks.loading,
            isFetching: mocks.fetching,
            error: mocks.error,
            refetch: vi.fn(),
            data: {
              branchName: 'Main',
              timezone: mocks.zone,
              close: mocks.close,
              closeFollowsReopen: mocks.closeFollowsReopen,
              totals: { cashExpectedMinor: 12500, sourceHash: 'hash' },
              tenderTotals: [
                { type: 'CASH', amountMinor: 13000, refundMinor: 500, netMinor: 12500 },
                ...mocks.extraTenders,
              ],
              drawers: [
                {
                  id: mocks.drawerId,
                  deviceId: 'counter-0f3b9a5e-6c2d-4f1e-9a7b-2c4d6e8f0a1b',
                  status: 'OPEN',
                  openedAt: new Date('2026-09-29T04:12:00Z'),
                  openedBy: 'Ayesha Karim',
                  expectedMinor: 12500,
                  countedMinor: null,
                },
                ...mocks.extraDrawers,
              ],
              ...(mocks.openBills ? { openBills: mocks.openBills } : {}),
            },
          };
        },
      },
      closeDay: {
        useMutation: (options: unknown) => {
          mocks.closeOptions(options);
          return {
            mutate: mocks.mutate,
            reset: vi.fn(),
            data: mocks.mutationClose,
            error: mocks.mutationError,
          };
        },
      },
      dayReopenAccess: {
        useQuery: (input: unknown) => {
          mocks.reopenAccessInput(input);
          return { data: { authorized: mocks.reopenAuthorized }, isSuccess: true };
        },
      },
      reopenDay: {
        useMutation: () => ({
          mutate: mocks.reopenMutate,
          reset: vi.fn(),
          isPending: false,
          error: mocks.reopenError,
        }),
      },
      shiftHandoverNote: {
        useQuery: () => ({ data: { note: 'Draft shift handover' }, isLoading: false }),
      },
      closeAnomalyCheck: {
        useQuery: () => ({
          isLoading: false,
          error: mocks.checkError,
          refetch: vi.fn(),
          data: mocks.checkError
            ? undefined
            : {
                policyVersion: 'CC01-2026-11-01',
                narrative: 'Cash-close check for 2026-09-29 (closed). No rule flagged this close.',
                findings: mocks.checkFindings,
              },
        }),
      },
    },
  },
}));
vi.mock('@/lib/pharmacy/counter-browser-print', () => ({
  printCounterBrowserZReport: mocks.printZReport,
}));
import { workspaceToday } from '@/lib/timezone';
import {
  cashMinor,
  drawerOpenedLabel,
  openBillsWarning,
  otherOperatorMovementLabel,
  PharmacyDayCloseConsole,
} from './day-close-console';
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
});
beforeEach(() => {
  sessionStorage.clear();
  mocks.accountId = 'owner';
  mocks.entitlementOrganizationId = 'org';
  mocks.fetching = false;
  mocks.mutationClose = null;
  mocks.mutationError = null;
  mocks.refundReviewAccess = { isPending: false, error: null };
  mocks.drawerId = 'd';
  mocks.zone = WORKSPACE_ZONE;
  mocks.role = 'ADMIN';
  mocks.enabledModules = ['pharmacy-counter'];
  mocks.sessionStatus = 'authenticated';
  mocks.sessionRevoked = false;
  mocks.organizationId = 'org';
  mocks.branches = [{ id: 'b', name: 'Main' }];
  mocks.branchesError = null;
  mocks.loading = false;
  mocks.error = null;
  mocks.close = null;
  mocks.closeFollowsReopen = false;
  mocks.checkFindings = [];
  mocks.checkError = null;
  mocks.extraDrawers = [];
  mocks.extraTenders = [];
  mocks.openBills = undefined;
  mocks.accessUserId = 'owner';
  mocks.accessOrganizationId = 'org';
  mocks.accessInput.mockReset();
  mocks.accessCapabilities = [];
  mocks.accessLoading = false;
  mocks.accessError = null;
  mocks.accessOptions.mockReset();
  mocks.mutate.mockReset();
  mocks.closeOptions.mockReset();
  mocks.reopenAccessInput.mockReset();
  mocks.invalidateTradingDay.mockReset();
  mocks.reopenMutate.mockReset();
  mocks.reopenAuthorized = true;
  mocks.approvalCodeRequired = false;
  mocks.reopenError = null;
  mocks.previewInput.mockReset();
  mocks.printZReport.mockReset();
});
describe('day-close console', () => {
  it('DEV-1073: a close refused for an unsettled refund links a manager to the refunds screen', () => {
    mocks.mutationError = new Error('PROVIDER_REFUND_OPEN');
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'A card or wallet refund is not settled yet'
    );
    expect(screen.getByRole('alert')).not.toHaveTextContent('PROVIDER_REFUND_OPEN');
    expect(
      screen.getByRole('link', { name: 'Review refunds waiting for a person' })
    ).toHaveAttribute(
      'href',
      expect.stringMatching(/^\/pharmacy\/accounts\/refund-reviews\?branch=/)
    );
  });

  it('DEV-1073: the same refusal names no link to a person who may not open the screen', () => {
    mocks.mutationError = new Error('PROVIDER_REFUND_OPEN');
    mocks.refundReviewAccess = { isPending: false, error: { data: { code: 'FORBIDDEN' } } };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Ask a manager or owner to review it, then try again.')).toBeVisible();
    expect(screen.queryByRole('link', { name: /Review refunds/ })).toBeNull();
  });

  it('does not read browser drafts during server rendering', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem');
    expect(renderToString(<PharmacyDayCloseConsole />)).toContain('Day close');
    expect(read).not.toHaveBeenCalled();
  });

  it('retains a rejected close draft and still validates restored invalid amounts', () => {
    const view = render(<PharmacyDayCloseConsole />);
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.34' },
    });
    fireEvent.change(screen.getByLabelText(/Variance note/), { target: { value: 'Recount' } });
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Close and lock day' }));
    mocks.mutationError = new Error('Close refused');
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('alert')).toBeInTheDocument();
    view.unmount();
    const restored = render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
    expect(screen.getByLabelText(/Variance note/)).toHaveValue('Recount');
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.345' },
    });
    restored.unmount();
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText(/^Counted cash for drawer 1/)).toHaveValue('12.345');
    expect(screen.getByLabelText(/^Counted cash for drawer 1/)).toHaveAttribute(
      'aria-invalid',
      'true'
    );
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeDisabled();
    expect(mocks.mutate).toHaveBeenCalledTimes(1);
  });

  it('never applies a saved count to a different drawer', () => {
    const view = render(<PharmacyDayCloseConsole />);
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.34' },
    });
    view.unmount();
    mocks.drawerId = 'new-drawer';
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('');
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeDisabled();
  });

  it('warns if the sessionStorage getter itself is blocked', () => {
    vi.spyOn(window, 'sessionStorage', 'get').mockImplementation(() => {
      throw new Error('Blocked');
    });
    render(<PharmacyDayCloseConsole />);
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.34' },
    });
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
    expect(screen.getByRole('alert')).toHaveTextContent(/Leaving this page may discard/);
  });

  it('restores counts and the variance note after a full remount, requiring fresh confirmation', () => {
    const view = render(<PharmacyDayCloseConsole />);
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.34' },
    });
    fireEvent.change(screen.getByLabelText(/Variance note/), {
      target: { value: 'Recount in progress' },
    });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeEnabled();
    view.unmount();
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
    expect(screen.getByLabelText(/Variance note/)).toHaveValue('Recount in progress');
    expect(screen.getByRole('checkbox')).not.toBeChecked();
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeDisabled();
    expect(mocks.mutate).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Close and lock day' }));
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        counts: [{ drawerSessionId: 'd', countedCashMinor: 1234 }],
        varianceNote: 'Recount in progress',
      })
    );
  });

  it.each(['account', 'organization', 'branch', 'date'])(
    'isolates drafts by %s and restores the original scope when returning',
    (scope) => {
      mocks.branches.push({ id: 'b2', name: 'Second' });
      const original = { branch: 'b', date: '2026-11-06' };
      const view = render(<PharmacyDayCloseConsole initial={original} />);
      fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
        target: { value: '12.34' },
      });
      fireEvent.change(screen.getByLabelText(/Variance note/), {
        target: { value: 'Original scope' },
      });
      view.unmount();
      if (scope === 'account') mocks.accountId = 'other-owner';
      if (scope === 'organization') {
        mocks.organizationId = 'other-org';
        mocks.entitlementOrganizationId = 'other-org';
      }
      const other = render(
        <PharmacyDayCloseConsole
          initial={{
            branch: scope === 'branch' ? 'b2' : 'b',
            date: scope === 'date' ? '2026-11-07' : original.date,
          }}
        />
      );
      expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('');
      expect(screen.getByLabelText(/Variance note/)).toHaveValue('');
      fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
        target: { value: '99.00' },
      });
      other.unmount();
      mocks.accountId = 'owner';
      mocks.organizationId = 'org';
      mocks.entitlementOrganizationId = 'org';
      render(<PharmacyDayCloseConsole initial={original} />);
      expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
      expect(screen.getByLabelText(/Variance note/)).toHaveValue('Original scope');
    }
  );

  it('keeps edits during a same-mount preview refetch and persists the explicit count reset', () => {
    const view = render(<PharmacyDayCloseConsole />);
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '12.34' },
    });
    fireEvent.change(screen.getByLabelText(/Variance note/), { target: { value: 'Recount' } });
    mocks.fetching = true;
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
    mocks.fetching = false;
    view.rerender(<PharmacyDayCloseConsole />);
    fireEvent.click(screen.getByRole('button', { name: 'Refresh preview' }));
    view.unmount();
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('');
    expect(screen.getByLabelText(/Variance note/)).toHaveValue('Recount');
  });

  it.each(['mutation', 'preview'])(
    'clears a completed draft when %s reports the close',
    (source) => {
      const view = render(<PharmacyDayCloseConsole />);
      fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
        target: { value: '12.34' },
      });
      fireEvent.change(screen.getByLabelText(/Variance note/), { target: { value: 'Short' } });
      expect(sessionStorage.length).toBe(1);
      const recorded = {
        id: 'c1',
        cashExpectedMinor: 12500,
        cashCountedMinor: 1234,
        isFinal: true,
      };
      if (source === 'mutation') mocks.mutationClose = recorded;
      else mocks.close = recorded;
      view.rerender(<PharmacyDayCloseConsole />);
      expect(screen.getByRole('button', { name: 'Print Z-report' })).toBeInTheDocument();
      expect(sessionStorage.length).toBe(0);
      view.unmount();
      mocks.close = null;
      mocks.mutationClose = null;
      render(<PharmacyDayCloseConsole />);
      expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('');
      expect(screen.getByLabelText(/Variance note/)).toHaveValue('');
    }
  );

  it.each(['{broken', JSON.stringify({ counts: { d: 1234 }, note: 'wrong type' })])(
    'ignores a malformed stored draft without crashing',
    (raw) => {
      const view = render(<PharmacyDayCloseConsole />);
      fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
        target: { value: '12.34' },
      });
      const key = sessionStorage.key(0)!;
      view.unmount();
      sessionStorage.setItem(key, raw);
      render(<PharmacyDayCloseConsole />);
      expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('');
      expect(screen.getByRole('alert')).toHaveTextContent(/Leaving this page may discard/);
    }
  );

  it.each(['getItem', 'setItem'] as const)(
    'warns when storage %s fails and keeps edits usable',
    (method) => {
      vi.spyOn(Storage.prototype, method).mockImplementation(() => {
        throw new Error('Storage blocked');
      });
      render(<PharmacyDayCloseConsole />);
      fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
        target: { value: '12.34' },
      });
      expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('12.34');
      expect(screen.getByRole('alert')).toHaveTextContent(/Leaving this page may discard/);
    }
  );

  it('uses the organization currency throughout reconciliation', () => {
    render(<PharmacyDayCloseConsole />);

    expect(screen.getByText('Open day')).toBeInTheDocument();
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toBeInTheDocument();
    expect(screen.getByText('Pharmacy · USD')).toBeInTheDocument();
    expect(screen.getByText('Expected cash · USD')).toBeInTheDocument();
    expect(screen.getByText('Counted cash · USD')).toBeInTheDocument();
    expect(screen.getByText('Variance · USD')).toBeInTheDocument();
    expect(screen.getByText('Expected: USD 125.00')).toBeInTheDocument();
    expect(screen.getByRole('group', { name: 'Tender totals' })).toBeInTheDocument();
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toBeInTheDocument();
    expect(
      screen.getByText('· Received 130.00 · Refunds 5.00 · Net 125.00 USD')
    ).toBeInTheDocument();
    expect(screen.queryByText(/PKR/)).not.toBeInTheDocument();
  });

  it('DEV-713 lists who confirmed manual card and wallet tenders, by type', () => {
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      grossSalesMinor: 1300,
      refundTotalMinor: 0,
      netSalesMinor: 1300,
      cashExpectedMinor: 0,
      cashCountedMinor: 0,
      cashVarianceMinor: 0,
      isFinal: true,
      tenderTotals: [
        {
          type: 'CARD',
          amountMinor: 1300,
          refundMinor: 0,
          netMinor: 1300,
          confirmers: [
            { name: 'Ayesha Karim', count: 1, amountMinor: 250 },
            { name: 'Bilal Shah', count: 2, amountMinor: 1050 },
          ],
        },
        { type: 'CASH', amountMinor: 500, refundMinor: 0, netMinor: 500 },
      ],
    };
    render(<PharmacyDayCloseConsole />);
    const card = screen.getByRole('list', { name: 'Card confirmed by' });
    expect(card).toHaveTextContent('Confirmed by Ayesha Karim · 1 payment · 2.50 USD');
    expect(card).toHaveTextContent('Confirmed by Bilal Shah · 2 payments · 10.50 USD');
    expect(screen.queryByRole('list', { name: 'CASH confirmed by' })).not.toBeInTheDocument();
  });

  describe('payment photo after day close', () => {
    const transfer = {
      type: 'BANK_TRANSFER',
      amountMinor: 250,
      refundMinor: 0,
      netMinor: 250,
      details: [{ id: 'paid', label: 'Bank transfer', amountMinor: 250 }],
    };
    const report = {
      id: 'c1',
      isFinal: true,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      tenderTotals: [transfer],
    };
    beforeEach(() => {
      mocks.extraTenders = [transfer];
    });

    it('locks a pending removal on mutation and checks again after reopening', async () => {
      const status = vi
        .spyOn(globalThis, 'fetch')
        .mockResolvedValueOnce(Response.json({ attached: true, editable: true }))
        .mockResolvedValueOnce(Response.json({ attached: true, editable: true }));
      const view = render(<PharmacyDayCloseConsole />);
      fireEvent.click(screen.getByText('Payment photo (optional)'));
      fireEvent.click(await screen.findByRole('button', { name: 'Remove photo' }));
      expect(screen.getByRole('button', { name: 'Confirm removal' })).toBeVisible();

      mocks.mutationClose = report;
      view.rerender(<PharmacyDayCloseConsole />);
      expect(screen.queryByText('Confirm removal')).toBeNull();
      expect(screen.queryByLabelText('Replace photo')).toBeNull();
      expect(screen.queryByLabelText('Payment photo from rear camera')).toBeNull();
      expect(screen.getByRole('link', { name: 'View photo (new tab)' })).toBeVisible();
      expect(screen.getByText('The day is closed. Photo is read-only.')).toBeVisible();

      mocks.mutationClose = null;
      mocks.close = { ...report, reopen: { reason: 'Early close', createdAt: new Date() } };
      view.rerender(<PharmacyDayCloseConsole />);
      expect(screen.queryByText('Confirm removal')).toBeNull();
      expect(screen.queryByLabelText('Replace photo')).toBeNull();
      fireEvent.click(screen.getByText('Payment photo (optional)'));
      expect(await screen.findByRole('button', { name: 'Remove photo' })).toBeVisible();
      expect(status).toHaveBeenCalledTimes(2);
      expect(status).toHaveBeenLastCalledWith('/api/pharmacy/payment-photo?tender=paid&status=1', {
        cache: 'no-store',
      });
    });

    it('discards removal when a preview skips straight to another reopen', async () => {
      const status = vi
        .spyOn(globalThis, 'fetch')
        .mockImplementation(async () => Response.json({ attached: true, editable: true }));
      const view = render(<PharmacyDayCloseConsole />);
      fireEvent.click(screen.getByText('Payment photo (optional)'));
      for (const id of ['r1', 'r2']) {
        fireEvent.click(await screen.findByRole('button', { name: 'Remove photo' }));
        expect(screen.getByRole('button', { name: 'Confirm removal' })).toBeVisible();
        mocks.close = {
          ...report,
          id: 'close-' + id,
          reopen: { id, reason: 'Early close', createdAt: new Date() },
        };
        view.rerender(<PharmacyDayCloseConsole />);
        expect(screen.queryByText('Confirm removal')).toBeNull();
        expect(screen.queryByLabelText('Replace photo')).toBeNull();
        fireEvent.click(screen.getByText('Payment photo (optional)'));
      }
      expect(await screen.findByRole('button', { name: 'Remove photo' })).toBeVisible();
      expect(status).toHaveBeenCalledTimes(3);
    });

    it('rejects a late editable status when the preview reports a close', async () => {
      const pending = Promise.withResolvers<Response>();
      vi.spyOn(globalThis, 'fetch').mockReturnValueOnce(pending.promise);
      const view = render(<PharmacyDayCloseConsole />);
      fireEvent.click(screen.getByText('Payment photo (optional)'));
      expect(await screen.findByText('Checking payment photo…')).toBeVisible();

      mocks.close = report;
      view.rerender(<PharmacyDayCloseConsole />);
      await act(async () => pending.resolve(Response.json({ attached: false, editable: true })));
      expect(screen.queryByLabelText('Add photo')).toBeNull();
      expect(screen.queryByRole('button', { name: 'Take photo with rear camera' })).toBeNull();
      expect(screen.getByText('The day is closed. No photo attached.')).toBeVisible();
    });
  });

  it('DEV-1045 shows each card and transfer without evidence in its day-close list', () => {
    mocks.close = {
      id: 'close',
      sequence: 1,
      isFinal: true,
      grossSalesMinor: 100,
      refundTotalMinor: 0,
      netSalesMinor: 100,
      cashExpectedMinor: 0,
      cashCountedMinor: 0,
      cashVarianceMinor: 0,
      tenderTotals: [
        ['CARD', 'No slip details'],
        ['BANK_TRANSFER', 'No transfer details'],
      ].map(([type, label]) => ({
        type,
        amountMinor: 50,
        netMinor: 50,
        refundMinor: 0,
        details: [{ id: type, label, amountMinor: 50 }],
      })),
    };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('list', { name: 'CARD payment details' })).toHaveTextContent(
      'No slip details'
    );
    expect(screen.getByRole('list', { name: 'BANK_TRANSFER payment details' })).toHaveTextContent(
      'No transfer details'
    );
  });

  it('DEV-713 lists two confirmers who share a name as separate rows', () => {
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      grossSalesMinor: 300,
      refundTotalMinor: 0,
      netSalesMinor: 300,
      cashExpectedMinor: 0,
      cashCountedMinor: 0,
      cashVarianceMinor: 0,
      isFinal: true,
      tenderTotals: [
        {
          type: 'CARD',
          amountMinor: 300,
          refundMinor: 0,
          netMinor: 300,
          confirmers: [
            { id: 'u1', name: 'Ali', count: 1, amountMinor: 100 },
            { id: 'u2', name: 'Ali', count: 1, amountMinor: 200 },
          ],
        },
      ],
    };
    render(<PharmacyDayCloseConsole />);
    const rows = screen.getAllByText(/^Confirmed by Ali/);
    expect(rows.map((row) => row.textContent)).toEqual([
      'Confirmed by Ali · 1 payment · 1.00 USD',
      'Confirmed by Ali · 1 payment · 2.00 USD',
    ]);
  });

  it('uses the organization currency in a recorded close and the printable Z-report', () => {
    const recorded = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      grossSalesMinor: 10000,
      refundTotalMinor: 0,
      netSalesMinor: 10000,
      cashExpectedMinor: 10000,
      cashCountedMinor: 10000,
      cashVarianceMinor: 0,
      isFinal: true,
      tenderTotals: [{ type: 'CASH', amountMinor: 13000, refundMinor: 500, netMinor: 12500 }],
    };
    mocks.close = recorded;
    render(<PharmacyDayCloseConsole />);

    expect(screen.getByText('Day closed')).toBeInTheDocument();
    expect(screen.getByText(/Day closed\. New tenders/)).toBeInTheDocument();
    expect(screen.getByText('Pharmacy · USD')).toBeInTheDocument();
    expect(screen.getByText('Expected cash · USD')).toBeInTheDocument();
    expect(screen.getByText('Counted cash · USD')).toBeInTheDocument();
    expect(screen.getByText('Variance · USD')).toBeInTheDocument();
    expect(
      screen.getByText('· Received 130.00 · Refunds 5.00 · Net 125.00 USD')
    ).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Print Z-report' }));
    expect(mocks.printZReport).toHaveBeenCalledWith(
      expect.objectContaining({ ...recorded, currency: 'USD' }),
      'en'
    );
    expect(screen.queryByText(/PKR/)).not.toBeInTheDocument();
  });

  it('parses exact cash minor units without rounding an invalid amount', () => {
    expect(cashMinor('125.01')).toBe(12501);
    expect(cashMinor('0')).toBe(0);
    for (const bad of ['', '-1', '1.001', '1e3', '21474836.48']) expect(cashMinor(bad)).toBeNull();
  });
  it('labels a drawer by its opener and time, never by the device identifier', () => {
    render(<PharmacyDayCloseConsole />);
    const label = screen.getByText(/^Drawer 1 ·/);
    expect(label).toHaveTextContent(/Drawer 1 · Opened \d{2}:\d{2} by Ayesha Karim · Open/);
    expect(label).not.toHaveTextContent(/counter-0f3b9a5e/);
    expect(
      drawerOpenedLabel({ openedAt: '2026-09-29T04:12:00Z', openedBy: null }, WORKSPACE_ZONE)
    ).toMatch(/^Opened \d{2}:\d{2}$/);
  });
  it('reads every time on the screen in the workspace zone, not the browser’s', () => {
    // The guard that makes this test mean something wherever it runs.
    expect(Intl.DateTimeFormat().resolvedOptions().timeZone).not.toBe(WORKSPACE_ZONE);
    // 04:12 UTC is 13:12 in Tokyo, 09:12 in Karachi.
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText(/^Drawer 1 ·/)).toHaveTextContent(
      'Drawer 1 · Opened 13:12 by Ayesha Karim · Open'
    );
    expect(
      drawerOpenedLabel({ openedAt: '2026-09-29T04:12:00Z', openedBy: null }, 'America/Chicago')
    ).toBe('Opened 23:12');
  });
  it('opens on today in the workspace zone', () => {
    // 16:30 UTC on the 21st is already the 22nd in Tokyo, still the 21st in
    // Karachi and in UTC.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T16:30:00.000Z') });
    expect(workspaceToday(WORKSPACE_ZONE)).toBe('2026-10-22');
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Business date')).toHaveValue('2026-10-22');
    expect(mocks.previewInput).toHaveBeenLastCalledWith({
      branchId: 'b',
      businessDate: new Date('2026-10-22T00:00:00.000Z'),
    });
  });
  it.each([false, true])('refreshes the maximum at workspace midnight, picked=%s', (picked) => {
    vi.useFakeTimers({ now: new Date('2026-10-21T14:59:30.000Z') });
    render(<PharmacyDayCloseConsole />);
    const date = screen.getByLabelText('Business date');
    if (picked) fireEvent.change(date, { target: { value: '2026-10-20' } });
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '124.00' },
    });
    expect(date).toHaveAttribute('max', '2026-10-21');

    act(() => vi.advanceTimersByTime(30_000));

    expect(date).toHaveAttribute('max', '2026-10-22');
    expect(date).toHaveValue(picked ? '2026-10-20' : '2026-10-21');
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toHaveValue('124.00');
    fireEvent.change(date, { target: { value: '2026-10-22' } });
    expect(date).toBeValid();
    expect(mocks.previewInput).toHaveBeenLastCalledWith({
      branchId: 'b',
      businessDate: new Date('2026-10-22T00:00:00.000Z'),
    });
  });
  it('refreshes the maximum when a suspended tab regains focus', () => {
    vi.useFakeTimers({ now: new Date('2026-10-21T14:59:30.000Z') });
    render(<PharmacyDayCloseConsole />);
    vi.setSystemTime(new Date('2026-10-22T15:01:00.000Z'));
    fireEvent.focus(window);
    expect(screen.getByLabelText('Business date')).toHaveAttribute('max', '2026-10-23');
    expect(screen.getByLabelText('Business date')).toHaveValue('2026-10-21');
  });
  it('waits for the selected branch’s day end before advancing the maximum', () => {
    vi.useFakeTimers({ now: new Date('2026-10-21T17:59:30.000Z') });
    mocks.branches.push({
      id: 'late',
      name: 'Late',
      businessDayEndsAtHistory: [{ from: '2026-10-01', hour: 3 }],
    });
    render(<PharmacyDayCloseConsole initial={{ branch: 'late' }} />);
    const date = screen.getByLabelText('Business date');
    expect(date).toHaveAttribute('max', '2026-10-21');
    act(() => vi.advanceTimersByTime(30_000));
    expect(date).toHaveAttribute('max', '2026-10-22');
    expect(date).toHaveValue('2026-10-21');
  });
  it.each(['PKT', 'UTC+5'])(
    'still renders, in UTC, for a stored zone Intl refuses (%s)',
    (zone) => {
      // Settings once saved any text; Intl throws a RangeError on such a zone.
      expect(() => new Intl.DateTimeFormat('en', { timeZone: zone })).toThrow(RangeError);
      mocks.zone = zone;
      vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-10-21T22:30:00.000Z') });
      render(<PharmacyDayCloseConsole />);
      // 04:12 UTC; and 22:30 UTC on the 21st is still the 21st in UTC.
      expect(screen.getByText(/^Drawer 1 ·/)).toHaveTextContent(
        'Drawer 1 · Opened 04:12 by Ayesha Karim · Open'
      );
      expect(screen.getByLabelText('Business date')).toHaveValue('2026-10-21');
      expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
      expect(drawerOpenedLabel({ openedAt: '2026-09-29T04:12:00Z', openedBy: null }, zone)).toBe(
        'Opened 04:12'
      );
    }
  );
  it('shows permission denial when the server refuses day close', () => {
    mocks.role = 'MEMBER';
    mocks.accessCapabilities = ['pharmacy:dispense', 'pharmacy:counter'];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('heading', { level: 1, name: 'Day close' })).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent(
      'This day-close screen requires day-close permission. Ask the owner to give you day-close access.'
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Close and lock day' })).not.toBeInTheDocument();
    expect(mocks.previewInput).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  // DEV-505: a Manager (not ADMIN) closes the day for the branches the server
  // scopes them to, and is offered no other branch.
  it('opens for a Manager on only the branches the server allows', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:procurement', 'pharmacy:close'];
    mocks.branches = [{ id: 'assigned', name: 'Assigned branch' }];
    render(<PharmacyDayCloseConsole />);
    const branch = screen.getByRole('combobox', { name: 'Branch' });
    expect(branch).toHaveTextContent('Assigned branch');
    const native = document.querySelector<HTMLSelectElement>(
      'select[data-slot="select-native-control"]'
    )!;
    expect(native).toHaveValue('assigned');
    expect(Array.from(native.options).map((o) => o.value)).toEqual(['assigned']);
    expect(mocks.previewInput).toHaveBeenCalledWith(
      expect.objectContaining({ branchId: 'assigned' })
    );
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
  });
  it('shows permission denial when the server refuses the day-close branch list (DEV-505)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:close'];
    mocks.branchesError = {
      message: 'Day-close permission is required to reconcile and close a day.',
      data: { code: 'FORBIDDEN' },
    };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'This day-close screen requires day-close permission. Ask the owner to give you day-close access.'
    );
    expect(screen.queryByRole('combobox')).not.toBeInTheDocument();
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('opens the close for a Pharmacist the server grants pharmacy:close (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:dispense', 'pharmacy:close'];
    render(<PharmacyDayCloseConsole />);
    expect(mocks.accessOptions).toHaveBeenCalledWith(expect.objectContaining({ enabled: true }));
    expect(screen.queryByText('Day close unavailable')).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
    expect(mocks.previewInput).toHaveBeenCalledWith(expect.objectContaining({ branchId: 'b' }));
  });
  it('keeps the owner-only cash-close check from a Pharmacist closer (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:close'];
    mocks.close = {
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
    };
    render(<PharmacyDayCloseConsole />);
    expect(mocks.previewInput).toHaveBeenCalled();
    expect(screen.queryByText('Cash-close check')).not.toBeInTheDocument();
  });
  it('waits for the day-close grant before opening the close for a member (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessLoading = true;
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent('Checking day-close access…');
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('ignores a day-close grant answered for another signed-in identity (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessUserId = 'someone-else';
    mocks.accessCapabilities = ['pharmacy:close'];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Day close unavailable')).toBeInTheDocument();
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('ignores a day-close grant answered for another workspace (DEV-240)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessOrganizationId = 'previous-org';
    mocks.accessCapabilities = ['pharmacy:close'];
    render(<PharmacyDayCloseConsole />);
    expect(mocks.accessInput).toHaveBeenLastCalledWith({ userId: 'owner', organizationId: 'org' });
    expect(screen.getByText('Day close unavailable')).toBeInTheDocument();
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('does not blame permissions when the day-close grant could not be read (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessError = { message: 'Network unavailable', data: { code: 'INTERNAL_SERVER_ERROR' } };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Could not check day-close access. Reload the page to try again.'
    );
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('treats a refused day-close grant read as a missing permission (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessError = { message: 'Forbidden', data: { code: 'FORBIDDEN' } };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'This day-close screen requires day-close permission.'
    );
  });
  it('retries a transient day-close grant failure but never a refusal (DEV-127)', () => {
    mocks.role = 'EMPLOYEE';
    render(<PharmacyDayCloseConsole />);
    const { retry } = mocks.accessOptions.mock.calls[0][0] as {
      retry: (failures: number, error: { data?: { code: string } }) => boolean;
    };
    expect(retry(0, { data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe(true);
    expect(retry(2, { data: { code: 'INTERNAL_SERVER_ERROR' } })).toBe(false);
    expect(retry(0, { data: { code: 'FORBIDDEN' } })).toBe(false);
  });
  it('does not ask the rail read for an administrator', () => {
    render(<PharmacyDayCloseConsole />);
    expect(mocks.accessOptions).toHaveBeenCalledWith(expect.objectContaining({ enabled: false }));
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
  });
  it('names the missing counter module for an administrator', () => {
    mocks.enabledModules = [];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'The Pharmacy Counter module is not enabled for this workspace. Ask your workspace administrator to enable it for day close.'
    );
    expect(mocks.previewInput).not.toHaveBeenCalled();
    expect(mocks.mutate).not.toHaveBeenCalled();
  });
  it('preserves session recovery guidance instead of requesting a permission grant', () => {
    mocks.sessionRevoked = true;
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Your session has ended. Please sign in again.'
    );
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('asks a signed-out operator to sign in to the pharmacy workspace', () => {
    mocks.sessionStatus = 'unauthenticated';
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sign in to this pharmacy workspace to reconcile and close a day.'
    );
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('does not blame permission while access is loading', () => {
    mocks.sessionStatus = 'loading';
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent('Checking day-close access…');
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('asks an operator in another workspace to sign in to this pharmacy', () => {
    mocks.organizationId = 'other-org';
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('status')).toHaveTextContent(
      'Sign in to this pharmacy workspace to reconcile and close a day.'
    );
    expect(mocks.previewInput).not.toHaveBeenCalled();
  });
  it('shows loading and retryable errors', () => {
    mocks.loading = true;
    const view = render(<PharmacyDayCloseConsole />);
    expect(screen.getByText(/Loading cash movements/)).toBeInTheDocument();
    mocks.loading = false;
    mocks.error = new Error('Network unavailable');
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByRole('alert')).toHaveTextContent('Network unavailable');
    expect(screen.getByRole('button', { name: 'Retry preview' })).toBeInTheDocument();
  });
  it('labels a re-close reason as the reopen reason, and a first close reason as the variance note', () => {
    const recorded = { cashExpectedMinor: 12500, cashCountedMinor: 12400, isFinal: true };
    mocks.close = { ...recorded, id: 'c1', sequence: 1, supersedesCloseId: null, reason: 'Short' };
    const view = render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Variance note: Short')).toBeInTheDocument();
    mocks.close = { ...recorded, id: 'c1', sequence: 1, supersedesCloseId: null, reason: null };
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Variance note: No variance recorded.')).toBeInTheDocument();
    mocks.close = {
      ...recorded,
      id: 'c2',
      sequence: 2,
      supersedesCloseId: 'c1',
      reason: 'Late refund',
    };
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Reopen reason: Late refund')).toBeInTheDocument();
    expect(screen.queryByText(/^Variance note:/)).not.toBeInTheDocument();
    mocks.close = {
      ...recorded,
      id: 'c3',
      sequence: 3,
      supersedesCloseId: null,
      reason: 'Recount',
    };
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Reopen reason: Recount')).toBeInTheDocument();
  });
  it('requires a count, variance note and explicit confirmation before submitting', () => {
    render(<PharmacyDayCloseConsole />);
    const submit = screen.getByRole('button', { name: 'Close and lock day' });
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '124.00' },
    });
    expect(screen.getByTestId('Variance')).toHaveTextContent('-1.00');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submit).toBeDisabled();
    fireEvent.change(screen.getByLabelText(/Variance note/), {
      target: { value: 'Short by one dollar' },
    });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(mocks.mutate).toHaveBeenCalledWith(
      expect.objectContaining({
        counts: [{ drawerSessionId: 'd', countedCashMinor: 12400 }],
        varianceNote: 'Short by one dollar',
      })
    );
  });
  it('warns that locking stops trading and only the owner or a manager can reopen today, before and after the close', () => {
    const view = render(<PharmacyDayCloseConsole />);
    const warning = screen.getByRole('note', { name: 'Locking stops trading' });
    expect(warning).toHaveTextContent('Locking this day stops trading on it.');
    expect(warning).toHaveTextContent(
      /Only the owner or a manager can reopen today.s business day for trading, with a reason and their PIN; earlier days stay locked/
    );
    // A superseding close report is a correction, not a reopen: the day stays locked.
    expect(warning).toHaveTextContent(
      /re-record the close report with a reason, but that alone never reopens the day/
    );
    expect(screen.getByLabelText(/locking this day stops trading on it/)).toBeInTheDocument();
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
    };
    view.rerender(<PharmacyDayCloseConsole />);
    expect(
      screen.getByText(/The owner or a manager can reopen today for trading with a reason/)
    ).toHaveTextContent(
      /re-record this close report with a reason, but that alone never reopens the day/
    );
  });
  it('lets the owner reopen today for trading with a reason and their PIN (DEV-631)', () => {
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      reopen: null,
    };
    render(<PharmacyDayCloseConsole />);
    const form = screen.getByRole('form', { name: 'Reopen today for trading' });
    const submit = within(form).getByRole('button', { name: 'Reopen day for trading' });
    expect(submit).toBeDisabled();
    fireEvent.change(within(form).getByLabelText('Reason for reopening'), {
      target: { value: 'Closed early by mistake' },
    });
    // A reason alone is not enough: the owner re-enters their own PIN for this action.
    expect(submit).toBeDisabled();
    const pin = within(form).getByLabelText('Your staff PIN');
    expect(pin).toHaveAttribute('type', 'password');
    expect(pin).toHaveAttribute('maxlength', '8');
    expect(pin).toHaveAccessibleDescription(
      'Re-enter your 4 to 8 digit staff PIN to confirm this reopen.'
    );
    fireEvent.change(pin, { target: { value: '12' } });
    expect(submit).toBeDisabled();
    fireEvent.change(pin, { target: { value: '4321' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    const today = workspaceToday(WORKSPACE_ZONE);
    expect(mocks.reopenMutate).toHaveBeenCalledWith(
      {
        branchId: 'b',
        businessDate: new Date(`${today}T00:00:00.000Z`),
        closeId: 'c1',
        reason: 'Closed early by mistake',
        ownerPin: '4321',
      },
      expect.objectContaining({
        onSuccess: expect.any(Function),
        onSettled: expect.any(Function),
      })
    );
    const callbacks = mocks.reopenMutate.mock.calls[0]![1] as { onSettled: () => void };
    act(() => callbacks.onSettled());
    expect(pin).toHaveValue('');
    expect(within(form).getByLabelText('Reason for reopening')).toHaveValue(
      'Closed early by mistake'
    );
    // The access check is for this branch, the one reopenDay re-checks.
    expect(mocks.reopenAccessInput).toHaveBeenLastCalledWith({ branchId: 'b' });
    // A reopen refreshes the counter's closed-day status for this branch at once.
    const { onSuccess } = mocks.reopenMutate.mock.calls[0]![1] as { onSuccess: () => void };
    act(() => onSuccess());
    expect(mocks.invalidateTradingDay).toHaveBeenCalledWith({ branchId: 'b' });
  });
  it('requires exactly six digits from the authenticator app when approval codes are on', () => {
    mocks.approvalCodeRequired = true;
    mocks.close = {
      id: 'c1',
      sequence: 1,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
    };
    render(<PharmacyDayCloseConsole />);
    const form = within(screen.getByRole('form', { name: 'Reopen today for trading' }));
    const field = form.getByLabelText('Your authenticator code');
    expect(field).toHaveAttribute('maxlength', '6');
    expect(field).toHaveAccessibleDescription(/6-digit code from your authenticator app/);
    expect(screen.getByText(/The owner or a manager can reopen today/)).toHaveTextContent(
      'their authenticator code'
    );
    fireEvent.change(form.getByLabelText('Reason for reopening'), {
      target: { value: 'Closed early by mistake' },
    });
    const submit = form.getByRole('button', { name: 'Reopen day for trading' });
    fireEvent.change(field, { target: { value: '4321' } });
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: '01234567' } });
    expect(submit).toBeDisabled();
    fireEvent.change(field, { target: { value: '012345' } });
    expect(submit).toBeEnabled();
    fireEvent.click(submit);
    expect(mocks.reopenMutate).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ ownerPin: '012345' }),
      expect.any(Object)
    );
  });

  it.each([
    'Set up your approval code first',
    'Set up your authenticator app for approvals before continuing.',
  ])('links to setup if the server refuses an unenrolled approver: %s', (message) => {
    mocks.approvalCodeRequired = true;
    mocks.close = {
      id: 'c1',
      sequence: 1,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
    };
    mocks.reopenError = new Error(message);
    render(<PharmacyDayCloseConsole />);
    const form = within(screen.getByRole('form', { name: 'Reopen today for trading' }));
    expect(
      within(form.getByRole('alert')).getByRole('link', {
        name: 'Set up your approval code first',
      })
    ).toHaveAttribute('href', '/approval-authenticator-setup');
  });

  it('links to Your PIN first when an approver has no staff PIN in code mode', () => {
    mocks.approvalCodeRequired = true;
    mocks.close = {
      id: 'c1',
      sequence: 1,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
    };
    mocks.reopenError = new Error(
      'You have not set up your PIN yet. Create it in Settings, Your PIN, then try again.'
    );
    render(<PharmacyDayCloseConsole />);
    const alert = within(screen.getByRole('form', { name: 'Reopen today for trading' })).getByRole(
      'alert'
    );
    expect(within(alert).getByRole('link', { name: 'Set up your PIN' })).toHaveAttribute(
      'href',
      '/pharmacy/settings/pin'
    );
    expect(
      within(alert).queryByRole('link', { name: 'Set up your approval code first' })
    ).toBeNull();
  });

  it('refreshes the counter closed-day status once the day is closed (DEV-631)', () => {
    render(<PharmacyDayCloseConsole />);
    const { onSuccess } = mocks.closeOptions.mock.calls.at(-1)![0] as { onSuccess: () => void };
    expect(mocks.invalidateTradingDay).not.toHaveBeenCalled();
    act(() => onSuccess());
    expect(mocks.invalidateTradingDay).toHaveBeenCalledWith({ branchId: 'b' });
  });
  it('offers the reopen to a manager who closes the day (DEV-631)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:close'];
    mocks.reopenAuthorized = true;
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      reopen: null,
    };
    render(<PharmacyDayCloseConsole />);
    const form = screen.getByRole('form', { name: 'Reopen today for trading' });
    expect(within(form).getByLabelText('Your staff PIN')).toBeInTheDocument();
  });
  it('offers no reopen to a closer who is neither the owner nor a manager (DEV-631)', () => {
    mocks.role = 'EMPLOYEE';
    mocks.accessCapabilities = ['pharmacy:close'];
    mocks.reopenAuthorized = false;
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      reopen: null,
    };
    render(<PharmacyDayCloseConsole />);
    expect(
      screen.getByText(/The owner or a manager can reopen today for trading/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('form', { name: 'Reopen today for trading' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reopen day for trading' })).toBeNull();
  });
  it('offers no reopen for a past business day', () => {
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      reopen: null,
    };
    render(<PharmacyDayCloseConsole initial={{ date: '2026-09-20' }} />);
    expect(
      screen.getByText(/Only today.s business day can be reopened for trading/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reopen day for trading' })).toBeNull();
  });
  it('offers the next close once the day is reopened for trading', () => {
    mocks.close = {
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      reopen: { reason: 'Closed early by mistake', actorId: 'owner', createdAt: new Date() },
    };
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Reopened for trading')).toBeInTheDocument();
    expect(
      screen.getByText(/Reopened for trading at .*: Closed early by mistake/)
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
    expect(screen.queryByText(/^Day closed\./)).not.toBeInTheDocument();
  });
  it('labels the reason of a close that followed a reopen as the variance note', () => {
    mocks.close = {
      id: 'c2',
      sequence: 2,
      supersedesCloseId: 'c1',
      reason: 'Short by one',
      cashExpectedMinor: 12500,
      cashCountedMinor: 12400,
      isFinal: true,
      reopen: null,
    };
    mocks.closeFollowsReopen = true;
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Variance note: Short by one')).toBeInTheDocument();
    expect(screen.queryByText(/^Reopen reason:/)).not.toBeInTheDocument();
  });
  // DEV-821: the close names cash moved by anyone but the cashier running the till.
  it("lists cash moved by someone other than the till's cashier, with who ran it", () => {
    mocks.extraDrawers = [
      {
        id: 'd2',
        deviceId: 'counter-2',
        status: 'OPEN',
        openedAt: new Date('2026-09-29T05:00:00Z'),
        openedBy: 'Manager Mehreen',
        operatingCashier: 'Bilal Ahmed',
        expectedMinor: 2500,
        countedMinor: null,
        otherOperatorMovements: [
          {
            id: 'm1',
            kind: 'CASH_SALE',
            amountMinor: 2500,
            createdAt: new Date('2026-09-29T06:05:00Z'),
            actor: 'Ayesha Karim',
          },
        ],
      },
    ];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Run by Bilal Ahmed')).toBeInTheDocument();
    const note = screen.getByRole('note', {
      name: 'Drawer 2: cash moved by someone other than its cashier',
    });
    // 06:05 UTC is 15:05 in the workspace zone (Tokyo).
    expect(note).toHaveTextContent('15:05 · Cash sale · by Ayesha Karim · USD 25.00');
    // A till only its cashier used raises nothing.
    expect(
      screen.queryByRole('note', { name: 'Drawer 1: cash moved by someone other than its cashier' })
    ).not.toBeInTheDocument();
    expect(
      otherOperatorMovementLabel(
        { kind: 'PAID_OUT', createdAt: '2026-09-29T06:05:00Z', actor: null },
        'UTC'
      )
    ).toBe('06:05 · Paid out · by a former team member');
  });
  it('totals counted cash live from the drawers entered so far', () => {
    mocks.extraDrawers = [
      {
        id: 'd2',
        deviceId: 'counter-2',
        status: 'OPEN',
        openedAt: new Date('2026-09-29T05:00:00Z'),
        openedBy: 'Bilal Ahmed',
        expectedMinor: 0,
        countedMinor: null,
      },
    ];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByTestId('Counted cash')).toHaveTextContent('Awaiting count');
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 1 (USD)'), {
      target: { value: '100.00' },
    });
    expect(screen.getByTestId('Counted cash')).toHaveTextContent('100.00');
    expect(screen.getByText(/1 of 2 open drawers counted/)).toBeInTheDocument();
    // The variance waits for every drawer: a partial count is not a shortfall.
    expect(screen.getByTestId('Variance')).toHaveTextContent('Awaiting count');
    fireEvent.change(screen.getByLabelText('Counted cash for drawer 2 (USD)'), {
      target: { value: '25.50' },
    });
    expect(screen.getByTestId('Counted cash')).toHaveTextContent('125.50');
    expect(screen.getByTestId('Variance')).toHaveTextContent('0.50');
    expect(screen.queryByText(/open drawers counted/)).not.toBeInTheDocument();
  });
  it('says inline why the close button is disabled, and clears the reason once it is not', () => {
    render(<PharmacyDayCloseConsole />);
    const submit = screen.getByRole('button', { name: 'Close and lock day' });
    expect(submit).toBeDisabled();
    expect(submit).toHaveAttribute('aria-describedby', 'day-close-blocked');
    const reasons = () => document.getElementById('day-close-blocked');
    expect(reasons()).toHaveTextContent('Enter the counted cash for drawer 1.');
    expect(reasons()).toHaveTextContent('Tick the confirmation');
    const varianceNote = screen.getByLabelText(/Variance note/);
    expect(varianceNote).not.toBeRequired();
    const counted = screen.getByLabelText('Counted cash for drawer 1 (USD)');
    fireEvent.change(counted, { target: { value: '125.00' } });
    expect(varianceNote).not.toBeRequired();
    fireEvent.change(counted, { target: { value: '' } });
    expect(varianceNote).not.toBeRequired();
    expect(reasons()).toHaveTextContent('Enter the counted cash for drawer 1.');
    expect(submit).toBeDisabled();
    fireEvent.change(counted, {
      target: { value: '124.00' },
    });
    expect(varianceNote).toBeRequired();
    expect(reasons()).toHaveTextContent('Add a variance note');
    expect(reasons()).not.toHaveTextContent('Enter the counted cash');
    fireEvent.change(screen.getByLabelText(/Variance note/), { target: { value: 'Short' } });
    expect(reasons()).not.toHaveTextContent('Add a variance note');
    fireEvent.click(screen.getByRole('checkbox'));
    expect(submit).toBeEnabled();
    expect(reasons()).toBeNull();
    expect(submit).not.toHaveAttribute('aria-describedby');
  });
  it('shows the read-only cash-close check only once the day is closed', () => {
    const view = render(<PharmacyDayCloseConsole />);
    expect(screen.queryByText('Cash-close check')).not.toBeInTheDocument();
    mocks.close = {
      cashExpectedMinor: 12500,
      cashCountedMinor: 12400,
      isFinal: true,
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: 'Short',
    };
    mocks.checkFindings = [
      {
        kind: 'UNMATCHED_REFUNDS',
        severity: 'URGENT',
        explanation: '4 refunds totalling USD 900.00 have no matching stock-return record.',
      },
    ];
    view.rerender(<PharmacyDayCloseConsole />);
    expect(screen.getByText('Cash-close check')).toBeInTheDocument();
    expect(screen.getByText('1 to review')).toBeInTheDocument();
    expect(screen.getByText('Urgent')).toBeInTheDocument();
    expect(
      screen.getByText('4 refunds totalling USD 900.00 have no matching stock-return record.')
    ).toBeInTheDocument();
    expect(screen.getByText(/This check changes nothing/)).toBeInTheDocument();
    // Read-only: the panel offers no action beyond the existing close controls.
    const panel = screen.getByText('Cash-close check').closest('[data-slot="section-card"]');
    expect(
      within(panel as HTMLElement).queryByRole('button', { name: /acknowledge|resolve|reopen/i })
    ).toBeNull();
  });
  it('says a refused cash-close check is not permitted instead of offering a retry', () => {
    mocks.close = {
      cashExpectedMinor: 12500,
      cashCountedMinor: 12500,
      isFinal: true,
      id: 'c1',
      sequence: 1,
      supersedesCloseId: null,
      reason: null,
    };
    mocks.checkError = {
      message: 'Financial reports permission required.',
      data: { code: 'FORBIDDEN' },
    };
    render(<PharmacyDayCloseConsole />);
    expect(
      screen.getByText(/You don.t have permission to view the cash-close check/)
    ).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry check' })).toBeNull();
  });
  it('opens on the deep-linked branch and business day instead of today and the first branch', () => {
    mocks.branches = [
      { id: 'b', name: 'Main' },
      { id: 'b2', name: 'Second' },
    ];
    render(<PharmacyDayCloseConsole initial={{ branch: 'b2', date: '2026-09-20' }} />);
    expect(screen.getByRole('combobox', { name: 'Branch' })).toHaveTextContent('Second');
    expect(screen.getByLabelText('Business date')).toHaveValue('2026-09-20');
    expect(mocks.previewInput).toHaveBeenLastCalledWith({
      branchId: 'b2',
      businessDate: new Date('2026-09-20T00:00:00.000Z'),
    });
  });
  it('falls back to defaults for an unknown branch or malformed day in the link', () => {
    render(<PharmacyDayCloseConsole initial={{ branch: 'foreign', date: 'yesterday' }} />);
    expect(screen.getByRole('combobox', { name: 'Branch' })).toHaveTextContent('Main');
    expect(screen.getByLabelText('Business date')).toHaveValue(workspaceToday(WORKSPACE_ZONE));
  });
});

describe('day-close open bills warning (DEV-623)', () => {
  it('warns about unpaid bills still holding stock, without blocking the close', () => {
    mocks.openBills = { open: 2, held: 1 };
    render(<PharmacyDayCloseConsole />);

    expect(screen.getByRole('alert')).toHaveTextContent(
      '2 open and 1 held bills are still unpaid and holding stock. Resume or void them from Open bills on the counter.'
    );
    expect(screen.getByLabelText('Counted cash for drawer 1 (USD)')).toBeEnabled();
  });

  it('says nothing when no bill is left unpaid', () => {
    mocks.openBills = { open: 0, held: 0 };
    render(<PharmacyDayCloseConsole />);

    expect(screen.queryByText(/still unpaid/)).not.toBeInTheDocument();
  });

  it('words the warning for an earlier day as bills opened later', () => {
    expect(openBillsWarning({ open: 2, held: 1 }, false)).toMatch(
      /^3 bills opened later are still unpaid/
    );
    expect(openBillsWarning({ open: 1, held: 0 }, false)).toMatch(
      /^1 bill opened later is still unpaid/
    );
  });

  it('words a single bill in the singular', () => {
    expect(openBillsWarning({ open: 0, held: 1 })).toBe(
      '1 held bill is still unpaid and holding stock. Resume or void it from Open bills on the counter.'
    );
  });
});

describe('drawer-close handover availability', () => {
  it('offers the note for a closed drawer while the business day remains open', () => {
    mocks.extraDrawers = [
      {
        id: 'closed',
        status: 'CLOSED',
        openedAt: new Date('2026-09-29T01:00:00Z'),
        openedBy: 'Shift operator',
        expectedMinor: 100,
        countedMinor: 100,
      },
    ];
    render(<PharmacyDayCloseConsole />);
    expect(screen.getByLabelText('Handover note')).toHaveValue('Draft shift handover');
    expect(screen.getByLabelText('Closed drawer')).toHaveValue('closed');
    expect(screen.getByRole('button', { name: 'Close and lock day' })).toBeInTheDocument();
  });
  it('does not offer a draft when no drawer is closed', () => {
    render(<PharmacyDayCloseConsole />);
    expect(screen.queryByText('Shift handover')).not.toBeInTheDocument();
  });
});
