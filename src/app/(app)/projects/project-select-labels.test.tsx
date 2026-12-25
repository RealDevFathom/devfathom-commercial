import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ProjectDetailContent } from './[id]/project-detail-content';
import { ProjectsContent } from './projects-content';

const access = vi.hoisted(() => ({
  enabledModules: ['projects', 'clients', 'notes'],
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
      useUtils: () => ({}),
      projects: {
        create: mutation,
        update: mutation,
        delete: mutation,
        getAll: emptyList,
        memberOptions: emptyList,
        getById: {
          useQuery: () => ({
            data: {
              id: 'example',
              name: 'Example',
              type: 'INTERNAL',
              status: 'ON_HOLD',
              members: [],
              milestones: [],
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
