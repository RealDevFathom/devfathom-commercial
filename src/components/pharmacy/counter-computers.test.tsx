import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  counters: vi.fn(),
  gaps: vi.fn(),
  branches: vi.fn(),
}));

vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyOffline: { counters: { invalidate: vi.fn() } } }),
    pharmacySales: { counterBranches: { useQuery: mocks.branches } },
    pharmacyOffline: {
      counters: { useQuery: mocks.counters },
      receiptNumberGaps: { useQuery: mocks.gaps },
      offlineCashSelling: { useQuery: () => ({ data: { enabled: false } }) },
      rotate: { useMutation: () => ({ isPending: false, reset: vi.fn() }) },
      revoke: { useMutation: () => ({ isPending: false }) },
      enroll: { useMutation: () => ({ isPending: false, reset: vi.fn() }) },
      preparationPlan: { useQuery: () => ({ isLoading: false, isError: false, data: undefined }) },
    },
  },
}));
vi.mock('./counter/use-counter-offline', () => ({
  browserCounterOfflineDeps: {},
  useCounterEnrolment: () => null,
}));

import { PharmacyCounterComputersConsole } from './counter-computers';

afterEach(cleanup);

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
    expect(screen.queryByText(/add or activate a branch/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/ask the owner to assign you/i)).not.toBeInTheDocument();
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
