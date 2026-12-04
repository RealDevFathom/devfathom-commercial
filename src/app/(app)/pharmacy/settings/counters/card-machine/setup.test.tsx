import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { READY } from '@/lib/pharmacy/card-terminal/local/protocol';
import { CardMachineSetup } from './setup';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('can run the built-in fake on a tablet without Web Serial', async () => {
  render(<CardMachineSetup />);
  expect(screen.getByRole('button', { name: 'Connect card machine' })).toBeDisabled();
  const send = screen.getByRole('button', { name: 'Send a test amount to the fake machine' });
  expect(send).toBeDisabled();
  fireEvent.click(screen.getByRole('button', { name: 'Use built-in fake machine' }));
  await screen.findByText('Built-in fake machine connected.');
  fireEvent.click(send);
  await screen.findByText('The fake machine confirmed PKR 1.00.');
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  await screen.findByText('Machine disconnected.');
  expect(send).toBeDisabled();
});

it('opens the chosen serial port on click and keeps an interrupted test visibly UNKNOWN', async () => {
  let received!: () => void;
  const requestReceived = new Promise<void>((resolve) => {
    received = resolve;
  });
  const port = Object.assign(new EventTarget(), {
    open: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
    readable: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(READY));
      },
    }),
    writable: new WritableStream<Uint8Array>({
      write: () => {
        received();
      },
    }),
  });
  const requestPort = vi.fn(async () => port);
  vi.stubGlobal('isSecureContext', true);
  vi.stubGlobal('navigator', { serial: { requestPort }, userAgent: 'Windows', platform: 'Win32' });
  render(<CardMachineSetup />);
  expect(requestPort).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'Connect card machine' }));
  await screen.findByText('Wired fake machine connected.');
  expect(requestPort).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: 'Send a test amount to the fake machine' }));
  await requestReceived;
  fireEvent.click(screen.getByRole('button', { name: 'Disconnect' }));
  await screen.findByText(/UNKNOWN — the fake machine disconnected/);
  expect(
    screen.getByRole('button', { name: 'Send a test amount to the fake machine' })
  ).toBeDisabled();
});
