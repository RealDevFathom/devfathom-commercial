import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { ConnectionPanel } from './panel';
import { updateConnection } from './actions';

vi.mock('./actions', () => ({ updateConnection: vi.fn() }));

it('uses the Studio checkbox and saves portal codes only on explicit opt-in', async () => {
  const initial = {
    access: true,
    configured: true,
    status: 'WORKING',
    number: null,
    qr: null,
    paused: false,
    restriction: null,
    minute: 1,
    day: 200,
    portal: false,
    notice: null,
  };
  vi.mocked(updateConnection).mockResolvedValue({ ...initial, portal: true });
  render(<ConnectionPanel initial={initial} />);
  const checkbox = screen.getByRole('checkbox', {
    name: 'Allow portal sign-in codes over WhatsApp',
  });
  expect(checkbox.getAttribute('data-slot')).toBe('checkbox');
  expect(checkbox.getAttribute('aria-checked')).toBe('false');
  fireEvent.click(checkbox);
  fireEvent.click(screen.getByRole('button', { name: 'Save limits' }));
  await waitFor(() =>
    expect(updateConnection).toHaveBeenCalledExactlyOnceWith({
      action: 'settings',
      minute: 1,
      day: 200,
      portal: true,
    })
  );
});
