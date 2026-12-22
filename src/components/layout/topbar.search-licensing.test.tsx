import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ALL_VERTICALS } from '@/lib/vertical-catalog';

const mocks = vi.hoisted(() => ({
  vertical: 'AGENCY' as string | undefined,
  enabledModules: [] as string[],
  searchQuery: vi.fn(),
  push: vi.fn(),
  signOut: vi.fn(),
  toastError: vi.fn(),
  session: {
    user: {
      id: 'user-1',
      organizationId: 'org-1',
      role: 'EMPLOYEE',
      status: 'ACTIVE',
      name: 'Test member',
      title: 'An unrelated job title',
      email: 'member@example.test',
    },
  },
  pharmacyCapabilities: [] as string[],
  pharmacyAccessUserId: 'user-1',
  safetyAllowed: false,
  sopAllowed: false,
}));

vi.mock('next/dynamic', () => ({
  default: (loader: { toString(): string }) => {
    const source = loader.toString();
    if (source.includes('CommandDialog'))
      return function CommandDialog({
        open,
        children,
      }: {
        open: boolean;
        children: React.ReactNode;
      }) {
        return open ? <div role="dialog">{children}</div> : null;
      };
    if (source.includes('CommandInput'))
      return function CommandInput({
        value,
        onValueChange,
      }: {
        value: string;
        onValueChange: (value: string) => void;
      }) {
        return (
          <input
            aria-label="Search records"
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
          />
        );
      };
    if (source.includes('CommandGroup'))
      return function CommandGroup({
        heading,
        children,
      }: {
        heading: string;
        children: React.ReactNode;
      }) {
        return (
          <div role="group" aria-label={heading}>
            {children}
          </div>
        );
      };
    if (source.includes('CommandItem'))
      return function CommandItem({
        children,
        onSelect,
      }: {
        children: React.ReactNode;
        onSelect: () => void;
      }) {
        return (
          <button type="button" onClick={onSelect}>
            {children}
          </button>
        );
      };
    return ({ children }: { children: React.ReactNode }) => <div>{children}</div>;
  },
}));
vi.mock('@/components/ui/command', () => ({}));
vi.mock('next-auth/react', () => ({ useSession: () => ({ data: mocks.session }) }));
vi.mock('@/lib/auth/sign-out', () => ({ signOutEverything: mocks.signOut }));
vi.mock('sonner', () => ({ toast: { error: mocks.toastError } }));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push }),
  usePathname: () => '/dashboard',
}));
vi.mock('@/components/theme-provider', () => ({
  useTheme: () => ({ theme: 'light', setTheme: vi.fn() }),
}));
vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({
    organizationId: 'org-1',
    vertical: mocks.vertical,
    enabledModules: mocks.enabledModules,
  }),
}));
vi.mock('./topbar-breadcrumbs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./topbar-breadcrumbs')>()),
  TopbarBreadcrumbs: () => null,
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({}),
    search: { global: { useQuery: mocks.searchQuery } },
    hotelProperty: {
      access: {
        propertiesByCapability: {
          useQuery: () => ({ data: undefined, refetch: vi.fn() }),
        },
      },
    },
    pharmacyAccess: {
      navigation: {
        useQuery: () => ({
          data: {
            userId: mocks.pharmacyAccessUserId,
            organizationId: 'org-1',
            capabilities: mocks.pharmacyCapabilities,
          },
        }),
      },
    },
    pharmacySafety: {
      access: { useQuery: () => ({ data: { allowed: mocks.safetyAllowed } }) },
    },
    pharmacySop: {
      access: { useQuery: () => ({ data: { canComplete: mocks.sopAllowed } }) },
    },
    team: {
      getNotifications: { useQuery: () => ({ data: [] }) },
      markNotificationRead: { useMutation: () => ({ mutate: vi.fn() }) },
      markAllNotificationsRead: { useMutation: () => ({ mutate: vi.fn() }) },
    },
    restaurantNotifications: {
      list: { useQuery: () => ({ data: { items: [] } }) },
      markRead: { useMutation: () => ({ mutate: vi.fn() }) },
      markAllRead: { useMutation: () => ({ mutate: vi.fn() }) },
    },
  },
}));

import { AccountMenu, Topbar } from './topbar';

const SEARCH_MODULES = ['projects', 'clients', 'notes', 'hr'];
const GROUPS = ['Projects', 'Tasks', 'Clients', 'Notes', 'Team'];
const cachedResults = {
  projects: [{ id: 'p1', name: 'Matching project', type: 'INTERNAL', client: null }],
  tasks: [
    {
      id: 't1',
      title: 'Matching task',
      column: { board: { project: { id: 'p1', name: 'Matching project' } } },
    },
  ],
  clients: [{ id: 'c1', name: 'Matching client', industry: null }],
  notes: [{ id: 'n1', title: 'Matching note', visibility: 'TEAM' }],
  team: [{ id: 'u1', name: 'Matching colleague', title: null }],
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  mocks.vertical = 'AGENCY';
  mocks.enabledModules = [...SEARCH_MODULES];
  mocks.session.user.role = 'EMPLOYEE';
  mocks.pharmacyCapabilities = [];
  mocks.pharmacyAccessUserId = 'user-1';
  mocks.safetyAllowed = false;
  mocks.sopAllowed = false;
  // Return cache data even for a disabled query, as React Query can do.
  mocks.searchQuery.mockReturnValue({ data: cachedResults, isLoading: false });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

function search() {
  fireEvent.click(
    screen.getByRole('button', {
      name: mocks.vertical === 'PHARMACY' ? 'Search the pharmacy' : 'Search company hub',
    })
  );
  fireEvent.change(screen.getByRole('textbox', { name: 'Search records' }), {
    target: { value: 'Matching' },
  });
  act(() => vi.advanceTimersByTime(100));
}

function expectSearchGroups(groups: string[]) {
  expect(mocks.searchQuery).toHaveBeenLastCalledWith(
    { query: 'Matching' },
    { enabled: groups.length > 0, staleTime: 30_000 }
  );
  for (const group of GROUPS) {
    if (groups.includes(group)) {
      expect(screen.getByRole('group', { name: group })).toBeInTheDocument();
    } else {
      expect(screen.queryByRole('group', { name: group })).toBeNull();
    }
  }
  if (groups.length === 0) expect(screen.getByText(/No results for/)).toBeInTheDocument();
}

function openNavigation() {
  fireEvent.keyDown(document, { key: 'k', ctrlKey: true });
  return within(screen.getByRole('group', { name: 'Navigation' }));
}

describe('command palette navigation access', () => {
  // ByRole matches string names exactly; its options do not include `exact`.
  it('opens pharmacy commands with Ctrl+K and excludes incompatible and unlicensed modules', () => {
    mocks.vertical = 'PHARMACY';
    mocks.session.user.role = 'ADMIN';
    mocks.pharmacyCapabilities = ['pharmacy:counter'];
    mocks.enabledModules = [
      'pharmacy-core',
      'pharmacy-counter',
      'projects',
      'clients',
      'finance',
      'hotel-core',
    ];
    render(<Topbar />);
    const nav = openNavigation();

    for (const label of [
      'Dashboard',
      'Counter',
      'Medicine catalog',
      'Settings',
      'Projects',
      'Clients',
      'Workspace finance',
    ]) {
      expect(nav.getByRole('button', { name: label })).toBeInTheDocument();
    }
    for (const label of [
      'Import',
      'Finance',
      'HR',
      'HR & Leave',
      'Insights',
      'Property',
      'Rooms',
      'Meal plans',
      'Notes',
      'Procedures',
      'Prescriptions',
    ]) {
      expect(nav.queryByRole('button', { name: label })).toBeNull();
    }
    fireEvent.click(nav.getByRole('button', { name: 'Counter' }));
    expect(mocks.push).toHaveBeenCalledWith('/pharmacy/counter');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('requires server capabilities for licensed pharmacy commands and updates when grants change', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = [
      'pharmacy-core',
      'pharmacy-counter',
      'pharmacy-procurement',
      'pharmacy-dispensing',
      'pharmacy-reports',
      'pharmacy-safety',
    ];
    const view = render(<Topbar />);
    const nav = openNavigation();
    const restricted = [
      'Counter',
      'Purchasing',
      'Prescriptions',
      'Pharmacist queue',
      'Substitution',
      'Reports & Insights',
      'Controlled register',
      'Procedures',
    ];
    for (const label of restricted) {
      expect(nav.queryByRole('button', { name: label })).toBeNull();
    }
    for (const label of ['Medicine catalog', 'Day close', 'Regulatory profile', 'Organization']) {
      expect(nav.queryByRole('button', { name: label })).toBeNull();
    }
    mocks.pharmacyCapabilities = [
      'pharmacy:counter',
      'pharmacy:procurement',
      'pharmacy:prescriptions',
      'pharmacy:dispense',
      'reports:operational',
    ];
    mocks.safetyAllowed = true;
    mocks.sopAllowed = true;
    view.rerender(<Topbar />);
    for (const label of restricted) {
      expect(nav.getByRole('button', { name: label })).toBeInTheDocument();
    }

    mocks.enabledModules = ['pharmacy-core', 'pharmacy-counter'];
    view.rerender(<Topbar />);
    for (const label of restricted) {
      if (label === 'Counter') {
        expect(nav.getByRole('button', { name: label })).toBeInTheDocument();
        continue;
      }
      expect(nav.queryByRole('button', { name: label })).toBeNull();
    }
  });

  it('hides Counter from Procurement and reacts to server counter access being granted or revoked', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['pharmacy-core', 'pharmacy-counter', 'pharmacy-procurement'];
    mocks.pharmacyCapabilities = ['pharmacy:procurement'];
    const view = render(<Topbar />);
    const nav = openNavigation();
    expect(nav.getByRole('button', { name: 'Purchasing' })).toBeInTheDocument();
    expect(nav.queryByRole('button', { name: 'Counter' })).toBeNull();

    mocks.pharmacyCapabilities.push('pharmacy:counter');
    view.rerender(<Topbar />);
    expect(nav.getByRole('button', { name: 'Counter' })).toBeInTheDocument();

    mocks.pharmacyAccessUserId = 'another-member';
    view.rerender(<Topbar />);
    expect(nav.queryByRole('button', { name: 'Counter' })).toBeNull();

    mocks.pharmacyAccessUserId = 'user-1';
    mocks.pharmacyCapabilities = ['pharmacy:procurement'];
    view.rerender(<Topbar />);
    expect(nav.queryByRole('button', { name: 'Counter' })).toBeNull();
  });

  it('rejects pharmacy navigation capabilities cached for a different member', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['pharmacy-core', 'pharmacy-procurement'];
    mocks.pharmacyCapabilities = ['pharmacy:procurement'];
    mocks.pharmacyAccessUserId = 'another-member';
    render(<Topbar />);
    const nav = openNavigation();
    expect(nav.queryByRole('button', { name: 'Purchasing' })).toBeNull();
  });

  it('keeps licensed shared modules and applies role restrictions to their commands', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['hr', 'notes', 'audit'];
    const view = render(<Topbar />);
    const nav = openNavigation();
    expect(nav.getByRole('button', { name: 'Notes' })).toBeInTheDocument();
    expect(nav.getByRole('button', { name: 'Team' })).toBeInTheDocument();
    expect(nav.queryByRole('button', { name: 'HR' })).toBeNull();
    expect(nav.queryByRole('button', { name: 'Audit Log' })).toBeNull();

    mocks.session.user.role = 'HR';
    view.rerender(<Topbar />);
    expect(nav.getByRole('button', { name: 'HR' })).toBeInTheDocument();
    expect(nav.queryByRole('button', { name: 'Audit log: who did what' })).toBeNull();

    mocks.session.user.role = 'ADMIN';
    view.rerender(<Topbar />);
    expect(nav.getByRole('button', { name: 'Audit log: who did what' })).toBeInTheDocument();
    mocks.enabledModules = [];
    view.rerender(<Topbar />);
    for (const label of ['Notes', 'HR']) {
      expect(nav.queryByRole('button', { name: label })).toBeNull();
    }
    // DEV-913: the audit log is part of every pharmacy workspace, licensed or not.
    expect(nav.getByRole('button', { name: 'Audit log: who did what' })).toBeInTheDocument();
  });

  it('still licenses the audit log outside a pharmacy (DEV-913)', () => {
    mocks.vertical = 'AGENCY';
    mocks.enabledModules = ['audit'];
    mocks.session.user.role = 'ADMIN';
    const view = render(<Topbar />);
    const nav = openNavigation();
    expect(nav.getByRole('button', { name: 'Audit Log' })).toBeInTheDocument();
    mocks.enabledModules = [];
    view.rerender(<Topbar />);
    expect(nav.queryByRole('button', { name: 'Audit Log' })).toBeNull();
    expect(nav.queryByRole('button', { name: 'Audit log: who did what' })).toBeNull();
  });
});

describe('command palette category search licensing', () => {
  it.each([
    { module: 'projects', groups: ['Projects', 'Tasks'] },
    { module: 'clients', groups: ['Clients'] },
    { module: 'notes', groups: ['Notes'] },
    { module: 'hr', groups: ['Team'] },
  ])('keeps $module search available to a partially licensed agency', ({ module, groups }) => {
    mocks.enabledModules = [module];
    render(<Topbar />);
    search();
    expectSearchGroups(groups);
  });

  it('includes licensed business records in pharmacy search', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['hr', 'projects', 'clients'];
    render(<Topbar />);
    search();
    expectSearchGroups(['Projects', 'Tasks', 'Clients', 'Team']);
    fireEvent.click(screen.getByRole('button', { name: 'Matching colleague' }));
    expect(mocks.push).toHaveBeenCalledWith('/team/u1');
  });

  it.each([...ALL_VERTICALS.filter((vertical) => vertical !== 'AGENCY'), undefined])(
    'allows all licensed shared groups for %s',
    (vertical) => {
      mocks.vertical = vertical;
      render(<Topbar />);
      search();
      expectSearchGroups(GROUPS);
    }
  );

  it.each([
    { vertical: 'AGENCY', modules: [] },
    { vertical: 'AGENCY', modules: ['dashboard'] },
    { vertical: 'PHARMACY', modules: ['pharmacy-core'] },
    { vertical: undefined, modules: [] },
  ])(
    'does not request records when $vertical has no licensed compatible groups: $modules',
    ({ vertical, modules }) => {
      mocks.vertical = vertical;
      mocks.enabledModules = modules;
      render(<Topbar />);
      search();
      expectSearchGroups([]);
      expect(mocks.searchQuery.mock.calls.every(([, options]) => !options.enabled)).toBe(true);
    }
  );

  it('keeps all five groups and selection available for a fully licensed agency', () => {
    render(<Topbar />);
    expect(mocks.searchQuery).toHaveBeenLastCalledWith(
      { query: '' },
      { enabled: false, staleTime: 30_000 }
    );
    search();
    expectSearchGroups(GROUPS);
    fireEvent.click(
      within(screen.getByRole('group', { name: 'Tasks' })).getByRole('button', {
        name: /Matching task/,
      })
    );
    expect(mocks.push).toHaveBeenCalledWith('/projects/p1');
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  it('hides revoked cached groups immediately while retaining permitted search', () => {
    mocks.searchQuery.mockReturnValue({
      data: {
        ...cachedResults,
        projects: [
          { ...cachedResults.projects[0], client: { id: 'c1', name: 'Cached client label' } },
        ],
      },
      isLoading: false,
    });
    const view = render(<Topbar />);
    search();
    expectSearchGroups(GROUPS);
    expect(screen.getByText('Cached client label')).toBeInTheDocument();
    mocks.enabledModules = ['projects'];
    view.rerender(<Topbar />);
    expectSearchGroups(['Projects', 'Tasks']);
    expect(screen.queryByText('Cached client label')).toBeNull();
    mocks.enabledModules = [];
    view.rerender(<Topbar />);
    expectSearchGroups([]);
  });

  it('hides cached groups when switching to a workspace without their licenses', () => {
    const view = render(<Topbar />);
    search();
    expectSearchGroups(GROUPS);
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['notes', 'hr'];
    view.rerender(<Topbar />);
    expectSearchGroups(['Notes', 'Team']);
  });

  it('does not show a loading state when no category can be requested', () => {
    mocks.vertical = 'PHARMACY';
    mocks.enabledModules = ['pharmacy-core'];
    mocks.searchQuery.mockReturnValue({ data: cachedResults, isLoading: true });
    render(<Topbar />);
    search();
    expectSearchGroups([]);
    expect(screen.queryByText('Searching…')).toBeNull();
  });

  it('shows the loading state for a permitted partial search', () => {
    mocks.enabledModules = ['projects'];
    mocks.searchQuery.mockReturnValue({ data: undefined, isLoading: true });
    render(<Topbar />);
    search();
    expect(mocks.searchQuery).toHaveBeenLastCalledWith(
      { query: 'Matching' },
      { enabled: true, staleTime: 30_000 }
    );
    expect(screen.getByText('Searching…')).toBeInTheDocument();
  });
});

it.each([
  ['ADMIN', 'Admin'],
  ['HR', 'Manager'],
  ['EMPLOYEE', 'Staff'],
])('identifies the pharmacy workspace role %s explicitly in the header', (role, label) => {
  mocks.vertical = 'PHARMACY';
  mocks.session.user.role = role;
  render(<Topbar />);
  expect(screen.getByText(`Workspace role: ${label}`)).toBeVisible();
  expect(screen.queryByText('An unrelated job title')).not.toBeInTheDocument();
});

it('does not invent a workspace role for an unrecognized session role', () => {
  mocks.session.user.role = 'UNRECOGNIZED';
  render(<Topbar />);
  expect(screen.getByText('Workspace member')).toBeVisible();
  expect(screen.queryByText(/Workspace role:/)).not.toBeInTheDocument();
});

describe('account menu sign-out', () => {
  it.each(['Sign out', 'Switch organization'])(
    'announces %s once, prevents another session teardown and allows retry on failure',
    async (action) => {
      vi.useRealTimers();
      let rejectSignOut!: (error: Error) => void;
      mocks.signOut.mockReturnValueOnce(
        new Promise<void>((_, reject) => {
          rejectSignOut = reject;
        })
      );
      render(<AccountMenu />);
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      const trigger = screen.getByRole('button', { name: /Open account menu/ });
      fireEvent.click(trigger);
      const menu = within(await screen.findByRole('menu'));
      const choice = menu.getByRole('menuitem', { name: action });
      const other = menu.getByRole('menuitem', {
        name: action === 'Sign out' ? 'Switch organization' : 'Sign out',
      });
      act(() => {
        fireEvent.click(choice);
        fireEvent.click(other);
      });
      expect(mocks.signOut.mock.calls).toEqual([action === 'Sign out' ? [] : ['/login']]);
      expect(trigger).toBeDisabled();
      expect(screen.getByRole('status')).toHaveTextContent('Signing out…');
      await act(async () => rejectSignOut(new Error('private failure detail')));
      expect(mocks.toastError).toHaveBeenCalledWith('Could not sign out. Try again.');
      expect(trigger).toBeEnabled();
      expect(screen.queryByRole('status')).not.toBeInTheDocument();
      fireEvent.click(trigger);
      fireEvent.click(await screen.findByRole('menuitem', { name: action }));
      expect(mocks.signOut).toHaveBeenCalledTimes(2);
      expect(trigger).toBeDisabled();
    }
  );
});

// DEV-957 phase 2 (shared till): a page opened with no connection still carries the last
// session, so neither the workspace bar nor the account menu presents that person.
describe('workspace bar and account menu with the browser offline', () => {
  afterEach(() => vi.restoreAllMocks());

  function openAccountMenu(name: string) {
    const trigger = screen.getByRole('button', { name });
    fireEvent.click(trigger);
    return screen.findByRole('menu');
  }

  it('names nobody offline: workspace bar, account button and menu', async () => {
    vi.useRealTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(false);
    const { container } = render(<Topbar />);
    const header = screen.getByRole('banner');
    expect(within(header).getByText('Offline')).toBeInTheDocument();
    expect(within(header).getByText('Sign-in not checked')).toBeInTheDocument();
    expect(header).not.toHaveTextContent('Test member');
    expect(header).not.toHaveTextContent('TM');
    const menu = await openAccountMenu('Open account menu');
    expect(menu).toHaveTextContent(
      'Offline: who is signed in is checked again when the connection returns.'
    );
    expect(menu).not.toHaveTextContent('Test member');
    expect(menu).not.toHaveTextContent('member@example.test');
    expect(menu).not.toHaveTextContent('Workspace role');
    expect(container.querySelector('img')).toBeNull();
  });

  it('names the signed-in member online, as before', async () => {
    vi.useRealTimers();
    vi.spyOn(navigator, 'onLine', 'get').mockReturnValue(true);
    render(<Topbar />);
    expect(within(screen.getByRole('banner')).getByText('Test member')).toBeInTheDocument();
    const menu = await openAccountMenu('Open account menu for Test member');
    expect(menu).toHaveTextContent('member@example.test');
  });
});
