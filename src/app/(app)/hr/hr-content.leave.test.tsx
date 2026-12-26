import { selectFieldControl } from '@/lib/testing/select-field';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  role: 'HR',
  query: vi.fn(),
  refetch: vi.fn(),
  calendar: vi.fn(),
  create: vi.fn(),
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
    resignations: {
      listAll: {
        useQuery: () => ({
          data: [
            {
              id: 'resignation',
              user: request.user,
              reason: 'Synthetic reason',
              proposedLastDay: new Date('2030-03-15T00:00:00.000Z'),
              createdAt: new Date(),
            },
          ],
        }),
      },
      review: { useMutation: () => ({}) },
    },
    team: {
      getTeamLeaveCalendar: { useQuery: state.calendar },
      getRoster: { useQuery: () => ({ data: [{ id: 'reviewer', name: 'Reviewer' }] }) },
      getLeaveBalances: { useQuery: () => ({ isLoading: true }) },
      setLeaveBalance: { useMutation: () => ({}) },
      getHrOverview: { useQuery: () => ({ data: undefined, isLoading: true }) },
      getLeaveRequests: { useQuery: state.query },
      updateLeaveStatus: { useMutation: () => ({}) },
      createLeaveRequest: { useMutation: () => ({ mutateAsync: state.create }) },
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
  state.create.mockReset();
  state.calendar.mockReset();
});
afterEach(cleanup);

describe('HR leave listing', () => {
  it('connects the leave type label to its dropdown', () => {
    openLeave();
    fireEvent.click(screen.getByRole('button', { name: 'Request leave' }));
    const type = screen.getByRole('combobox', { name: 'Leave type' });
    expect(selectFieldControl(type)).toBe(
      screen.getByLabelText('Leave type', { selector: 'select' })
    );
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

  it('does not allow an administrator to approve their own request', () => {
    state.role = 'ADMIN';
    state.query.mockReturnValue({
      data: [{ ...request, user: { ...request.user, id: 'reviewer' } }],
    });
    openLeave();
    expect(screen.queryByRole('button', { name: 'Approve' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Reject' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Withdraw' })).toBeVisible();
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

describe('HR calendar dates and validation', () => {
  it('agrees with the date-only values entered by the requester', () => {
    openLeave();
    expect(screen.getByText(/Apr 10 – Apr 11, 2030/)).toBeVisible();
  });

  it('counts both endpoints on the calendar and sends UTC month boundaries', () => {
    const now = new Date();
    const month = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    state.calendar.mockReturnValue({
      data: [{ ...request, startDate: new Date(month), endDate: new Date(month + 2 * 86_400_000) }],
    });
    render(<HRContent />);
    fireEvent.click(screen.getByRole('tab', { name: 'Calendar' }));
    expect(state.calendar).toHaveBeenCalledWith({
      includePending: false,
      startDate: new Date(month),
      endDate: new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1),
    });
    const days = screen.getAllByRole('link', { name: 'Synthetic' });
    expect(days).toHaveLength(3);
    for (const [i, day] of days.entries()) {
      expect(day.parentElement?.previousElementSibling).toHaveTextContent(String(i + 1));
    }
  });

  it('shows the same last day in the resignation row and approval dialog', () => {
    render(<HRContent />);
    fireEvent.click(screen.getByRole('tab', { name: 'Resignations' }));
    expect(screen.getByText(/Proposed last day Mar 15, 2030/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Approve' }));
    expect(screen.getByLabelText(/Last working day/)).toHaveValue('2030-03-15');
  });

  it('focuses both validation failures and preserves the editable draft', async () => {
    openLeave();
    fireEvent.click(screen.getByRole('button', { name: 'Request leave' }));
    const start = screen.getByLabelText('Start date');
    const end = screen.getByLabelText('End date');
    const reason = screen.getByLabelText('Reason (optional)');
    const submit = screen.getByRole('button', { name: 'Submit request' });
    fireEvent.change(start, { target: { value: '2030-04-10' } });
    fireEvent.change(end, { target: { value: '2030-04-09' } });
    fireEvent.change(reason, { target: { value: 'Synthetic request' } });
    fireEvent.click(submit);
    expect(screen.getByRole('alert')).toHaveTextContent(
      'End date must be on or after the start date.'
    );
    expect(screen.getByRole('alert')).toHaveFocus();
    expect(state.create).not.toHaveBeenCalled();
    fireEvent.change(end, { target: { value: '2030-04-11' } });
    expect(screen.queryByRole('alert')).toBeNull();
    state.create.mockRejectedValueOnce(
      new Error('You already have a leave request overlapping these dates.')
    );
    fireEvent.click(submit);
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('overlapping these dates');
    expect(alert).toHaveFocus();
    expect(start).toHaveValue('2030-04-10');
    expect(end).toHaveValue('2030-04-11');
    expect(reason).toHaveValue('Synthetic request');
    expect(submit).toBeEnabled();
  });
});
