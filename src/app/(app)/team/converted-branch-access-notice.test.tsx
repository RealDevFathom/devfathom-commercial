import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ query: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: { organizationAdmin: { convertedBranchAccess: { useQuery: state.query } } },
}));
vi.mock('./member-access-panel', () => ({
  MemberAccessButton: ({ userId, name }: { userId: string; name: string }) => (
    <button type="button" data-user={userId}>
      Review {name}
    </button>
  ),
}));
import {
  ConvertedBranchAccessNotice,
  CONVERTED_BRANCH_ACCESS_COPY,
} from './converted-branch-access-notice';

afterEach(() => {
  cleanup();
  state.query.mockReset();
});

describe('OW2: converted all-branches access notice', () => {
  it('lists each converted member with the existing access control', () => {
    state.query.mockReturnValue({
      data: [
        { userId: 'u1', name: 'Ayesha Khan' },
        { userId: 'u2', name: 'Bilal Raza' },
      ],
    });
    render(<ConvertedBranchAccessNotice />);
    expect(screen.getByRole('heading', { name: CONVERTED_BRANCH_ACCESS_COPY.title })).toBeTruthy();
    const list = screen.getByRole('list', { name: /converted all-branches access/i });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(within(list).getByText('Ayesha Khan')).toBeTruthy();
    expect(
      screen.getByRole('button', { name: 'Review Bilal Raza' }).getAttribute('data-user')
    ).toBe('u2');
  });
  it.each([
    ['nobody was converted', { data: [] }],
    ['the viewer is not the owner (server returns nothing)', { data: [] }],
    ['it is loading', { data: undefined }],
    ['it failed', { data: undefined, error: new Error('x') }],
  ])('renders nothing when %s', (_name, result) => {
    state.query.mockReturnValue(result);
    const { container } = render(<ConvertedBranchAccessNotice />);
    expect(container.innerHTML).toBe('');
  });
});
