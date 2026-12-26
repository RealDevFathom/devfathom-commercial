import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { saveAnswer } from './actions';
import { AnswerForm } from './answer-form';

vi.mock('./actions', () => ({ saveAnswer: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('only enables resubmission when the answer changes', () => {
  render(<AnswerForm sectionId="s" itemId="a" revision={1} initial="Original" urdu={false} />);
  const answer = screen.getByLabelText('Your answer');
  const button = screen.getByRole('button', { name: 'Resubmit answer' });
  expect(button).toBeDisabled();
  fireEvent.change(answer, { target: { value: 'New answer' } });
  expect(button).toBeEnabled();
  fireEvent.change(answer, { target: { value: '  Original\n' } });
  expect(button).toBeDisabled();
  expect(saveAnswer).not.toHaveBeenCalled();
});

it('keeps the draft when a learner must resolve a stale submission', async () => {
  vi.mocked(saveAnswer).mockResolvedValueOnce('STALE');
  render(<AnswerForm sectionId="s" itemId="a" revision={2} initial="Original" urdu={false} />);
  const answer = screen.getByLabelText('Your answer');
  expect(answer).toHaveValue('Original');
  fireEvent.change(answer, { target: { value: 'New answer' } });
  fireEvent.click(screen.getByRole('button', { name: 'Resubmit answer' }));
  expect(await screen.findByText(/Copy your answer before reloading/)).toBeVisible();
  expect(answer).toHaveValue('New answer');
  expect(saveAnswer).toHaveBeenCalledWith('s', 'a', 2, null, expect.any(FormData));
  expect(vi.mocked(saveAnswer).mock.calls[0][4].get('body')).toBe('New answer');
});

it('uses revision zero and explains validation errors in Urdu for new work', async () => {
  vi.mocked(saveAnswer).mockResolvedValueOnce('INVALID');
  render(<AnswerForm sectionId="s" itemId="a" revision={0} initial="" urdu />);
  const answer = screen.getByLabelText('آپ کا جواب');
  fireEvent.change(answer, { target: { value: '   ' } });
  fireEvent.click(screen.getByRole('button', { name: 'جواب جمع کریں' }));
  expect(await screen.findByText(/حروف تک جواب درج کریں/)).toBeVisible();
  expect(answer).toHaveAttribute('aria-invalid', 'true');
  expect(saveAnswer).toHaveBeenCalledWith('s', 'a', 0, null, expect.any(FormData));
});
