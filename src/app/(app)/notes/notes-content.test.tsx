import { fireEvent, render, screen } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { NotesContent } from './notes-content';

const { setShares, updatedAt } = vi.hoisted(() => ({ setShares: vi.fn(), updatedAt: new Date() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({}) }));
vi.mock('next/dynamic', () => ({ default: () => () => null }));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: { user: { id: 'author' } } }) }));
vi.mock('@/lib/breadcrumb-store', () => ({ useBreadcrumbLabel: vi.fn() }));
vi.mock('@/lib/trpc', () => {
  const author = { id: 'author', name: 'Author', avatar: null };
  const member = { id: 'branch', name: 'Branch staff', avatar: null };
  const note = {
    id: 'note',
    authorId: author.id,
    author,
    title: 'Handover',
    visibility: 'TEAM',
    updatedAt,
    shares: [],
    mentions: [],
    linksTo: [],
    editable: true,
  };
  const list = { useQuery: () => ({ data: [] }) };
  const action = { useMutation: () => ({}) };
  return {
    trpc: {
      useUtils: () => ({}),
      team: { getAll: { useQuery: () => ({ data: [author, member] }) } },
      notes: {
        list,
        notesMentioningMe: list,
        create: action,
        update: action,
        delete: action,
        getById: { useQuery: () => ({ data: note }) },
        setShares: { useMutation: () => ({ mutate: setShares }) },
      },
    },
  };
});

it('lets the author explicitly share a Team note with a branch member without changing visibility', () => {
  render(<NotesContent selectedId="note" />);
  fireEvent.click(screen.getByRole('button', { name: 'Share' }));
  expect(screen.getByText(/branch restrictions need an individual share/i)).toBeVisible();
  fireEvent.change(screen.getByRole('textbox', { name: 'Search team members' }), {
    target: { value: 'Branch' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Branch staff' }));
  expect(setShares).toHaveBeenCalledWith({
    id: 'note',
    expectedUpdatedAt: updatedAt,
    publishPrivate: false,
    shares: [{ userId: 'branch', permission: 'VIEW' }],
  });
});
