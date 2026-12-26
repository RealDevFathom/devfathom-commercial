import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ mine: vi.fn(), submit: vi.fn() }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: { user: { role: 'EMPLOYEE' } } }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    reviews: {
      myReviews: { useQuery: state.mine },
      submitReview: { useMutation: () => ({ mutate: state.submit }) },
    },
  },
}));

import { ReviewsContent } from './reviews-content';

const draft = {
  id: 'draft',
  status: 'DRAFT',
  subject: { name: 'Sam Miller', avatar: null },
  cycle: { name: 'Spring assessment', status: 'OPEN' },
};
const closed = {
  ...draft,
  id: 'past',
  subject: { name: 'Sara Moss', avatar: null },
  cycle: { name: 'Winter assessment', status: 'CLOSED' },
};
afterEach(cleanup);

describe('review assignments', () => {
  it('only offers open drafts for completion and explains closed cycles before entry', () => {
    state.mine.mockReturnValue({ data: { assigned: [draft, closed], aboutMe: [] } });
    render(<ReviewsContent />);
    expect(state.mine).toHaveBeenCalledWith(
      undefined,
      expect.objectContaining({ staleTime: 0, refetchOnWindowFocus: true })
    );
    expect(screen.getByText('Sara Moss')).toBeVisible();
    expect(screen.getByText(/These cycles are closed/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: 'Fill review' }));
    const dialog = screen.getByRole('dialog', { name: 'Review Sam Miller' });
    expect(within(dialog).getByLabelText('Strengths')).toBeVisible();
    const star = within(dialog).getByRole('button', { name: 'Rate 3 of 5' });
    fireEvent.click(star);
    expect(star).toHaveAttribute('aria-pressed', 'true');
  });

  it('removes the action when refreshed data reports the cycle closed', () => {
    state.mine.mockReturnValue({ data: { assigned: [draft], aboutMe: [] } });
    const view = render(<ReviewsContent />);
    expect(screen.getByRole('button', { name: 'Fill review' })).toBeVisible();
    state.mine.mockReturnValue({
      data: { assigned: [{ ...draft, cycle: closed.cycle }], aboutMe: [] },
    });
    view.rerender(<ReviewsContent />);
    expect(screen.queryByRole('button', { name: 'Fill review' })).toBeNull();
    expect(screen.getByText('Nothing waiting on you.')).toBeVisible();
    expect(screen.getByText('Sam Miller')).toBeVisible();
  });
  it('keeps typed feedback readable but blocks submission when a manager closes an open draft', () => {
    state.mine.mockReturnValue({ data: { assigned: [draft], aboutMe: [] } });
    const view = render(<ReviewsContent />);
    fireEvent.click(screen.getByRole('button', { name: 'Fill review' }));
    fireEvent.click(screen.getByRole('button', { name: 'Rate 4 of 5' }));
    const text = screen.getByLabelText('Strengths');
    fireEvent.change(text, { target: { value: 'A draft to keep' } });
    const submit = screen.getByRole('button', { name: 'Submit review' });
    expect(submit).toBeEnabled();
    state.mine.mockReturnValue({
      data: { assigned: [{ ...draft, cycle: { ...draft.cycle, status: 'CLOSED' } }], aboutMe: [] },
    });
    view.rerender(<ReviewsContent />);
    expect(screen.getByRole('alert')).toHaveTextContent('This review cycle is closed.');
    expect(text).toHaveValue('A draft to keep');
    expect(text).toHaveAttribute('readonly');
    expect(submit).toBeDisabled();
    fireEvent.click(submit);
    expect(state.submit).not.toHaveBeenCalled();
  });
});
