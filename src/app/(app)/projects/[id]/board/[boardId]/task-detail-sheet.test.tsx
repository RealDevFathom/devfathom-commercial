import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { TaskDetailSheet } from './task-detail-sheet';

const { updateTask } = vi.hoisted(() => ({ updateTask: vi.fn() }));

vi.mock('next-auth/react', () => ({ useSession: () => ({}) }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ projects: {} }),
    projects: new Proxy(
      {},
      {
        get: (_target, procedure) => ({
          useQuery: () => ({
            data:
              procedure === 'getTaskDetail'
                ? {
                    title: 'Synthetic task',
                    dueDate: new Date('2027-01-28'),
                    description: null,
                    column: { name: 'To do', board: { projectId: 'project' } },
                    assignees: [{ user: { id: 'assignee', name: 'Casey' } }],
                    labels: [{ label: { id: 'label', name: 'Review', color: '#123A38' } }],
                    checklists: [],
                    comments: [],
                    attachments: [],
                    blockedBy: [],
                    blocking: [],
                    subtasks: [],
                    createdBy: { name: 'Synthetic user' },
                    createdAt: new Date('2026-12-01'),
                  }
                : undefined,
          }),
          useMutation: () => ({ mutate: procedure === 'updateTask' ? updateTask : vi.fn() }),
        }),
      }
    ),
  },
}));

function Board() {
  const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
  return (
    <div className="studio-viewport">
      <button onClick={(event) => setOpener(event.currentTarget)}>Open task</button>
      <button>Account menu</button>
      {opener && (
        <TaskDetailSheet
          taskId="task"
          boardId="board"
          opener={opener}
          onClose={() => setOpener(null)}
        />
      )}
    </div>
  );
}

function openTask() {
  render(<Board />);
  const opener = screen.getByRole('button', { name: 'Open task' });
  opener.focus();
  fireEvent.click(opener);
  return opener;
}

afterEach(() => vi.restoreAllMocks());

it('names task actions and connects each date field to its purpose', () => {
  openTask();

  expect(screen.getByLabelText('Due Date')).toHaveAttribute('type', 'date');
  expect(screen.getByLabelText('Due Date')).toHaveValue('2027-01-28');
  expect(screen.getByLabelText('Time entry date')).toHaveAttribute('type', 'date');
  expect(screen.getByRole('button', { name: 'Remove Review label' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Remove Casey from assignees' })).toBeInTheDocument();
  expect(screen.getByRole('button', { name: 'Add checklist' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Log time' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Post comment' })).toBeDisabled();
});

it('uses the custom label color only for its swatch, keeping the name and action readable', () => {
  openTask();
  const name = screen.getByText('Review');
  expect(name.parentElement).toHaveClass('bg-surface-sunken', 'text-text-strong');
  expect(name.previousElementSibling).toHaveStyle({ backgroundColor: '#123A38' });
  expect(name.style.color).toBe('');
  const remove = screen.getByRole('button', { name: 'Remove Review label' });
  expect(remove.querySelector('svg')?.style.color).toBe('');
});

describe('board task sheet dismissal', () => {
  it('opens a named modal, focuses Close, and returns to the opener on Escape', async () => {
    const opener = openTask();
    const dialog = screen.getByRole('dialog', { name: 'Synthetic task' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    const close = screen.getByRole('button', { name: 'Close task details' });
    await waitFor(() => expect(close).toHaveFocus());
    fireEvent.keyDown(close, { key: 'Escape' });
    await waitFor(() => expect(dialog).not.toBeInTheDocument());
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it('keeps a pending comment when dismissal is canceled and closes only on confirmation', async () => {
    const confirm = vi
      .spyOn(window, 'confirm')
      .mockReturnValueOnce(false)
      .mockReturnValueOnce(true);
    const opener = openTask();
    const composer = screen.getByPlaceholderText('Write a comment...');
    fireEvent.change(composer, { target: { value: 'Unsent synthetic comment' } });
    const close = screen.getByRole('button', { name: 'Close task details' });
    fireEvent.click(close);
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(composer).toHaveValue('Unsent synthetic comment');
    fireEvent.keyDown(composer, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(opener).toHaveFocus());
    expect(composer).not.toBeInTheDocument();
  });

  it('does not turn Escape from a pending title edit into a save or silently discard it', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    openTask();
    fireEvent.click(screen.getByRole('heading', { name: 'Synthetic task' }));
    const title = screen.getByDisplayValue('Synthetic task');
    fireEvent.change(title, { target: { value: 'Pending title' } });
    fireEvent.keyDown(title, { key: 'Escape' });
    expect(confirm).toHaveBeenCalledOnce();
    expect(title).toHaveValue('Pending title');
    expect(updateTask).not.toHaveBeenCalled();
  });
});
