import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PlatformIdentity } from '@/lib/platform/auth';
import { PlatformShell } from './platform-shell';

const router = vi.hoisted(() => ({ replace: vi.fn(), refresh: vi.fn() }));
const route = vi.hoisted(() => ({ pathname: '/platform' }));

vi.mock('next/navigation', () => ({
  usePathname: () => route.pathname,
  useRouter: () => router,
}));

vi.mock('@/components/theme-provider', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}));

const identity: PlatformIdentity = {
  sessionId: 'session-1',
  id: 'operator-1',
  name: 'E2E Platform Operator',
  email: 'platform-operator@e2e.invalid',
  role: 'SUPER_ADMIN',
  expiresAt: new Date('2030-01-01T00:00:00.000Z'),
  mfaEnabled: true,
};

/** Enter/Space on a button dispatches a click with `detail === 0`. */
const KEYBOARD_ACTIVATION = { detail: 0 };
const POINTER_ACTIVATION = { detail: 1 };

function renderShell() {
  render(
    <PlatformShell identity={identity}>
      <p>Control room</p>
    </PlatformShell>
  );
  return screen.getByRole('button', { name: 'Open platform navigation' });
}

const drawer = () => screen.queryByRole('complementary', { name: 'Platform navigation' });

describe('PlatformShell compact navigation', () => {
  it('names the platform logo link and points it to platform home', () => {
    renderShell();

    const link = screen.getByRole('link', { name: 'DevFathom Platform control home' });
    expect(link).toHaveAttribute('href', '/platform');
    // WCAG 2.5.3: the accessible name must contain the visible label text.
    expect(link.getAttribute('aria-label')).toContain('DevFathom Platform control');
    expect(link).toHaveTextContent('DevFathom');
    expect(link).toHaveTextContent('Platform control');
  });

  it('moves keyboard focus inside the modal drawer on open', async () => {
    const trigger = renderShell();

    trigger.focus();
    fireEvent.click(trigger, KEYBOARD_ACTIVATION);

    const close = screen.getByRole('button', { name: 'Close menu' });
    await waitFor(() => expect(close).toHaveFocus());
    const dialog = screen.getByRole('dialog', { name: 'Platform navigation' });
    expect(dialog).toHaveAttribute('aria-modal', 'true');
    expect(dialog).toContainElement(close);
  });

  it('returns focus to the trigger when the close button is activated by keyboard', async () => {
    const trigger = renderShell();

    trigger.focus();
    fireEvent.click(trigger, KEYBOARD_ACTIVATION);
    expect(drawer()).toBeInTheDocument();

    const close = screen.getByRole('button', { name: 'Close menu' });
    close.focus();
    expect(close).toHaveFocus();
    fireEvent.click(close, KEYBOARD_ACTIVATION);

    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('closes on Escape and returns focus to the trigger', async () => {
    const trigger = renderShell();

    trigger.focus();
    fireEvent.click(trigger, KEYBOARD_ACTIVATION);
    expect(drawer()).toBeInTheDocument();

    const close = screen.getByRole('button', { name: 'Close menu' });
    close.focus();
    fireEvent.keyDown(close, { key: 'Escape' });

    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it('returns focus to the trigger when the drawer is dismissed by pointer', async () => {
    const trigger = renderShell();

    fireEvent.click(trigger, POINTER_ACTIVATION);
    expect(drawer()).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: 'Close menu' }), POINTER_ACTIVATION);

    await waitFor(() => expect(drawer()).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });
});

describe('PlatformShell desktop navigation', () => {
  afterEach(() => {
    route.pathname = '/platform';
    vi.unstubAllGlobals();
  });

  it('reveals Settings in the rail on navigation and resize without moving the canvas or focus', () => {
    let resize = () => {};
    vi.stubGlobal(
      'ResizeObserver',
      class implements ResizeObserver {
        constructor(callback: ResizeObserverCallback) {
          resize = () => callback([], this);
        }
        observe() {}
        unobserve() {}
        disconnect() {}
      }
    );
    const view = () => (
      <PlatformShell identity={identity}>
        <button type="button">Canvas control</button>
      </PlatformShell>
    );
    const { rerender } = render(view());
    const rail = screen.getByRole('navigation', { name: 'Platform navigation' });
    const settings = within(rail).getByRole('link', { name: 'Platform settings' });
    const themeControl = screen.getByRole('button', { name: 'Use dark theme' });
    const canvas = screen.getByRole('main');
    let width = 440;
    Object.defineProperty(rail, 'clientWidth', { get: () => width });
    vi.spyOn(rail, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(100, 20, width, 56)
    );
    vi.spyOn(settings, 'getBoundingClientRect').mockImplementation(
      () => new DOMRect(700 - rail.scrollLeft, 20, 120, 36)
    );
    canvas.scrollTop = 125;
    themeControl.focus();

    route.pathname = '/platform/settings/rule-sets';
    rerender(view());

    expect(settings).toHaveAttribute('aria-current', 'page');
    expect(rail.scrollLeft).toBe(280);
    expect(themeControl).toHaveFocus();
    const control = screen.getByRole('button', { name: 'Canvas control' });
    control.focus();
    width = 360;
    resize();
    expect(rail.scrollLeft).toBe(360);
    width = 500;
    resize();
    expect(rail.scrollLeft).toBe(360);
    expect(canvas.scrollTop).toBe(125);
    expect(control).toHaveFocus();
  });
});

describe('PlatformShell sign-out', () => {
  const request = vi.fn<typeof fetch>();

  beforeEach(() => {
    vi.clearAllMocks();
    request.mockReset();
    vi.stubGlobal('fetch', request);
  });

  afterEach(() => vi.unstubAllGlobals());

  it('waits for confirmation before returning to login and refreshing', async () => {
    const response = Promise.withResolvers<Response>();
    request.mockReturnValueOnce(response.promise);
    renderShell();

    const signOut = screen.getByRole('button', { name: 'Sign out' });
    fireEvent.click(signOut);

    expect(signOut).toBeDisabled();
    expect(screen.getByRole('status')).toHaveTextContent('Signing out');
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
    fireEvent.click(signOut);
    expect(request).toHaveBeenCalledExactlyOnceWith('/api/platform/session', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
    });

    response.resolve(Response.json({ success: true }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledExactlyOnceWith('/platform/login'));
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it.each([
    ['an unsuccessful response', () => Response.json({ success: true }, { status: 503 })],
    ['an unconfirmed response', () => Response.json({ success: false })],
    ['a non-JSON response', () => new Response('<html>Service temporarily unavailable</html>')],
  ])('keeps the console open after %s and retries on request', async (_label, reply) => {
    request.mockResolvedValueOnce(reply()).mockResolvedValueOnce(Response.json({ success: true }));
    renderShell();

    fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));

    expect(await screen.findByRole('alert')).toHaveTextContent(
      'Sign-out was not confirmed. You may still be signed in.'
    );
    expect(screen.getByText('Control room', { selector: 'main p' })).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledExactlyOnceWith('/platform/login'));
    expect(request).toHaveBeenCalledTimes(2);
    expect(router.refresh).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('shows the retry with keyboard focus restored after a network failure from the drawer', async () => {
    request
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockRejectedValueOnce(new TypeError('Failed to fetch'));
    const trigger = renderShell();
    fireEvent.click(trigger, KEYBOARD_ACTIVATION);
    fireEvent.click(
      within(drawer()!).getByRole('button', { name: 'Sign out' }),
      KEYBOARD_ACTIVATION
    );

    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('You may still be signed in.');
    expect(drawer()).not.toBeInTheDocument();
    expect(trigger).toHaveFocus();
    fireEvent.click(screen.getByRole('button', { name: 'Retry sign-out' }));
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Retry sign-out' })).toBeEnabled()
    );
    expect(request).toHaveBeenCalledTimes(2);
    expect(alert).toBeInTheDocument();
    expect(router.replace).not.toHaveBeenCalled();
    expect(router.refresh).not.toHaveBeenCalled();
  });
});
