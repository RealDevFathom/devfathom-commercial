import { fireEvent, render, screen } from '@testing-library/react';
import type { ComponentProps } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { performOfficeAction } from '../../actions';
import { Sheet } from './register';

vi.mock('../../actions', () => ({ performOfficeAction: vi.fn() }));
vi.mock('@/components/ui/select-field', () => ({
  SelectField: ({ wrapLabels, ...props }: ComponentProps<'select'> & { wrapLabels?: boolean }) => (
    <select data-wrap-labels={wrapLabels} {...props} />
  ),
}));

function renderSheet(attendance = false, score: number | null = null) {
  const onNavigate = vi.fn((event: React.MouseEvent) => event.preventDefault());
  const onSearch = vi.fn((event: React.FormEvent) => event.preventDefault());
  const rows = ['A', 'B'].map((id) => ({
    id,
    full_name: id,
    roll_number: id,
    attendance: null,
    grade_id: null,
    grade_status: null,
    grade_revision: null,
    grade_mark: null,
    mark: null,
    can_publish: false,
    last_return: null,
    breakdown: [{ assessment: 'Quiz', maximum: 40, weight: 100, score }],
  }));
  render(
    <>
      <a href="?page=2" onClick={onNavigate}>
        Next
      </a>
      <form method="get" onSubmit={onSearch}>
        <select aria-label="Section" defaultValue="cs">
          <option value="cs">CS101</option>
          <option value="math">Math</option>
        </select>
        <button>Open</button>
      </form>
      <Sheet
        section={{ id: 'cs', label: 'CS101', term: 'Fall', closed: false }}
        assessments={[{ id: 'quiz', label: 'Quiz', weight: 100, maximum: 40 }]}
        meeting={{ day: '2026-11-11', start: 480, label: 'Lecture' }}
        attendance={attendance}
        rows={rows}
      />
    </>
  );
  return { onNavigate, onSearch };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.mocked(performOfficeAction).mockReset();
});

describe('unsaved teaching registers', () => {
  it('cancels browser traversal before the router can replace the active sheet', () => {
    const navigation = new EventTarget();
    vi.stubGlobal('navigation', navigation);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSheet();
    const [score] = screen.getAllByRole('spinbutton');
    fireEvent.change(score, { target: { value: '0' } });
    const back = Object.assign(new Event('navigate', { cancelable: true }), {
      navigationType: 'traverse',
      destination: { sameDocument: true, url: new URL('?page=2', location.href).href },
    });
    expect(navigation.dispatchEvent(back)).toBe(false);
    expect(score).toHaveValue(0);
    expect(screen.getByText('Save scores')).toBeEnabled();
  });

  it('keeps both popstate events out of the router when a traversal cannot be cancelled', () => {
    const currentEntry = { index: 3 };
    vi.stubGlobal('navigation', Object.assign(new EventTarget(), { currentEntry }));
    const go = vi.spyOn(history, 'go').mockImplementation(() => {});
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    renderSheet();
    const [score] = screen.getAllByRole('spinbutton');
    fireEvent.change(score, { target: { value: '31' } });
    const original = location.href;
    const router = vi.fn();
    window.addEventListener('popstate', router);
    try {
      currentEntry.index = 2;
      history.replaceState(null, '', '?page=2');
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(go).toHaveBeenCalledWith(1);
      currentEntry.index = 3;
      history.replaceState(null, '', original);
      window.dispatchEvent(new PopStateEvent('popstate'));
      expect(router).not.toHaveBeenCalled();
      expect(window.confirm).toHaveBeenCalledOnce();
      expect(score).toHaveValue(31);
    } finally {
      window.removeEventListener('popstate', router);
      history.replaceState(null, '', original);
    }
  });

  it('retains edits including zero when navigation is cancelled and allows explicit discard', () => {
    const { onNavigate, onSearch } = renderSheet();
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const [first, second] = screen.getAllByRole('spinbutton');
    fireEvent.change(first, { target: { value: '31' } });
    fireEvent.change(second, { target: { value: '0' } });
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(false);
    fireEvent.click(screen.getByText('Next'));
    const section = screen.getByLabelText('Section');
    fireEvent.change(section, { target: { value: 'math' } });
    fireEvent.click(screen.getByText('Open'));
    expect(section).toHaveValue('cs');
    expect(onNavigate).not.toHaveBeenCalled();
    expect(onSearch).not.toHaveBeenCalled();
    expect(confirm).toHaveBeenCalledTimes(2);
    expect(first).toHaveValue(31);
    expect(second).toHaveValue(0);
    expect(screen.getByText('Save scores')).toBeEnabled();
    confirm.mockReturnValue(true);
    fireEvent.click(screen.getByText('Next'));
    expect(onNavigate).toHaveBeenCalledOnce();
    expect(first).toHaveValue(null);
    expect(second).toHaveValue(null);
    expect(window.dispatchEvent(new Event('beforeunload', { cancelable: true }))).toBe(true);
  });

  it('guards attendance until a successful save and preserves edits on a stale save', async () => {
    const { onSearch } = renderSheet(true);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    vi.mocked(performOfficeAction)
      .mockResolvedValueOnce({ ok: false, message: 'Register changed' })
      .mockResolvedValueOnce({ ok: true, message: 'Saved' });
    const attendance = screen.getByLabelText(/Attendance for A/);
    fireEvent.change(attendance, { target: { value: 'PRESENT' } });
    fireEvent.click(screen.getByText('Save attendance'));
    await screen.findByText('Register changed');
    fireEvent.click(screen.getByText('Open'));
    expect(onSearch).not.toHaveBeenCalled();
    expect(attendance).toHaveValue('PRESENT');
    fireEvent.click(screen.getByText('Save attendance'));
    await screen.findByText('Register saved.');
    fireEvent.click(screen.getByText('Open'));
    expect(onSearch).toHaveBeenCalledOnce();
    expect(window.confirm).toHaveBeenCalledTimes(1);
  });

  it('prevents a saved score from being silently cleared and treats undo as clean', () => {
    const { onNavigate } = renderSheet(false, 18);
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const [first, second] = screen.getAllByRole('spinbutton');
    fireEvent.change(first, { target: { value: '' } });
    fireEvent.change(second, { target: { value: '0' } });
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be blank');
    expect(screen.getByText('Save scores')).toBeDisabled();
    fireEvent.click(screen.getByText('Discard edits'));
    expect(first).toHaveValue(null);
    expect(second).toHaveValue(0);
    fireEvent.change(first, { target: { value: '18' } });
    fireEvent.change(second, { target: { value: '18' } });
    fireEvent.click(screen.getByText('Next'));
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(onNavigate).toHaveBeenCalledOnce();
  });
});
