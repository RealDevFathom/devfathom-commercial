import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { EntitlementView } from '@/lib/module-catalog';
import { ALL_VERTICALS } from '@/lib/vertical-catalog';

type Vertical = (typeof ALL_VERTICALS)[number];

const prefs = vi.hoisted(() => ({ read: vi.fn(), update: vi.fn() }));
vi.mock('next-auth/react', () => ({
  useSession: () => ({ data: null, status: 'authenticated' }),
  signOut: vi.fn(),
}));
vi.mock('sonner', () => ({ toast: { error: vi.fn(), success: vi.fn() } }));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({
      team: {
        getNotificationPrefs: {
          cancel: vi.fn(),
          getData: vi.fn(),
          setData: vi.fn(),
          invalidate: vi.fn(),
        },
      },
    }),
    team: {
      getNotificationPrefs: { useQuery: prefs.read },
      updateNotificationPrefs: { useMutation: () => ({ mutate: prefs.update }) },
    },
  },
}));

import { EntitlementsProvider } from '@/components/entitlements-provider';
import { WorkspaceNotificationsSection } from './settings-content';

function entitlements(vertical: Vertical, enabledModules: string[]): EntitlementView {
  return {
    organizationId: 'org_1',
    vertical,
    seatLimit: 10,
    activeSeats: 1,
    enabledModules,
    modules: [],
    limits: {},
  };
}

function renderFor(vertical: Vertical, enabledModules: string[]) {
  return render(
    <EntitlementsProvider value={entitlements(vertical, enabledModules)}>
      <WorkspaceNotificationsSection />
    </EntitlementsProvider>
  );
}

afterEach(cleanup);
beforeEach(() => {
  vi.clearAllMocks();
  prefs.read.mockReturnValue({ data: null, isLoading: false });
});

const categories = {
  projects: ['Tasks', 'Projects'],
  chat: ['Mentions'],
  meetings: ['Meetings'],
  hr: ['Time off', 'Resignations'],
  finance: ['Invoices'],
  clients: ['Clients'],
  notes: ['Notes'],
};
const labels = Object.values(categories).flat();

describe.each(ALL_VERTICALS)('Settings notification preferences for %s', (vertical) => {
  it('skips the preferences query when no category is licensed', () => {
    renderFor(vertical, ['notifications', 'audit']);
    expect(screen.queryByText('Notifications')).not.toBeInTheDocument();
    expect(prefs.read).not.toHaveBeenCalled();
  });

  it.each(Object.entries(categories))('shows only %s categories with one grant', (key, enabled) => {
    renderFor(vertical, [key]);
    for (const label of labels) {
      expect(!!screen.queryByText(label)).toBe(enabled.includes(label));
    }
  });

  it('saves only the changed preference while preserving hidden opt-outs', () => {
    prefs.read.mockReturnValue({ data: { task: { email: false }, invoice: { inApp: false } } });
    renderFor(vertical, ['notes', 'finance']);
    expect(screen.queryByText('Tasks')).not.toBeInTheDocument();
    expect(screen.getByText('Notes')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('switch', { name: 'Invoices email notifications' }));
    expect(prefs.update).toHaveBeenCalledWith({
      task: { email: false },
      invoice: { inApp: false, email: false },
    });
  });
});

it('prevents replacing unknown settings when preferences fail to load', () => {
  const refetch = vi.fn();
  prefs.read.mockReturnValue({ isError: true, refetch });
  renderFor('PHARMACY', ['finance']);
  expect(screen.queryByRole('switch')).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole('button', { name: 'Retry' }));
  expect(refetch).toHaveBeenCalledOnce();
});

describe('Settings notification switches accessible names (#1233)', () => {
  it('names every switch with its category and channel', () => {
    renderFor('AGENCY', Object.keys(categories));
    const switches = screen.getAllByRole('switch');
    expect(switches.length).toBeGreaterThan(0);
    for (const control of switches) {
      expect(control).toHaveAccessibleName(/ (in-app|email) notifications$/);
    }
    for (const label of labels) {
      expect(
        screen.getByRole('switch', { name: `${label} in-app notifications` })
      ).toBeInTheDocument();
      expect(
        screen.getByRole('switch', { name: `${label} email notifications` })
      ).toBeInTheDocument();
    }
  });
});
