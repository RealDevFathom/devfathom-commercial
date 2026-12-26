import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { saveMaterial } from './actions';
import { Feedback } from './forms';

vi.mock('./actions', () => ({ saveMaterial: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

it('preserves feedback across a refresh and requires review of a revised answer before sending', async () => {
  vi.mocked(saveMaterial).mockResolvedValueOnce('');
  const target = { sectionId: 's', submissionId: 'work' };
  const { rerender } = render(<Feedback {...target} revision={1} />);
  const field = screen.getByLabelText('Feedback');
  fireEvent.change(field, { target: { value: 'Check your reasoning.' } });
  rerender(<Feedback {...target} revision={2} />);
  expect(screen.getByRole('alert')).toHaveTextContent('The student revised this answer');
  expect(field).toHaveValue('Check your reasoning.');
  const send = screen.getByRole('button', { name: 'Send feedback' });
  expect(send).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'I reviewed the update' }));
  expect(send).toBeEnabled();
  fireEvent.click(send);
  await waitFor(() =>
    expect(saveMaterial).toHaveBeenCalledWith(
      { ...target, action: 'feedback', revision: 2 },
      '',
      expect.any(FormData)
    )
  );
  expect(vi.mocked(saveMaterial).mock.calls[0][2].get('feedback')).toBe('Check your reasoning.');
});
