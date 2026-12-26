import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { KanbanBoardContent } from './kanban-board';

const createTask = vi.hoisted(() => vi.fn());
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { id: 'member', role: 'ADMIN' } } }),
}));
vi.mock('@/lib/breadcrumb-store', () => ({ useBreadcrumbLabel: vi.fn() }));
vi.mock('@/lib/trpc', async () => {
  const { useState } = await import('react');
  const member = { id: 'member', name: 'Alex Member' };
  const directory = [member, { id: 'nonmember', name: 'Morgan Visitor' }];
  const board = {
    project: { name: 'Project', members: [{ userId: member.id, user: member }] },
    name: 'Board',
    columns: [{ id: 'todo', name: 'Backlog', tasks: [], defaultAssignees: [] }],
  };
  const hooks = { useMutation: () => ({}) };
  const projects = new Proxy(
    {
      getBoardWithTasks: { useQuery: () => ({ data: board }) },
      memberOptions: { useQuery: () => ({ data: directory }) },
      createTask: {
        useMutation() {
          const [error, setError] = useState<Error | null>(null);
          return {
            error,
            reset: () => setError(null),
            mutate: (input: unknown, options: { onSuccess: () => void }) => {
              createTask(input);
              if (createTask.mock.calls.length === 1)
                setError(new Error('Task could not be saved'));
              else options.onSuccess();
            },
          };
        },
      },
    },
    { get: (target, key) => Reflect.get(target, key) ?? hooks }
  );
  return {
    trpc: {
      projects,
      useUtils: () => ({ projects: { getBoardWithTasks: { invalidate: vi.fn() } } }),
    },
  };
});

it('limits assignees to project members and keeps the draft through a rejected create', () => {
  render(<KanbanBoardContent projectId="project" boardId="board" />);
  fireEvent.click(screen.getByRole('button', { name: 'Add task to Backlog' }));
  const title = screen.getByLabelText('Task title');
  fireEvent.change(title, { target: { value: 'Review copy' } });
  expect(screen.queryByRole('button', { name: 'Assign Morgan Visitor' })).toBeNull();
  const member = screen.getByRole('button', { name: 'Assign Alex Member' });
  fireEvent.click(member);
  const submit = screen.getByRole('button', { name: 'Add' });
  fireEvent.click(submit);
  expect(screen.getByRole('alert')).toHaveTextContent('Task could not be saved');
  expect(title).toHaveValue('Review copy');
  expect(member).toHaveAttribute('aria-pressed', 'true');
  fireEvent.click(submit);
  expect(createTask).toHaveBeenLastCalledWith({
    title: 'Review copy',
    columnId: 'todo',
    assigneeIds: ['member'],
  });
  expect(screen.queryByLabelText('Task title')).toBeNull();
});
