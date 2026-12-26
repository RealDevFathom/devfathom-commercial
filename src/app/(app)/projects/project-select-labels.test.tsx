import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectDetailContent } from './[id]/project-detail-content';
import { ProjectsContent } from './projects-content';

const access = vi.hoisted(() => ({
  enabledModules: ['projects', 'clients', 'notes'],
  projectUpdate: vi.fn(),
  invalidateList: vi.fn(),
  invalidateBoard: vi.fn(),
  invalidateDeadlines: vi.fn(),
  addMember: vi.fn<(options: { onSettled: () => void }) => object>(() => ({})),
  removeMember: vi.fn<(options: { onSuccess: () => void }) => object>(() => ({})),
  setRole: vi.fn<(options: { onSuccess: () => void }) => object>(() => ({})),
  projectsQuery: vi.fn().mockReturnValue({ data: [] }),
  clientsQuery: vi.fn(() => ({ data: [] })),
}));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => access,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'example', role: 'ADMIN' } } }),
}));
vi.mock('@/lib/breadcrumb-store', () => ({ useBreadcrumbLabel: vi.fn() }));
vi.mock('@/lib/chat/upload-client', () => ({ uploadAttachment: vi.fn() }));
vi.mock('@/app/(app)/notes/notes-content', () => ({ NotesContent: () => null }));
vi.mock('@/lib/trpc', () => {
  const mutation = { useMutation: () => ({ isPending: false }) };
  const emptyList = { useQuery: () => ({ data: [] }) };
  return {
    trpc: {
      useUtils: () => ({
        projects: {
          getById: { invalidate: vi.fn() },
          getAll: { invalidate: access.invalidateList },
          getBoardWithTasks: { invalidate: access.invalidateBoard },
        },
        dashboard: {
          getStats: { invalidate: vi.fn() },
          getProjectCards: { invalidate: vi.fn() },
          getMyTasks: { invalidate: vi.fn() },
          getUpcomingDeadlines: { invalidate: access.invalidateDeadlines },
        },
      }),
      projects: {
        create: mutation,
        update: {
          useMutation: ({ onSuccess }: { onSuccess: () => void }) => ({
            mutate(input: unknown) {
              access.projectUpdate(input);
              onSuccess();
            },
          }),
        },
        addMember: { useMutation: access.addMember },
        removeMember: { useMutation: access.removeMember },
        setMemberRole: { useMutation: access.setRole },
        createMilestone: mutation,
        updateMilestone: mutation,
        deleteMilestone: mutation,
        delete: mutation,
        getAll: { useQuery: access.projectsQuery },
        memberOptions: emptyList,
        getById: {
          useQuery: () => ({
            data: {
              id: 'example',
              name: 'Example',
              type: 'INTERNAL',
              status: 'ON_HOLD',
              members: [],
              startDate: new Date('2027-01-25'),
              endDate: new Date('2027-01-30'),
              milestones: [
                {
                  id: 'milestone',
                  name: 'Draft delivery',
                  dueDate: new Date('2027-01-28'),
                  completedAt: null,
                },
              ],
              boards: [],
              files: [],
              techStack: [],
            },
          }),
        },
      },
      clients: { getAll: { useQuery: access.clientsQuery } },
    },
  };
});

afterEach(() => {
  cleanup();
  access.enabledModules = ['projects', 'clients', 'notes'];
  vi.clearAllMocks();
});

it('keeps project creation and detail standalone without Clients or Notes requests', () => {
  access.enabledModules = ['projects'];
  const list = render(<ProjectsContent />);
  fireEvent.click(screen.getByRole('button', { name: 'New Project' }));
  expect(screen.queryByRole('combobox', { name: 'Client' })).toBeNull();
  expect(access.clientsQuery).toHaveBeenCalledWith(undefined, { enabled: false });
  list.unmount();
  render(<ProjectDetailContent projectId="example" />);
  expect(screen.queryByRole('tab', { name: /Notes/ })).toBeNull();
});

function expectProjectField(name: string, selection: string) {
  const trigger = screen.getByRole('combobox', { name });
  const native = screen.getByLabelText(name, { selector: 'select' });
  expect(trigger).toHaveAttribute('data-native-control', native.id);
  expect(trigger).toHaveTextContent(selection);
  expect(native).toHaveDisplayValue(selection);
}

it('labels the status of the project being edited', () => {
  render(<ProjectDetailContent projectId="example" />);
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expectProjectField('Status', 'On Hold');
});

it('labels the initial status of a new project', () => {
  render(<ProjectsContent />);
  fireEvent.click(screen.getByRole('button', { name: 'New Project' }));
  expectProjectField('Status', 'Active');
});

it('keeps the new project client selector labelled when switching project types', () => {
  render(<ProjectsContent />);
  fireEvent.click(screen.getByRole('button', { name: 'New Project' }));
  expectProjectField('Client', 'Select client...');
  const projectType = within(screen.getByText('Type').parentElement!);
  fireEvent.click(projectType.getByRole('button', { name: 'Internal' }));
  expect(screen.queryByRole('combobox', { name: 'Client' })).toBeNull();
  fireEvent.click(projectType.getByRole('button', { name: 'Client' }));
  expectProjectField('Client', 'Select client...');
});

it('shows and resubmits calendar days without converting midnight UTC to the previous day', () => {
  render(<ProjectDetailContent projectId="example" />);
  expect(screen.getByText('Jan 25, 2027')).toBeVisible();
  expect(screen.getByText('Jan 30, 2027')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
  expect(screen.getByLabelText('Start Date')).toHaveValue('2027-01-25');
  expect(screen.getByLabelText('End Date')).toHaveValue('2027-01-30');
  fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
  expect(access.projectUpdate).toHaveBeenCalledWith(
    expect.objectContaining({
      startDate: new Date('2027-01-25'),
      endDate: new Date('2027-01-30'),
    })
  );
  expect(access.invalidateList).toHaveBeenCalledOnce();
  expect(access.invalidateDeadlines).toHaveBeenCalledOnce();
  fireEvent.click(screen.getByRole('tab', { name: /Milestones/ }));
  expect(screen.getByText('Jan 28, 2027')).toBeVisible();
  fireEvent.click(screen.getByRole('button', { name: 'Edit milestone' }));
  expect(screen.getByLabelText('Due Date')).toHaveValue('2027-01-28');
});

it('focuses the project dialog and restores focus on Escape', async () => {
  render(<ProjectsContent />);
  expect(screen.getByRole('button', { name: 'Group by status' })).toBeInTheDocument();
  const trigger = screen.getByRole('button', { name: 'New Project' });
  trigger.focus();
  fireEvent.click(trigger);
  const dialog = screen.getByRole('dialog', { name: 'New Project' });
  expect(within(dialog).getByRole('button', { name: 'Close new project' })).toBeVisible();
  await waitFor(() => expect(within(dialog).getByLabelText('Project Name *')).toHaveFocus());
  fireEvent.keyDown(dialog, { key: 'Escape' });
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  await waitFor(() => expect(trigger).toHaveFocus());
});

it('allows retry without fabricating zero counts or a first project prompt', () => {
  const refetch = vi.fn();
  access.projectsQuery.mockReturnValueOnce({ isError: true, refetch });
  render(<ProjectsContent />);
  expect(screen.getByRole('alert')).toHaveTextContent('projects');
  expect(screen.queryByText('No projects yet')).toBeNull();
  expect(screen.queryByText('Total')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(refetch).toHaveBeenCalledOnce();
});

it('refreshes cached board assignees and project lists for each membership change', () => {
  render(<ProjectDetailContent projectId="example" />);
  fireEvent.click(screen.getByRole('tab', { name: 'Team' }));
  access.addMember.mock.calls[0][0].onSettled();
  access.removeMember.mock.calls[0][0].onSuccess();
  access.setRole.mock.calls[0][0].onSuccess();
  expect(access.invalidateBoard).toHaveBeenCalledTimes(3);
  expect(access.invalidateList).toHaveBeenCalledTimes(3);
});
