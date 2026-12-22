import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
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

it('keeps a transfer photo upload pending when the cashier collapses and reopens it', async () => {
  const onSaved = vi.fn();
  const upload = Promise.withResolvers<Response>();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ attached: false, editable: true }))
    .mockReturnValueOnce(upload.promise)
    .mockResolvedValueOnce(Response.json({ attached: false, editable: true }));
  vi.stubGlobal('fetch', fetch);
  render(<CounterPaymentPhoto tenderId="transfer-1" onSaved={onSaved} />);
  const summary = screen.getByText('Payment photo (optional)');
  fireEvent.click(summary);
  const file = new File(['sample'], 'transfer.jpg', { type: 'image/jpeg' });
  fireEvent.change(await screen.findByLabelText('Add photo'), { target: { files: [file] } });

  // Wait for both native toggle events so the browser cannot coalesce them.
  for (let i = 0; i < 2; i++) {
    await act(async () => {
      const toggled = new Promise<void>((resolve) =>
        summary.closest('details')!.addEventListener('toggle', () => resolve(), { once: true })
      );
      fireEvent.click(summary);
      await toggled;
    });
  }
  expect(screen.getByLabelText('Add photo')).toBeDisabled();
  expect(fetch).toHaveBeenCalledTimes(2);
  await act(async () => upload.resolve(new Response(null, { status: 204 })));
  expect(onSaved).toHaveBeenCalledOnce();
  expect(screen.getByLabelText('Replace photo')).toBeEnabled();
  expect(screen.getByRole('link')).toHaveAttribute(
    'href',
    '/api/pharmacy/payment-photo?tender=transfer-1'
  );
});

it('requests the rear camera separately and replaces a photo only after a capture', async () => {
  const onSaved = vi.fn();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ attached: true, editable: true }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  vi.stubGlobal('fetch', fetch);
  render(<CounterPaymentPhoto tenderId="paid-3" onSaved={onSaved} />);
  fireEvent.click(screen.getByText('Payment photo (optional)'));
  const chooser = await screen.findByLabelText('Replace photo');
  const camera = screen.getByLabelText('Payment photo from rear camera');
  const button = screen.getByRole('button', { name: 'Take photo with rear camera' });
  expect(chooser).not.toHaveAttribute('capture');
  expect(camera).toHaveAttribute('capture', 'environment');
  expect(camera).toHaveAttribute('accept', 'image/jpeg,image/png,image/webp');
  expect(chooser).toHaveAttribute('accept', camera.getAttribute('accept'));
  expect(button).toHaveAccessibleDescription(/Cover card numbers and security codes/);
  const openCamera = vi.fn();
  camera.addEventListener('click', openCamera);
  fireEvent.click(button);
  expect(openCamera).toHaveBeenCalledOnce();
  fireEvent.change(camera, { target: { files: [] } });
  expect(fetch).toHaveBeenCalledTimes(1);

  fireEvent.click(button);
  const file = new File(['sample'], 'slip.jpg', { type: 'image/jpeg' });
  fireEvent.change(camera, { target: { files: [file] } });
  expect(button).toBeDisabled();
  expect(chooser).toBeDisabled();
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(fetch.mock.calls[1]![0]).toBe('/api/pharmacy/payment-photo/upload?tender=paid-3');
  expect(fetch.mock.calls[1]![1].body.get('file').name).toBe('slip.jpg');
  expect(button).toBeEnabled();
});

it('keeps the file chooser available if the server rejects a camera image', async () => {
  const onSaved = vi.fn();
  const fetch = vi
    .fn()
    .mockResolvedValueOnce(Response.json({ attached: false, editable: true }))
    .mockResolvedValueOnce(new Response('Choose a photo no larger than 10 MB.', { status: 413 }));
  vi.stubGlobal('fetch', fetch);
  render(<CounterPaymentPhoto tenderId="paid-4" onSaved={onSaved} />);
  fireEvent.click(screen.getByText('Payment photo (optional)'));
  const camera = await screen.findByLabelText('Payment photo from rear camera');
  const file = new File(['sample'], 'large.jpg', { type: 'image/jpeg' });
  fireEvent.change(camera, { target: { files: [file] } });
  expect(await screen.findByRole('alert')).toHaveTextContent(
    'Choose a photo no larger than 10 MB.'
  );
  expect(onSaved).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Add photo')).toBeEnabled();
  expect(screen.queryByRole('link')).toBeNull();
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
  expect(screen.queryByLabelText('Payment photo from rear camera')).toBeNull();
  expect(screen.queryByRole('button', { name: /Take photo/ })).toBeNull();
  expect(screen.queryByText('Remove photo')).toBeNull();
});
