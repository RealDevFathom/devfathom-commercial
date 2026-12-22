import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  role: 'HR',
  query: vi.fn(),
  refetch: vi.fn(),
}));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'reviewer', role: state.role } } }),
}));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count }: { count: number }) => ({
    getTotalSize: () => count * 73,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({ index, start: index * 73 })),
    measureElement: vi.fn(),
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    team: {
      getRoster: { useQuery: () => ({ data: [{ id: 'reviewer', name: 'Reviewer' }] }) },
      getLeaveBalances: { useQuery: () => ({ isLoading: true }) },
      setLeaveBalance: { useMutation: () => ({}) },
      getHrOverview: { useQuery: () => ({ data: undefined, isLoading: true }) },
      getLeaveRequests: { useQuery: state.query },
      updateLeaveStatus: { useMutation: () => ({}) },
      createLeaveRequest: { useMutation: () => ({}) },
      cancelLeaveRequest: { useMutation: () => ({}) },
    },
  },
}));

import { HRContent } from './hr-content';

const request = {
  id: 'request-1',
  user: { id: 'employee-1', name: 'Synthetic employee', avatar: null },
  type: 'VACATION',
  status: 'PENDING',
  startDate: new Date('2030-04-10T00:00:00.000Z'),
  endDate: new Date('2030-04-11T00:00:00.000Z'),
  reason: 'Synthetic request',
};

function openLeave() {
  render(<HRContent />);
  fireEvent.click(screen.getByRole('tab', { name: 'Leave' }));
}

beforeEach(() => {
  state.role = 'HR';
  state.query.mockReset().mockImplementation((_, options) => ({
    data: options.enabled ? [request] : undefined,
    isLoading: false,
    isError: false,
    refetch: state.refetch,
  }));
  state.refetch.mockReset();
});
afterEach(cleanup);

describe('HR leave listing', () => {
  it('connects the leave type label to its dropdown', () => {
    openLeave();
    fireEvent.click(screen.getByRole('button', { name: 'Request Leave' }));
    const type = screen.getByRole('combobox', { name: 'Type' });
    expect(selectFieldControl(type)).toBe(screen.getByLabelText('Type', { selector: 'select' }));
  });

  it('connects the balance filters to their own visible labels', () => {
    render(<HRContent />);
    fireEvent.click(screen.getByRole('tab', { name: 'Balances' }));
    for (const name of ['Member', 'Year']) {
      const filter = screen.getByRole('combobox', { name });
      expect(selectFieldControl(filter)).toBe(screen.getByLabelText(name, { selector: 'select' }));
    }
  });

  it('loads the queue as HR without adding approval actions', () => {
    openLeave();
    expect(state.query).toHaveBeenCalledWith(undefined, expect.objectContaining({ enabled: true }));
    expect(screen.getByText('1 pending request.')).toBeVisible();
    expect(screen.getByText(/Synthetic request/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Approve' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Reject' })).not.toBeInTheDocument();
  });

  it('keeps the administrator decision controls', () => {
    state.role = 'ADMIN';
    openLeave();
    expect(screen.getByRole('button', { name: 'Approve' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Reject' })).toBeVisible();
  });

  it('does not announce an empty queue before it loads', () => {
    state.query.mockReturnValue({ isLoading: true });
    openLeave();
    expect(screen.getByText('Loading leave requests…')).toBeVisible();
    expect(screen.queryByText(/All requests processed/)).not.toBeInTheDocument();
  });

  it('distinguishes a failed load from empty and offers retry', () => {
    state.query.mockReturnValue({ isError: true, refetch: state.refetch });
    openLeave();
    expect(screen.getByRole('alert')).toHaveTextContent('Could not load leave requests.');
    expect(screen.queryByText('No leave requests')).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
    expect(state.refetch).toHaveBeenCalledOnce();
  });
});
