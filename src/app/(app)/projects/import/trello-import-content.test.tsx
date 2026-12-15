import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { selectFieldControl } from '@/lib/testing/select-field';
import { TrelloImportContent } from './trello-import-content';

const mutate = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    projects: {
      getAll: { useQuery: () => ({ data: [{ id: 'project-2', name: 'Second project' }] }) },
    },
    team: {
      getAll: {
        useQuery: () => ({
          data: [
            { id: 'user-1', name: 'Kai Rose' },
            { id: 'user-2', name: 'Ira North' },
          ],
        }),
      },
    },
    trelloImport: { importBoard: { useMutation: () => ({ mutate }) } },
  },
}));

const board = {
  name: 'Sample board',
  lists: [],
  cards: [],
  members: [
    { id: 'source-a', fullName: 'Alex Hart', username: 'alex.a' },
    { id: 'source-b', fullName: 'Alex Hart', username: 'alex.b' },
  ],
};

afterEach(() => {
  cleanup();
  mutate.mockClear();
});

async function preview() {
  const { container } = render(<TrelloImportContent />);
  const file = new File([JSON.stringify(board)], 'board.json', { type: 'application/json' });
  fireEvent.change(container.querySelector('input[type="file"]')!, { target: { files: [file] } });
  return screen.findByRole('button', { name: 'Import Board' });
}

async function choose(name: string, label: string) {
  const trigger = screen.getByRole('combobox', { name });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: 'ArrowDown' });
  const option = await screen.findByRole('option', { name: label });
  option.focus();
  fireEvent.keyDown(option, { key: 'Enter' });
  // jsdom needs the click normally dispatched by Enter.
  fireEvent.click(option, { detail: 0 });
  await waitFor(() => expect(trigger).toHaveAttribute('aria-expanded', 'false'));
  expect(trigger).toHaveAccessibleName(name);
  expect(trigger).toHaveTextContent(label);
  return selectFieldControl(trigger);
}

it('labels the existing project and keeps its selection across target changes', async () => {
  const submit = await preview();
  expect(submit).toBeDisabled();
  await choose('Import to Project', 'Second project');
  fireEvent.click(screen.getByRole('button', { name: 'New project' }));
  fireEvent.click(screen.getByRole('button', { name: 'Existing project' }));
  expect(screen.getByRole('combobox', { name: 'Import to Project' })).toHaveTextContent(
    'Second project'
  );
  expect(
    selectFieldControl(screen.getByRole('combobox', { name: 'Import to Project' }))
  ).toHaveValue('project-2');
  expect(submit).toBeEnabled();
  expect(mutate).not.toHaveBeenCalled();
});

it('distinguishes Trello members with the same name and keeps their assignments separate', async () => {
  await preview();
  const first = await choose(
    'Workspace user for Trello member 1, Alex Hart (@alex.a)',
    'Ira North'
  );
  const second = await choose(
    'Workspace user for Trello member 2, Alex Hart (@alex.b)',
    'Kai Rose'
  );
  expect(first).toHaveValue('user-2');
  expect(second).toHaveValue('user-1');
  expect(mutate).not.toHaveBeenCalled();
});
