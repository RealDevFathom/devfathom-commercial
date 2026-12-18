import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';

import {
  createDomainSetupPreview,
  type DomainCommand,
  type DomainView,
} from '@/lib/pharmacy/store/domain/setup';
import { DomainSetupPanel } from './domain-setup-panel';

const scope = {
  ownerOrganizationId: 'pharmacy-a',
  shop: {
    organizationId: 'pharmacy-a',
    shopKey: '0d0cb2ec-4a60-461f-a4ab-f32258079fca',
    enabled: false,
  },
};
const host = 'shop.example.test';
const button = (name: string) => screen.getByRole('button', { name });

// The response can render before the pending transition releases the controls.
async function clickWhenReady(name: string) {
  await waitFor(() => expect(button(name)).toBeEnabled());
  fireEvent.click(button(name));
}

function renderPreview() {
  const txt = new Map<string, string[][]>();
  const hosts = new Map<string, 'available' | 'occupied'>([[host, 'available']]);
  const preview = createDomainSetupPreview({ hosts, txt });
  const submit = vi.fn(async (command: DomainCommand) => preview.manage(scope, command));
  const { unmount } = render(
    <DomainSetupPanel initial={preview.manage(scope, { action: 'read' })} submitAction={submit} />
  );
  return { txt, hosts, preview, submit, unmount };
}

function prepare(value: string) {
  fireEvent.change(screen.getByRole('textbox'), { target: { value } });
  fireEvent.click(button('Prepare domain'));
}

afterEach(cleanup);

it('prepares the owner record, retries a mismatch, leaves HTTPS pending and confirms disconnect', async () => {
  const { txt, preview, submit } = renderPreview();
  expect(screen.getByText('Shop off')).toBeVisible();
  expect(button('Prepare domain')).toBeDisabled();
  prepare(host);
  const name = '_devfathom-verification.' + host;
  expect(await screen.findByText(name)).toBeVisible();
  const value = screen.getByText(/^[a-zA-Z0-9_-]{32}$/).textContent!;
  expect(submit).toHaveBeenCalledWith({ action: 'connect', host });
  expect(screen.queryByText(scope.shop.shopKey)).toBeNull();
  expect(screen.queryByRole('link')).toBeNull();

  txt.set(name, [['wrong']]);
  await clickWhenReady('Check TXT');
  expect(await screen.findByText('TXT MISMATCH')).toBeVisible();
  expect(preview.inspectHost(scope, host)).toBeNull();
  txt.set(name, [[value]]);
  await clickWhenReady('Check TXT');
  expect(await screen.findByText('HTTPS PENDING')).toBeVisible();
  expect(screen.queryByText(value)).toBeNull();
  expect(screen.getByText('Shop off')).toBeVisible();
  expect(preview.inspectHost(scope, host)?.publicAccess).toBe(false);

  await clickWhenReady('Disconnect');
  expect(button('Check TXT')).toBeDisabled();
  fireEvent.keyDown(button('Keep domain'), { key: 'Escape' });
  expect(button('Disconnect')).toHaveFocus();
  expect(screen.queryByText('Confirm disconnect')).toBeNull();
  fireEvent.click(button('Disconnect'));
  fireEvent.click(button('Keep domain'));
  expect(submit).toHaveBeenCalledTimes(3);
  fireEvent.click(button('Disconnect'));
  fireEvent.click(button('Confirm disconnect'));
  expect(await screen.findByText('DISCONNECTED')).toBeVisible();
  expect(screen.getByRole('textbox')).toHaveValue('');
  expect(preview.inspectHost(scope, host)).toBeNull();
  expect(submit).toHaveBeenCalledTimes(4);
});

it('lets the owner confirm removal of an unavailable claim after reloading', async () => {
  const { hosts, preview, submit, unmount } = renderPreview();
  prepare(host);
  await screen.findByText('TXT value');
  unmount();
  hosts.set(host, 'occupied');

  const fresh = preview.manage(scope, { action: 'read' });
  render(<DomainSetupPanel initial={fresh} submitAction={submit} />);
  expect(screen.getByRole('status')).toHaveTextContent('UNAVAILABLE');
  expect(screen.queryByText(host)).toBeNull();
  expect(screen.queryByText('TXT value')).toBeNull();
  expect(screen.queryByText('Check TXT')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();

  fireEvent.click(button('Disconnect'));
  fireEvent.click(button('Keep domain'));
  expect(submit).toHaveBeenCalledTimes(1);
  expect(preview.manage(scope, { action: 'read' })).toEqual(fresh);
  fireEvent.click(button('Disconnect'));
  fireEvent.click(button('Confirm disconnect'));
  expect(await screen.findByText('DISCONNECTED')).toBeVisible();
  expect(preview.manage(scope, { action: 'read' })).toEqual({ status: 'DISCONNECTED' });
  expect(preview.inspectHost(scope, host)).toBeNull();

  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
  prepare(host);
  expect(await screen.findByRole('alert')).toHaveTextContent('domain is unavailable');
  await waitFor(() => expect(screen.getByRole('textbox')).toBeEnabled());
  hosts.set('new.example.test', 'available');
  prepare('new.example.test');
  expect(await screen.findByText('_devfathom-verification.new.example.test')).toBeVisible();
});

it('retains a refused domain and associates the error with its input', async () => {
  renderPreview();
  const input = screen.getByLabelText('Pharmacy-owned domain');
  prepare('https://' + host);
  expect(await screen.findByRole('alert')).toHaveTextContent('Use a valid domain');
  expect(input).toHaveAttribute('aria-invalid', 'true');
  expect(input).toHaveValue('https://' + host);
  prepare('unavailable.test');
  await waitFor(() => expect(input).toHaveAccessibleDescription(/domain is unavailable/));
  expect(input).toHaveValue('unavailable.test');
  expect(screen.queryByText('TXT value')).toBeNull();
});

it('disables duplicate submissions and hides stale data after an uncertain response', async () => {
  const { submit } = renderPreview();
  prepare(host);
  await screen.findByText('TXT value');
  const request = Promise.withResolvers<DomainView>();
  submit.mockReturnValueOnce(request.promise);
  await clickWhenReady('Check TXT');
  expect(button('Check TXT')).toBeDisabled();
  expect(button('Disconnect')).toBeDisabled();
  expect(screen.getByRole('status')).toHaveTextContent('Updating preview');
  request.reject(new Error('internal detail'));
  expect(await screen.findByText('UNAVAILABLE')).toBeVisible();
  expect(screen.queryByText('TXT value')).toBeNull();
  expect(screen.queryByText('internal detail')).toBeNull();
  expect(screen.queryByRole('button')).toBeNull();
});

it('offers no controls or host details without owner scope', () => {
  const preview = createDomainSetupPreview({ hosts: new Map(), txt: new Map() });
  render(
    <DomainSetupPanel initial={preview.manage(null, { action: 'read' })} submitAction={vi.fn()} />
  );
  expect(screen.getByRole('status')).toHaveTextContent('UNAVAILABLE');
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.queryByRole('textbox')).toBeNull();
});
