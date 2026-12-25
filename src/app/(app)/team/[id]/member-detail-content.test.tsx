import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * `team.getById` gives a viewer a colleague's projects and tasks only as far as
 * the viewer could see them anyway, and says which (`workScope`). The page keeps
 * working with the reduced lists and never words a filtered list as the whole:
 * "No projects assigned" would tell a member their colleague is idle.
 */
const state = vi.hoisted(() => ({
  member: null as unknown,
  departments: [] as Array<{ key: string; name: string; active: boolean }>,
  vertical: 'AGENCY' as string,
  enabledModules: ['hr', 'projects'],
  role: 'EMPLOYEE',
  createLeave: vi.fn(),
  cancelLeave: vi.fn(),
  invalidateMember: vi.fn(),
}));
const idle = { data: undefined, isLoading: false, isError: false };
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'viewer', role: state.role } } }),
}));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({
    vertical: state.vertical,
    enabledModules: state.enabledModules,
  }),
}));
vi.mock('@/lib/breadcrumb-store', () => ({ useBreadcrumbLabel: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      team: {
        getById: { invalidate: state.invalidateMember },
        getLeaveRequests: { invalidate: vi.fn() },
        getHrOverview: { invalidate: vi.fn() },
      },
    }),
    organizationAdmin: {
      departments: {
        useQuery: () => ({ data: state.departments }),
      },
    },
    team: {
      adminUpdateMember: { useMutation: () => ({}) },
      getById: { useQuery: () => ({ data: state.member, isLoading: false }) },
      listPerformanceNotes: { useQuery: () => idle },
      addPerformanceNote: { useMutation: () => ({}) },
      deletePerformanceNote: { useMutation: () => ({}) },
      layOffMember: { useMutation: () => ({}) },
      getLeaveBalances: { useQuery: () => idle },
      createLeaveRequest: {
        useMutation: () => ({ mutateAsync: state.createLeave, isPending: false }),
      },
      cancelLeaveRequest: {
        useMutation: () => ({ mutateAsync: state.cancelLeave, isPending: false }),
      },
    },
    teamStats: { getForUser: { useQuery: () => idle } },
  },
}));
import { MemberDetailContent } from './member-detail-content';

function colleague(overrides: Record<string, unknown>) {
  return {
    id: 'colleague',
    name: 'Front Desk',
    email: '',
    phone: null,
    role: 'EMPLOYEE',
    department: 'OPS',
    title: 'Receptionist',
    avatar: null,
    bio: null,
    skills: [],
    startDate: new Date('2026-01-05T00:00:00.000Z'),
    status: 'ACTIVE',
    lastActiveAt: null,
    projectMembers: [],
    assignedTasks: [],
    leaveRequests: false,
    workScope: { projects: 'SHARED', tasks: 'VISIBLE' },
    ...overrides,
  };
}
const sharedProject = {
  role: 'MEMBER',
  project: { id: 'project-shared', name: 'Lobby refit', status: 'ACTIVE', type: 'INTERNAL' },
};
const visibleTask = {
  task: {
    id: 'task-visible',
    title: 'Order signage',
    priority: 'HIGH',
    dueDate: null,
    column: { name: 'To do' },
  },
};

beforeEach(() => {
  state.vertical = 'AGENCY';
  state.enabledModules = ['hr', 'projects'];
  state.role = 'EMPLOYEE';
  vi.clearAllMocks();
  state.member = colleague({});
  state.departments = [{ key: 'OPS', name: 'Operations', active: true }];
});
afterEach(cleanup);

describe('member edit dropdowns', () => {
  it.each([
    { catalog: [], label: 'Front of house' },
    {
      catalog: [{ key: 'FRONT_OF_HOUSE', name: 'Lobby & VIP', active: false }],
      label: 'Lobby & VIP',
    },
  ])('keeps the current department key when showing "$label"', ({ catalog, label }) => {
    state.role = 'ADMIN';
    state.member = colleague({ department: 'FRONT_OF_HOUSE' });
    state.departments = catalog;
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText('Front of house')).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByRole('combobox', { name: 'Department' })).toHaveTextContent(label);
    expect(screen.getByLabelText('Department', { selector: 'select' })).toHaveValue(
      'FRONT_OF_HOUSE'
    );
  });

  it.each([
    ['Department', 'Operations'],
    ['Status', 'Active'],
  ])('associates the visible %s label with its native field and trigger', (label, selected) => {
    state.role = 'ADMIN';
    render(<MemberDetailContent memberId="colleague" />);
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    const trigger = screen.getByRole('combobox', { name: label });
    const native = screen.getByLabelText(label, { selector: 'select' });
    expect(trigger).toHaveAttribute('data-native-control', native.id);
    expect(trigger).toHaveTextContent(selected);
  });
});

describe('member page with a colleague’s reduced work lists', () => {
  it('heads the lists as the viewer’s share, linking only the projects returned', () => {
    state.member = colleague({ projectMembers: [sharedProject], assignedTasks: [visibleTask] });
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText(/Shared projects \(\s*1\s*\)/)).toBeInTheDocument();
    const project = screen.getByRole('link', { name: /Lobby refit/ });
    expect(project).toHaveAttribute('href', '/projects/project-shared');
    expect(screen.getByText('Tasks you can see')).toBeInTheDocument();
    expect(screen.getByText('Order signage')).toBeInTheDocument();
  });

  it('says the viewer shares no projects and sees no tasks, not that none are assigned', () => {
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText('No projects you share')).toBeInTheDocument();
    expect(screen.getByText('No tasks you can see')).toBeInTheDocument();
    expect(screen.queryByText(/No (projects|tasks) assigned/)).not.toBeInTheDocument();
  });

  it('keeps the whole-list wording when the lists are whole', () => {
    state.member = colleague({
      email: 'front.desk@example.test',
      projectMembers: [sharedProject],
      workScope: { projects: 'ALL', tasks: 'ALL' },
    });
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText(/Projects \(\s*1\s*\)/)).not.toHaveTextContent('Shared');
    expect(screen.getByText('No tasks assigned')).toBeInTheDocument();
    expect(screen.queryByText('Tasks you can see')).not.toBeInTheDocument();
  });
});

describe('member page in a pharmacy workspace (QA pack 12)', () => {
  it('shows project and task links on pharmacy accounts when Projects is granted', () => {
    state.vertical = 'PHARMACY';
    state.member = colleague({ projectMembers: [sharedProject], assignedTasks: [visibleTask] });
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText('Pharmacy')).toBeInTheDocument();
    expect(screen.getByText(/Shared projects/)).toBeInTheDocument();
    expect(screen.getByText('Tasks you can see')).toBeInTheDocument();
  });

  it('uses pharmacy words and leaves out disabled project work', () => {
    state.vertical = 'PHARMACY';
    state.enabledModules = ['hr'];
    state.member = colleague({ projectMembers: [sharedProject], assignedTasks: [visibleTask] });
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText('Pharmacy')).toBeInTheDocument();
    expect(screen.queryByText('FIRM')).not.toBeInTheDocument();
    expect(screen.queryByText(/Shared projects/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Projects \(/)).not.toBeInTheDocument();
    expect(screen.queryByText('Performance Notes')).not.toBeInTheDocument();
    expect(screen.queryByText('Tasks you can see')).not.toBeInTheDocument();
  });

  it('keeps the firm wording and the project block for every other workspace', () => {
    state.member = colleague({ projectMembers: [sharedProject] });
    render(<MemberDetailContent memberId="colleague" />);
    expect(screen.getByText('FIRM')).toBeInTheDocument();
    expect(screen.getByText(/Shared projects/)).toBeInTheDocument();
  });
});

const pendingLeave = {
  id: 'pending-leave',
  type: 'VACATION',
  startDate: new Date('2030-04-10T00:00:00.000Z'),
  endDate: new Date('2030-04-11T00:00:00.000Z'),
  reason: 'Synthetic pending leave',
  status: 'PENDING',
};
const approvedLeave = {
  ...pendingLeave,
  id: 'approved-leave',
  reason: 'Synthetic approved leave',
  status: 'APPROVED',
};

describe('leave self-service on a member profile', () => {
  it('lets an employee create their own request from an empty history', async () => {
    state.member = colleague({ id: 'viewer', leaveRequests: [] });
    render(<MemberDetailContent memberId="viewer" />);

    fireEvent.click(screen.getByRole('button', { name: 'Request leave' }));
    const dialog = screen.getByRole('dialog', { name: 'Request leave' });
    fireEvent.change(within(dialog).getByLabelText('Start date'), {
      target: { value: '2030-04-10' },
    });
    fireEvent.change(within(dialog).getByLabelText('End date'), {
      target: { value: '2030-04-11' },
    });
    fireEvent.change(within(dialog).getByLabelText('Reason (optional)'), {
      target: { value: 'Synthetic request' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    await waitFor(() => {
      expect(state.createLeave).toHaveBeenCalledWith({
        type: 'VACATION',
        startDate: pendingLeave.startDate,
        endDate: pendingLeave.endDate,
        reason: 'Synthetic request',
      });
      expect(state.invalidateMember).toHaveBeenCalledWith({ id: 'viewer' });
      expect(screen.getByText('Leave request submitted.')).toBeVisible();
    });
  });

  it('keeps a refused draft and shows the API error', async () => {
    state.member = colleague({ id: 'viewer', leaveRequests: [] });
    state.createLeave.mockRejectedValueOnce(new Error('You already have an overlapping request.'));
    render(<MemberDetailContent memberId="viewer" />);

    fireEvent.click(screen.getByRole('button', { name: 'Request leave' }));
    const dialog = screen.getByRole('dialog', { name: 'Request leave' });
    fireEvent.change(within(dialog).getByLabelText('Start date'), {
      target: { value: '2030-04-10' },
    });
    fireEvent.change(within(dialog).getByLabelText('End date'), {
      target: { value: '2030-04-11' },
    });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Submit request' }));

    expect(await within(dialog).findByRole('alert')).toHaveTextContent('overlapping request');
    expect(within(dialog).getByLabelText('Start date')).toHaveValue('2030-04-10');
    expect(within(dialog).getByLabelText('End date')).toHaveValue('2030-04-11');
    expect(state.invalidateMember).not.toHaveBeenCalled();
  });

  it('only offers withdrawal on a pending request and requires confirmation', async () => {
    state.member = colleague({ id: 'viewer', leaveRequests: [pendingLeave, approvedLeave] });
    render(<MemberDetailContent memberId="viewer" />);

    const buttons = screen.getAllByRole('button', { name: 'Withdraw' });
    expect(buttons).toHaveLength(1);
    fireEvent.click(buttons[0]!);
    expect(state.cancelLeave).not.toHaveBeenCalled();
    fireEvent.click(
      within(screen.getByRole('dialog', { name: 'Withdraw leave request?' })).getByRole('button', {
        name: 'Withdraw request',
      })
    );

    await waitFor(() => {
      expect(state.cancelLeave).toHaveBeenCalledWith({ id: pendingLeave.id });
      expect(state.invalidateMember).toHaveBeenCalledWith({ id: 'viewer' });
      expect(screen.getByText('Leave request withdrawn.')).toBeVisible();
    });
  });

  it("keeps an administrator's view of another member's leave read-only", () => {
    state.role = 'ADMIN';
    state.member = colleague({ leaveRequests: [pendingLeave] });
    render(<MemberDetailContent memberId="colleague" />);

    expect(screen.getByText(/Synthetic pending leave/)).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Request leave' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Withdraw' })).not.toBeInTheDocument();
  });
});
