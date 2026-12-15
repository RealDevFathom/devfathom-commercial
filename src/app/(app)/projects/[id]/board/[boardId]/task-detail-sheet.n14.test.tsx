import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { TaskDetailSheet } from './task-detail-sheet';

const submissions = vi.hoisted(() => vi.fn<(input: { idempotencyKey: string }) => void>());
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: null }) }));
vi.mock('@/lib/trpc', () => {
  const task = {
    id: 'task',
    title: 'Fixture task',
    column: { name: 'Todo', board: { id: 'board', projectId: 'project' } },
    createdAt: new Date(),
    createdBy: { name: 'Fixture user' },
    priority: 'MEDIUM',
    description: null,
    subtasks: [],
    blockedBy: [],
    blocking: [],
    assignees: [],
    comments: [],
    labels: [],
    attachments: [],
    checklists: [],
  };
  const hooks = { useQuery: () => ({ data: undefined }), useMutation: () => ({}) };
  type Input = { idempotencyKey: string };
  const projects = new Proxy(
    {
      getTaskDetail: { useQuery: () => ({ data: task }) },
      logTime: {
        useMutation: (callbacks: {
          onSuccess: (entry: object, input: Input) => void;
          onError: (e: Error) => void;
        }) => ({
          mutate: (input: Input) => {
            submissions(input);
            if (submissions.mock.calls.length === 1)
              callbacks.onError(new Error('Response interrupted'));
            else callbacks.onSuccess({}, input);
          },
        }),
      },
    },
    { get: (target, key) => Reflect.get(target, key) ?? hooks }
  );
  const invalidate = vi.fn();
  return {
    trpc: {
      projects,
      team: { getRoster: hooks },
      useUtils: () => ({
        projects: {
          listTaskTime: { invalidate },
          getTaskDetail: { invalidate },
          getBoardWithTasks: { invalidate },
        },
      }),
    },
  };
});

afterEach(cleanup);

it('retains the submission UUID after a failed response and renews it after success', () => {
  render(<TaskDetailSheet taskId="task" boardId="board" onClose={() => {}} />);
  const hours = screen.getByPlaceholderText('Hrs');
  const submit = screen.getByTitle('Log time');
  fireEvent.change(hours, { target: { value: '2' } });
  fireEvent.click(submit);
  expect(screen.getByText('Response interrupted')).toBeTruthy();
  fireEvent.click(submit);
  fireEvent.change(hours, { target: { value: '2' } });
  fireEvent.click(submit);
  const keys = submissions.mock.calls.map(([input]) => input.idempotencyKey);
  expect(keys).toHaveLength(3);
  expect(keys[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(keys[1]).toBe(keys[0]);
  expect(keys[2]).not.toBe(keys[0]);
});
