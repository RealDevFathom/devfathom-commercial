import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RefillProgramConsole } from './refill-program-console';

type Query = {
  data?: unknown;
  error?: unknown;
  isError?: boolean;
  isLoading?: boolean;
  isSuccess?: boolean;
  refetch: () => void;
};
const mocks = vi.hoisted(() => ({
  branches: {} as Record<string, unknown>,
  program: {} as Record<string, unknown>,
  programArgs: vi.fn(),
}));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ isPending: false, mutateAsync: vi.fn() }) };
  return {
    trpc: {
      useUtils: () => ({ pharmacyOrdering: { refillProgram: { invalidate: vi.fn() } } }),
      pharmacyOrdering: {
        branches: { useQuery: () => mocks.branches },
        refillProgram: {
          useQuery: (args: unknown) => {
            mocks.programArgs(args);
            return mocks.program;
          },
        },
        customers: { useQuery: () => ({ data: [] }) },
        subscriptionCatalog: { useQuery: () => ({ data: [] }) },
        createSubscription: mutation,
        setSubscriptionStatus: mutation,
        openSubscriptionCycle: mutation,
        openDueSubscriptionCycles: mutation,
        releaseSubscriptionCycle: mutation,
        startSubscriptionCycleCheckout: mutation,
      },
    },
  };
});

const refetch = vi.fn();
const query = (over: Partial<Query>): Query => ({ refetch, ...over });
beforeEach(() => {
  vi.clearAllMocks();
  mocks.branches = query({
    isSuccess: true,
    data: { branches: [{ id: 'branch-b', name: 'Second branch' }] },
  });
  mocks.program = query({ data: [] });
});
afterEach(cleanup);

describe('refill program branches', () => {
  it('opens on the first branch the server offered', () => {
    render(<RefillProgramConsole />);
    expect(mocks.programArgs).toHaveBeenCalledWith({ branchId: 'branch-b' });
  });
  it('keeps the branch picker visible when the program refuses the branch', () => {
    mocks.program = query({ error: { data: { code: 'FORBIDDEN' } } });
    render(<RefillProgramConsole />);
    expect(
      screen.getByLabelText('Branch', {
        selector: ':not([data-select-field-native][aria-hidden="true"])',
      })
    ).toBeVisible();
    expect(screen.getByText(/You are not assigned to this branch/)).toBeVisible();
    expect(screen.queryByText('New refill subscription')).toBeNull();
  });
  it('says the branch list could not be loaded instead of "No refill subscriptions"', () => {
    mocks.branches = query({ isError: true, error: { message: 'boom' } });
    render(<RefillProgramConsole />);
    expect(screen.getByText(/could not be loaded. Nothing was changed/)).toBeVisible();
    expect(screen.queryByText(/No refill subscriptions/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
  it('offers Try again when the subscriptions fail to load', () => {
    mocks.program = query({ error: { data: { code: 'INTERNAL_SERVER_ERROR' } } });
    render(<RefillProgramConsole />);
    expect(screen.getByText(/could not be loaded. Nothing was changed/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(refetch).toHaveBeenCalled();
  });
  it('uses full-size row action buttons', () => {
    mocks.program = query({
      data: [
        {
          id: 's1',
          status: 'ACTIVE',
          customer: { displayName: 'Ali' },
          item: { prescriptionOnly: false },
          cycles: [],
        },
      ],
    });
    render(<RefillProgramConsole />);
    for (const name of ['Open next cycle', 'Pause', 'Cancel'])
      expect(screen.getByRole('button', { name }).className).toContain('h-11');
  });
});
