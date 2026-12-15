import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { CounterPaymentPhoto } from './counter-payment-photo';

afterEach(() => {
  vi.unstubAllGlobals();
});
it('attaches one image to an existing tender, confirms removal and refreshes payment details', async () => {
  const onSaved = vi.fn();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ attached: false, editable: true }))
    .mockResolvedValue(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  render(<CounterPaymentPhoto tenderId="paid-1" onSaved={onSaved} />);
  fireEvent.click(screen.getByText('Payment photo (optional)'));
  const file = new File(['sample'], 'proof.jpg', { type: 'image/jpeg' });
  fireEvent.change(await screen.findByLabelText('Add photo'), { target: { files: [file] } });
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(fetch.mock.calls[1]![0]).toBe('/api/pharmacy/payment-photo/upload?tender=paid-1');
  expect(fetch.mock.calls[1]![1].body.get('file').name).toBe('proof.jpg');
  expect(screen.getByRole('link')).toHaveAttribute(
    'href',
    '/api/pharmacy/payment-photo?tender=paid-1'
  );
  fireEvent.click(screen.getByText('Remove photo'));
  expect(fetch).toHaveBeenCalledTimes(2);
  fireEvent.click(screen.getByText('Confirm removal'));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(2));
  expect(fetch.mock.calls[2]![1].body.get('operation')).toBe('remove');
});
it('shows only a link once the business day is closed', async () => {
  vi.stubGlobal(
    'fetch',
    vi.fn().mockResolvedValue(Response.json({ attached: true, editable: false }))
  );
  render(<CounterPaymentPhoto tenderId="paid-2" onSaved={vi.fn()} />);
  fireEvent.click(screen.getByText('Payment photo (optional)'));
  expect(await screen.findByRole('link')).toBeVisible();
  expect(screen.queryByLabelText('Replace photo')).toBeNull();
  expect(screen.queryByText('Remove photo')).toBeNull();
});
