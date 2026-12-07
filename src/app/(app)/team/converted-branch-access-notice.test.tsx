import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ query: vi.fn(), keep: vi.fn(), invalidate: vi.fn() }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      organizationAdmin: { convertedBranchAccess: { invalidate: state.invalidate } },
    }),
    organizationAdmin: {
      convertedBranchAccess: { useQuery: state.query },
      keepConvertedBranchAccess: {
        useMutation: () => ({ mutate: state.keep, isPending: false, error: null }),
      },
    },
  },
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
      data: {
        converted: [
          { userId: 'u1', name: 'Ayesha Khan' },
          { userId: 'u2', name: 'Bilal Raza' },
        ],
        withoutBranchLimit: [],
      },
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
  it('offers Keep access per converted member and lists skipped administrators with the reason', () => {
    state.query.mockReturnValue({
      data: {
        converted: [{ userId: 'u1', name: 'Ayesha Khan' }],
        notConverted: [{ userId: 'u9', name: 'Dawood Malik', reason: 'Denied everything.' }],
        withoutBranchLimit: [],
      },
    });
    render(<ConvertedBranchAccessNotice />);
    const keepButton = screen.getByRole('button', { name: /Keep access.*Ayesha Khan/ });
    // Keeping needs the owner's fresh PIN: nothing is sent until it is typed.
    expect((keepButton as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(CONVERTED_BRANCH_ACCESS_COPY.pinLabel), {
      target: { value: '4821' },
    });
    fireEvent.click(keepButton);
    expect(state.keep).toHaveBeenCalledWith({ userId: 'u1', pin: '4821' });
    const skipped = screen.getByRole('list', { name: /not converted/i });
    expect(within(skipped).getByText('Dawood Malik')).toBeTruthy();
    expect(within(skipped).getByText('Denied everything.')).toBeTruthy();
  });
  it.each([
    ['nobody was converted', { data: { converted: [], notConverted: [], withoutBranchLimit: [] } }],
    [
      'the viewer is not the owner (server returns nothing)',
      { data: { converted: [], withoutBranchLimit: [] } },
    ],
    ['it is loading', { data: undefined }],
    ['it failed', { data: undefined, error: new Error('x') }],
  ])('renders nothing when %s', (_name, result) => {
    state.query.mockReturnValue(result);
    const { container } = render(<ConvertedBranchAccessNotice />);
    expect(container.innerHTML).toBe('');
  });

  it('lists non-admin administrator-access holders separately, with expiry and access link', () => {
    state.query.mockReturnValue({
      data: {
        converted: [],
        withoutBranchLimit: [
          { userId: 'u3', name: 'Chand Ali', expiresAt: null },
          { userId: 'u4', name: 'Dua Fatima', expiresAt: '2027-01-15T00:00:00.000Z' },
        ],
      },
    });
    render(<ConvertedBranchAccessNotice />);
    expect(
      screen.getByRole('heading', { name: CONVERTED_BRANCH_ACCESS_COPY.limitTitle })
    ).toBeTruthy();
    expect(screen.queryByRole('heading', { name: CONVERTED_BRANCH_ACCESS_COPY.title })).toBeNull();
    expect(screen.getByText(/only in the branches they are assigned to/i)).toBeTruthy();
    const list = screen.getByRole('list', { name: /administrator access and no branch limit/i });
    expect(within(list).getAllByRole('listitem')).toHaveLength(2);
    expect(
      screen.getByRole('button', { name: 'Review Dua Fatima' }).getAttribute('data-user')
    ).toBe('u4');
    expect(within(list).getByText(/ends 15 Jan 2027/)).toBeTruthy();
    expect(within(list).getAllByText(/ends/)).toHaveLength(1);
  });
});
