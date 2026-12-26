import { fireEvent, render, screen, within } from '@testing-library/react';
import { pharmacyDashboardDefault } from '@/lib/pharmacy/dashboard';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn() }),
  usePathname: () => '/dashboard',
  useSearchParams: () => new URLSearchParams(state.search),
}));

const query = (data: unknown, overrides: Record<string, unknown> = {}) => ({
  data,
  error: null,
  isLoading: false,
  refetch: vi.fn(),
  ...overrides,
});

const state = vi.hoisted(() => ({
  search: '',
  tradeToday: '2026-10-31',
  comparisonInput: undefined as unknown,
  tradeInputs: [] as unknown[],
  tradeError: null as { message: string; data: { code: string } } | null,
  lastImportedDay: null as string | null,
  sources: null as unknown,
  branches: undefined as unknown,
  loadingSeries: false,
  cashRefundTotalsOnly: false,
  series: [] as {
    date: string;
    salesMinor: number;
    marginMinor: number;
    refundsMinor: number;
    cashVarianceMinor: number;
    closedBranches?: number;
    shortBranches: string[];
    overBranches: string[];
  }[],
  compare: [] as {
    branchId: string;
    branchName: string;
    salesMinor: number;
    marginMinor: number;
    expiryAtRiskMinor: number;
    lostDemandEstimateMinor: number;
    khataAgingMinor: number;
  }[],
  catalog: undefined as unknown,
  command: undefined as unknown,
  expiry: undefined as { label: string; value: number }[] | undefined,
  approvals: [] as { label: string; value: number; period: string; href: string; group: string }[],
  commandInput: undefined as unknown,
  commandCalls: [] as unknown[],
  zone: 'UTC',
  preferences: undefined as unknown,
  enabledModules: [] as string[],
}));

/** Every Pharmacy Reports hook the dashboard mounts, so a test can prove none was. */
const mounted = vi.hoisted(() => {
  const hooks: string[] = [];
  const record = <T,>(hook: string, value: T): T => {
    hooks.push(hook);
    return value;
  };
  return { hooks, record };
});

vi.mock('@/components/entitlements-provider', () => ({
  useEntitlements: () => ({
    organizationId: 'org',
    timeZone: state.zone,
    enabledModules: state.enabledModules,
  }),
}));
vi.mock('@/lib/trpc', () => ({
  trpc: {
    useUtils: () => ({ pharmacyReports: { getPreferences: { setData: vi.fn() } } }),
    pharmacyReports: {
      dashboardTrade: {
        useQuery: (input: unknown, options?: { enabled?: boolean }) => {
          if (options?.enabled !== false) state.tradeInputs.push(input);
          return query(
            state.loadingSeries || state.tradeError?.data.code === 'PRECONDITION_FAILED'
              ? undefined
              : {
                  today: state.tradeToday,
                  points: state.series,
                  cashRefundTotalsOnly: state.cashRefundTotalsOnly,
                  closedDays: 2,
                  total: state.series.at(-1),
                  rows: state.compare,
                  currentPositionAvailable: !state.search.includes('last-month'),
                  lastImportedDay: state.lastImportedDay,
                  sources: state.sources,
                },
            { error: state.tradeError }
          );
        },
      },
      branchComparison: {
        useQuery: (input: unknown) => {
          state.comparisonInput = input;
          return query({ rows: state.compare });
        },
      },
      ownerWatch: {
        useQuery: ({ section }: { section: string }) =>
          query(section === 'approvals' ? state.approvals : []),
      },
      ownerTrading: {
        useQuery: ({ section }: { section: string }) =>
          section === 'expiry' ? query(state.expiry) : query(undefined, { isLoading: true }),
      },
      branches: { useQuery: () => mounted.record('branches', state.branches) },
      catalog: { useQuery: () => mounted.record('catalog', state.catalog) },
      getPreferences: { useQuery: () => mounted.record('getPreferences', state.preferences) },
      updatePreferences: {
        useMutation: () =>
          mounted.record('updatePreferences', {
            mutateAsync: vi.fn(),
            isPending: false,
            error: null,
          }),
      },
      commandCentre: {
        useQuery: (input: unknown) => {
          state.commandInput = input;
          state.commandCalls.push(input);
          return mounted.record('commandCentre', state.command);
        },
      },
    },
  },
}));

import { PharmacyDashboardContent } from './pharmacy-dashboard-content';

const CATALOG_METRICS = [
  {
    key: 'openStockSignals',
    label: 'Open stock signals',
    source: 'ledger',
    permission: 'reports:operational',
    drillThrough: null,
  },
  {
    key: 'recommendedOrders',
    label: 'Recommended orders',
    source: 'ledger',
    permission: 'reports:operational',
    drillThrough: null,
  },
];

/** The pharmacy e2e package: every counter module, but not Pharmacy Reports. */
const WITHOUT_REPORTS = [
  'pharmacy-core',
  'pharmacy-counter',
  'pharmacy-inventory',
  'pharmacy-dispensing',
  'pharmacy-safety',
];
const REPORT_HOOKS = [
  'branches',
  'catalog',
  'getPreferences',
  'updatePreferences',
  'commandCentre',
];

beforeEach(() => {
  state.search = '';
  state.tradeInputs = [];
  state.tradeError = null;
  state.lastImportedDay = null;
  state.sources = null;
  state.loadingSeries = false;
  state.cashRefundTotalsOnly = false;
  state.expiry = undefined;
  state.approvals = [];
  state.enabledModules = [...WITHOUT_REPORTS, 'pharmacy-reports'];
  mounted.hooks.length = 0;
  state.branches = query({ branches: [{ id: 'b1', name: 'Main' }] });
  state.catalog = query({
    metrics: CATALOG_METRICS,
    reports: [],
    permissions: { operational: true, financial: false },
  });
  state.preferences = query(undefined);
  state.command = query({
    freshness: { asOf: '2026-09-04T10:00:00Z', source: 'transactional pharmacy ledgers' },
    permissions: { operational: true, financial: false },
    metrics: {},
  });
});

describe('PharmacyDashboardContent states', () => {
  it('fails financial widgets closed while keeping operational widgets usable', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getAllByText('Restricted').length).toBeGreaterThan(0);
    expect(screen.getAllByText(/Financial reports access is required/i).length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Stock actions' })).toBeVisible();
    expect(screen.queryByText(/\b0\.00\b/)).not.toBeInTheDocument();
  });

  it('exposes the owner overview as a navigable business dashboard region', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(
      within(screen.getByRole('region', { name: 'Business dashboard' })).getByRole('heading', {
        name: 'Trading today',
      })
    ).toBeVisible();
  });

  it('explains how a reader with no admitted branch can get access', () => {
    state.branches = query({ branches: [], unassigned: true });
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(
      screen.getByText('You are not assigned to a branch yet. Ask the owner to add you.')
    ).toBeVisible();
    expect(screen.queryByRole('region', { name: 'Business dashboard' })).not.toBeInTheDocument();
  });
  it('reserves chart height while trading figures load', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByText('Loading trading today…')).toHaveClass('min-h-56');
  });
  it('shows an approval headline equal to precisely its linked authorized queues', () => {
    state.approvals = [
      {
        label: 'Purchase orders',
        value: 3,
        group: 'approval',
        period: 'Submitted',
        href: '/pharmacy/purchasing/orders',
      },
      {
        label: 'Stock counts',
        value: 4,
        group: 'approval',
        period: 'Current',
        href: '/pharmacy/inventory',
      },
    ];
    render(<PharmacyDashboardContent role="ADMIN" />);
    const summary = screen.getByText('Approvals waiting').closest('summary')!;
    expect(summary).toHaveTextContent('Approvals waiting7');
    expect(summary).toHaveTextContent(
      'Not included: returns waiting to be checked and unidentified returns.'
    );
    summary.click();
    expect(screen.getByRole('link', { name: /Purchase orders/ })).toHaveAttribute(
      'href',
      '/pharmacy/purchasing/orders'
    );
    expect(
      screen.queryByRole('link', { name: /Supplier submission approvals/ })
    ).not.toBeInTheDocument();
  });
  it('omits the money and cost tiles when only operational reports are granted', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.queryByRole('heading', { name: "Today's trade" })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name: 'Expiry exposure' })).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Trading today' })).toBeVisible();
  });

  it('shows loading, not a financial restriction, while the command query is still pending', () => {
    // The command query is disabled until branches load: no data, no error. That
    // is loading, not a denial — the owner must never be told they lack
    // reports:financial before the query has even run.
    state.command = query(undefined, { isLoading: false });
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.queryByText('Restricted')).not.toBeInTheDocument();
    expect(screen.queryByText(/Financial reports access is required/i)).not.toBeInTheDocument();
    expect(screen.getAllByRole('status', { name: /^Loading /i }).length).toBeGreaterThan(0);
  });

  it('shows a loading command centre while branches are still loading', () => {
    state.branches = query(undefined, { isLoading: true });
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByLabelText('Loading command centre')).toBeInTheDocument();
    // The branch-comparison count must not claim zero branches before they load.
    expect(screen.queryByText('Restricted')).not.toBeInTheDocument();
  });

  it('renders catalog metric labels rather than the raw metric keys', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByText('Open stock signals')).toBeInTheDocument();
    expect(screen.getByText('Recommended orders')).toBeInTheDocument();
    expect(screen.queryByText('openStockSignals')).not.toBeInTheDocument();
  });

  it('waits for the catalog before printing a metric key, showing loading meanwhile', () => {
    state.catalog = query(undefined, { isLoading: true });
    render(<PharmacyDashboardContent role="ADMIN" />);
    // No raw metric key leaks while the labels are still in flight.
    expect(screen.queryByText('openStockSignals')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Stock actions' })).toBeVisible();
    expect(screen.getAllByRole('status', { name: /^Loading /i }).length).toBeGreaterThan(0);
  });

  it('shows a refused branch read as restricted, with no Retry (DEV-95)', () => {
    state.branches = query(undefined, { error: { data: { code: 'FORBIDDEN' } } });
    // The command query stays disabled until branches load.
    state.command = query(undefined);
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.queryByText('Branches could not be loaded.')).not.toBeInTheDocument();
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Retry' })).not.toBeInTheDocument();
    expect(screen.getByText('Branch reports are outside your access.')).toBeInTheDocument();
    expect(screen.getByText('Restricted')).toBeInTheDocument();
  });

  it('still offers Retry when the branch read fails for another reason', () => {
    state.branches = query(undefined, { error: { data: { code: 'INTERNAL_SERVER_ERROR' } } });
    // The command query stays disabled until branches load.
    state.command = query(undefined);
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByText('Branches could not be loaded.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Retry' })).toBeInTheDocument();
  });

  it('reads the command centre when Pharmacy Reports is licensed', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(mounted.hooks).toEqual(expect.arrayContaining(REPORT_HOOKS));
    expect(screen.getByRole('button', { name: 'Edit dashboard' })).toBeVisible();
    expect(screen.queryByText('Reports are not part of your package')).not.toBeInTheDocument();
  });

  it('asks Pharmacy Reports nothing without the module and says it is not in the package', () => {
    state.enabledModules = WITHOUT_REPORTS;
    render(<PharmacyDashboardContent role="ADMIN" />);
    // No report hook is even mounted, so nothing can be requested and refused with a 403.
    expect(mounted.hooks).toEqual([]);
    expect(screen.getByRole('heading', { level: 1, name: 'Owner command centre' })).toBeVisible();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Reports are not part of your package' })
    ).toBeVisible();
    expect(screen.getByText('Not in package')).toBeVisible();
    expect(screen.getByRole('status')).toHaveTextContent(
      'The command centre is built from Pharmacy Reports, which your organization’s package does not include.'
    );
    expect(screen.getByRole('link', { name: 'Review license and modules' })).toHaveAttribute(
      'href',
      '/organization'
    );
    expect(screen.queryByRole('button', { name: 'Edit dashboard' })).not.toBeInTheDocument();
    expect(screen.queryByText('Restricted')).not.toBeInTheDocument();
  });

  it('points a member to an administrator rather than to organization settings', () => {
    state.enabledModules = WITHOUT_REPORTS;
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(mounted.hooks).toEqual([]);
    expect(
      screen.getByText('An organization administrator can add Pharmacy Reports to the package.')
    ).toBeVisible();
    expect(
      screen.queryByRole('link', { name: 'Review license and modules' })
    ).not.toBeInTheDocument();
  });
  it('gives a cashier a pharmacy home with no owner title, editor or report read (DEV-602)', () => {
    render(<PharmacyDashboardContent role="EMPLOYEE" reportAccess={false} />);
    expect(mounted.hooks).toEqual([]);
    expect(screen.queryByText('Owner command centre')).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { level: 1, name: 'Pharmacy home' })).toBeVisible();
    expect(
      screen.getByRole('heading', { level: 2, name: 'Owner reports are outside your access' })
    ).toBeVisible();
    expect(screen.queryByRole('button', { name: 'Edit dashboard' })).not.toBeInTheDocument();
    expect(screen.queryByText('Branches could not be loaded.')).not.toBeInTheDocument();
    // Plain language, never the raw permission key.
    expect(screen.getByRole('status')).toHaveTextContent(
      'Operational reports access is required for the command centre.'
    );
    expect(screen.queryByText(/reports:operational/)).not.toBeInTheDocument();
    // DEV-594's advice card lives only inside the owner command centre.
    expect(screen.queryByRole('heading', { name: 'AI advice' })).not.toBeInTheDocument();
  });

  it('keeps the command centre and its editor for a member with report access', () => {
    render(<PharmacyDashboardContent role="ADMIN" reportAccess />);
    expect(mounted.hooks).toEqual(expect.arrayContaining(REPORT_HOOKS));
    expect(screen.getByRole('heading', { level: 1, name: 'Owner command centre' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit dashboard' })).toBeVisible();
  });

  it('offers no layout editor once the report reads are refused (DEV-602)', () => {
    state.branches = query(undefined, { error: { data: { code: 'FORBIDDEN' } } });
    state.preferences = query(undefined, { error: { data: { code: 'FORBIDDEN' } } });
    state.command = query(undefined);
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.queryByRole('button', { name: 'Edit dashboard' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save dashboard' })).not.toBeInTheDocument();
  });

  it('labels cards and sources in plain language, never as tables or permission keys (DEV-594)', () => {
    state.catalog = query({
      metrics: [
        {
          ...CATALOG_METRICS[0],
          source: 'pharmacy_stock_signals',
        },
        {
          ...CATALOG_METRICS[1],
          source: 'pharmacy_stock_signals + pharmacy_stock_signal_actions',
        },
      ],
      reports: [],
      permissions: { operational: true, financial: false, owner: true },
    });
    state.command = query({
      freshness: { asOf: '2026-09-04T10:00:00Z', source: 'transactional pharmacy ledgers' },
      permissions: { operational: true, financial: false },
      metrics: { openStockSignals: 3, recommendedOrders: 1 },
    });
    const { container } = render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByText('Based on stock alerts and linked requisitions')).toBeVisible();
    expect(screen.getAllByText('Operational reports').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Financial reports').length).toBeGreaterThan(0);
    expect(container.textContent).not.toMatch(/pharmacy_[a-z_]+/);
    expect(container.textContent).not.toMatch(/reports:(operational|financial)/);
  });

  it('says operational report access is required in words when branches are refused', () => {
    state.branches = query(undefined, { error: { data: { code: 'FORBIDDEN' } } });
    state.command = query(undefined);
    const { container } = render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.getByText(/Operational reports access is required/)).toBeVisible();
    expect(container.textContent).not.toMatch(/reports:operational/);
  });

  it('gives the owner one entry point to reorder, expiry and growth advice (DEV-594)', () => {
    state.enabledModules = [...WITHOUT_REPORTS, 'pharmacy-reports', 'pharmacy-crm'];
    state.catalog = query({
      metrics: CATALOG_METRICS,
      reports: [],
      permissions: { operational: true, financial: true, owner: true },
    });
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByRole('heading', { level: 2, name: 'AI advice' })).toBeVisible();
    expect(screen.getByRole('link', { name: /Reorder advice/ })).toHaveAttribute(
      'href',
      '/pharmacy/reports/replenishment'
    );
    expect(screen.getByRole('link', { name: /Expiry advice/ })).toHaveAttribute(
      'href',
      '/pharmacy/reports/operations#expiry-advisor'
    );
    expect(screen.getByRole('link', { name: /Growth/ })).toHaveAttribute(
      'href',
      '/pharmacy/marketing'
    );
  });

  it('offers a member only the advice their access admits (DEV-594)', () => {
    state.enabledModules = [...WITHOUT_REPORTS, 'pharmacy-reports', 'pharmacy-crm'];
    state.catalog = query({
      metrics: CATALOG_METRICS,
      reports: [],
      permissions: { operational: true, financial: false, owner: false },
    });
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.getByRole('link', { name: /Reorder advice/ })).toBeVisible();
    expect(screen.queryByRole('link', { name: /Expiry advice/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Growth/ })).not.toBeInTheDocument();
  });

  it('offers no advice links when report branches are refused', () => {
    state.branches = query(undefined, { error: { data: { code: 'FORBIDDEN' } } });
    state.command = query(undefined);
    render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.queryByRole('heading', { name: 'AI advice' })).not.toBeInTheDocument();
  });

  // DEV-729: a stock figure nobody has worked out must never read as "all fine".
  const stockWidget = (container: HTMLElement) =>
    within(container.querySelector<HTMLElement>('[data-widget="stock"]')!);
  const withStockMetrics = (metrics: Record<string, number | null>) => {
    state.command = query({
      freshness: { asOf: '2026-09-04T10:00:00Z', source: 'transactional pharmacy ledgers' },
      permissions: { operational: true, financial: false },
      metrics,
    });
  };

  it('says stock signals are not calculated yet instead of showing 0 (DEV-729)', () => {
    withStockMetrics({ openStockSignals: null, recommendedOrders: null });
    const { container } = render(<PharmacyDashboardContent role="ADMIN" />);
    const stock = stockWidget(container);
    expect(stock.getAllByText('Not calculated yet')).toHaveLength(2);
    expect(stock.queryByText('0')).not.toBeInTheDocument();
    expect(stock.queryByText('—')).not.toBeInTheDocument();
    expect(stock.getAllByText(/Refresh them in Inventory/)).toHaveLength(2);
  });

  it('shows a calculated zero as a zero (DEV-729)', () => {
    withStockMetrics({ openStockSignals: 0, recommendedOrders: 0 });
    const { container } = render(<PharmacyDashboardContent role="ADMIN" />);
    const stock = stockWidget(container);
    expect(stock.getAllByText('0')).toHaveLength(2);
    expect(stock.queryByText('Not calculated yet')).not.toBeInTheDocument();
  });

  it('offers one Draft POs per distributor entry to the reorder board (DEV-729)', () => {
    state.enabledModules = [...WITHOUT_REPORTS, 'pharmacy-reports', 'pharmacy-procurement'];
    const { container } = render(<PharmacyDashboardContent role="ADMIN" />);
    const links = screen.getAllByRole('link', { name: 'Draft POs per distributor' });
    expect(links).toHaveLength(1);
    expect(
      stockWidget(container).getByRole('link', { name: 'Draft POs per distributor' })
    ).toHaveAttribute('href', '/pharmacy/purchasing/reorder');
  });

  it('offers no Draft POs entry without the procurement module (DEV-729)', () => {
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(
      screen.queryByRole('link', { name: 'Draft POs per distributor' })
    ).not.toBeInTheDocument();
  });
});

it('requests the Karachi business date at 00:30', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  try {
    vi.setSystemTime(new Date('2026-11-02T00:30:00+05:00'));
    state.zone = 'Asia/Karachi';
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(state.commandInput).toMatchObject({ from: '2026-11-02', to: '2026-11-02' });
  } finally {
    state.zone = 'UTC';
    vi.useRealTimers();
  }
});

it('plots the report’s cumulative expiry values for the next 30, 60 and 90 days', () => {
  state.catalog = query({
    metrics: CATALOG_METRICS,
    currency: 'AED',
    permissions: { operational: true, financial: true },
  });
  state.expiry = [
    { label: '30 days', value: 1200 },
    { label: '60 days', value: 3400 },
    { label: '90 days', value: 5600 },
  ];
  state.command = query({
    freshness: { asOf: '2026-09-04T10:00:00Z', source: 'synthetic ledger' },
    permissions: { operational: true, financial: true },
    metrics: { expiryValueMinor30: 1200, expiryValueMinor60: 3400, expiryValueMinor90: 5600 },
  });
  render(<PharmacyDashboardContent role="EMPLOYEE" />);
  const table = screen.getByRole('table', { name: 'Stock expiring from today' });
  for (const [period, amount] of [
    ['30 days', 'AED 12.00'],
    ['60 days', 'AED 34.00'],
    ['90 days', 'AED 56.00'],
  ]) {
    expect(within(table).getByRole('row', { name: `${period} ${amount}` })).toBeInTheDocument();
  }
});

describe('owner chart dashboard', () => {
  beforeEach(() => {
    state.tradeToday = '2026-10-31';
    state.branches = query({
      owner: true,
      branches: [
        { id: 'b1', name: 'Main' },
        { id: 'b2', name: 'East' },
      ],
    });
    state.series = Array.from({ length: 30 }, (_, i) => ({
      date: '2026-10-' + String(i + 1).padStart(2, '0'),
      salesMinor: 10000 + i * 100,
      marginMinor: 2000,
      refundsMinor: 200,
      cashVarianceMinor: 0,
      shortBranches: [],
      overBranches: [],
    }));
    state.compare = ['Main', 'East'].map((name, i) => ({
      branchId: 'b' + (i + 1),
      branchName: name,
      salesMinor: 20000 / (i + 1),
      marginMinor: 1000,
      lostDemandEstimateMinor: 0,
      expiryAtRiskMinor: 0,
      khataAgingMinor: 0,
    }));
    state.catalog = query({
      permissions: { financial: true, owner: true },
      metrics: [],
      currency: 'PKR',
    });
    state.command = query({
      permissions: { financial: true },
      metrics: { salesMinor: 12900, marginMinor: 2000, refundsMinor: 200, cashVarianceMinor: 0 },
      freshness: { asOf: new Date().toISOString() },
    });
  });
  const show = () => render(<PharmacyDashboardContent role="ADMIN" organizationName="Crescent" />);
  it('selects a branch from the header and returns to all branches from its comparison row', () => {
    show();
    state.commandCalls.length = 0;
    fireEvent.click(screen.getByRole('button', { name: 'East' }));
    expect(screen.getByRole('heading', { name: 'Sales at East' })).toBeVisible();
    expect(state.commandCalls[0]).toMatchObject({ branchId: 'b2' });
    expect(state.commandCalls.at(-1)).not.toHaveProperty('branchId');
    fireEvent.click(screen.getByRole('button', { name: 'Compare East' }));
    expect(screen.getByRole('heading', { name: 'Sales at Crescent' })).toBeVisible();
    expect(state.commandInput).not.toHaveProperty('branchId');
  });
  it('shows every selected-period day and announces the focused day', () => {
    show();
    const chart = screen.getByRole('region', { name: 'Sales and margin by day' });
    const bars = within(chart).getAllByRole('button', { name: /sales Rs/ });
    expect(bars).toHaveLength(30);
    for (const bar of bars) {
      expect(bar.getAttribute('aria-label')?.startsWith(bar.textContent + ', ')).toBe(true);
    }
    expect(bars[0]).toHaveAccessibleName(/T 1, Thu 1 Oct 2026: sales Rs\s100, margin Rs\s20/);
    fireEvent.focus(bars[0]!);
    expect(within(chart).getByRole('status')).toHaveTextContent('Rs 100');
    expect(screen.getByRole('button', { name: 'Live' })).toHaveAttribute('aria-pressed', 'true');
  });
  it('uses the printed date once in the accessible name of a seven-day chart', () => {
    state.series = state.series.slice(0, 7);
    show();
    const chart = screen.getByRole('region', { name: 'Sales and margin by day' });
    const first = within(chart).getAllByRole('button')[0];
    expect(first).toHaveTextContent('Thu 1 Oct');
    expect(first).toHaveAccessibleName(/^Thu 1 Oct 2026: sales Rs\s100, margin Rs\s20$/);
  });
  it('reconciles fractional amounts on tiles, chart, and branch comparison without rounding to rupees', () => {
    Object.assign(state.series.at(-1)!, {
      salesMinor: 123449,
      marginMinor: 4075,
      refundsMinor: 1250,
      cashVarianceMinor: -51,
    });
    Object.assign(state.compare[0]!, { salesMinor: 123449, marginMinor: 4075 });
    show();
    for (const [label, amount] of [
      ['Sales today', 'Rs 1,234.49'],
      ['Margin today', 'Rs 40.75'],
      ['Refunds today', 'Rs 12.50'],
      ['Cash over or short', '−Rs 0.51'],
    ] as const) {
      expect(screen.getByText(label).nextElementSibling).toHaveTextContent(amount);
    }
    const chart = within(screen.getByRole('region', { name: 'Sales and margin by day' }));
    expect(chart.getByRole('status')).toHaveTextContent('Sales Rs 1,234.49');
    expect(chart.getByRole('status')).toHaveTextContent('Margin Rs 40.75');
    expect(chart.getAllByRole('button').at(-1)).toHaveAccessibleName(
      /sales Rs\s1,234\.49, margin Rs\s40\.75$/
    );
    const comparison = within(screen.getByRole('table', { name: 'Branches today' }));
    expect(comparison.getByRole('row', { name: /^Main / })).toHaveTextContent('Rs 1,234.49');
  });
  it('reports current business-day sales instead of ranking earlier days without sales', () => {
    state.tradeToday = '2026-10-30';
    state.series = state.series.map((point) => ({
      ...point,
      salesMinor: point.date === state.tradeToday ? 9400 : 0,
    }));
    show();
    const chart = screen.getByRole('region', { name: 'Sales and margin by day' });
    expect(chart).toHaveTextContent('Sales today total Rs 94. No earlier sales to compare.');
    expect(chart).not.toHaveTextContent('was the best day');
    expect(within(chart).getByRole('status')).toHaveTextContent('Today so far');
  });
  it('opens Live for today by default and asks the server for exactly that', () => {
    show();
    expect(
      within(screen.getByRole('group', { name: 'Sales view' })).getByRole('button', {
        name: 'Live',
      })
    ).toHaveAttribute('aria-pressed', 'true');
    expect(state.tradeInputs[0]).toEqual({ view: 'live', preset: 'today' });
    expect(screen.getByRole('link', { name: /^Sales today/ })).toBeVisible();
  });
  it('shows yesterday’s full-day sales comparison only for Live Today', () => {
    const page = show();
    const sales = () => screen.getByRole('link', { name: /^Sales today/ });
    expect(sales()).toHaveTextContent('Rs 128 all day yesterday');
    state.search = 'view=all-time&preset=today';
    page.rerender(<PharmacyDashboardContent role="ADMIN" />);
    expect(sales()).not.toHaveTextContent('all day yesterday');
  });
  it('totals every tile for the chosen period and keeps stock figures labelled as today', () => {
    state.search = 'view=live&preset=last-month';
    show();
    expect(state.tradeInputs[0]).toMatchObject({ view: 'live', preset: 'last-month' });
    const sales = screen.getByRole('link', { name: /^Sales Rs/ });
    expect(sales).toHaveTextContent('Rs 129');
    expect(screen.getByRole('link', { name: /Cash over or short/ })).toHaveTextContent(
      /2 of (28|29|30|31) days closed/
    );
    expect(screen.getAllByText('As of today · not part of the period').length).toBeGreaterThan(0);
    expect(screen.getByRole('heading', { name: 'Money owed' })).toBeVisible();
  });
  it('labels All-time sales with the import cut-over and shows where the total comes from', () => {
    state.search = 'view=all-time&preset=all';
    state.lastImportedDay = '2026-06-30';
    state.sources = {
      imported: { from: '2024-01-01', to: '2026-06-30', salesMinor: 500000, refundsMinor: 1000 },
      devFathom: { from: '2026-07-01', to: '2026-12-01', salesMinor: 250000, refundsMinor: 500 },
    };
    show();
    expect(
      screen.getByText('Includes sales imported from your previous system up to 30 Jun 2026.')
    ).toBeVisible();
    const sources = screen.getByRole('region', { name: 'Where these sales come from' });
    expect(within(sources).getByRole('row', { name: /Imported sales history/ })).toHaveTextContent(
      '1 Jan 2024 – 30 Jun 2026Rs 5,000Rs 10'
    );
    expect(within(sources).getByRole('row', { name: /Recorded in DevFathom/ })).toHaveTextContent(
      '1 Jul – 1 Dec 2026Rs 2,500Rs 5'
    );
    // Same tiles, same order as Live.
    expect(
      screen.getAllByRole('link', { name: /^(Sales|Margin|Cash over or short|Refunds)/ })
    ).toHaveLength(4);
  });
  it('omits the note when All-time has no imported history', () => {
    state.search = 'view=all-time&preset=all';
    show();
    expect(screen.queryByText(/imported|previous system|Abuzar/i)).toBeNull();
    expect(screen.queryByRole('region', { name: 'Where these sales come from' })).toBeNull();
  });
  it('keeps sales detail while presenting only scalar cash and refund amounts to Finance', () => {
    state.cashRefundTotalsOnly = true;
    state.branches = query({
      owner: false,
      administrator: true,
      branches: [{ id: 'b1', name: 'Main' }],
    });
    Object.assign(state.series.at(-1)!, { cashVarianceMinor: -50000, shortBranches: ['b1'] });
    show();
    expect(screen.getAllByText('Assigned branches')).toHaveLength(2);
    expect(screen.getByText('−Rs 500')).toBeVisible();
    expect(screen.getByText('Rs 2')).toBeVisible();
    expect(screen.queryByText(/Short at Main|Balanced at|days closed/)).toBeNull();
    expect(screen.queryByRole('link', { name: /^(Cash over or short|Refunds)/ })).toBeNull();
    expect(screen.getByRole('link', { name: /^Sales today/ })).toBeVisible();
  });

  it('hides previously loaded refunds and variance after a dashboard assignment refusal', () => {
    const page = show();
    const amounts = () => screen.queryAllByRole('link', { name: /^(Cash over or short|Refunds)/ });
    expect(amounts()).toHaveLength(2);
    state.tradeError = {
      message: 'Branch is outside your dashboard scope.',
      data: { code: 'FORBIDDEN' },
    };
    page.rerender(<PharmacyDashboardContent role="ADMIN" organizationName="Crescent" />);
    expect(amounts()).toHaveLength(0);
  });
  it('withholds employee refund totals while rechecking the live branch assignment', () => {
    state.branches = query({ branches: [{ id: 'b1', name: 'Main' }] });
    state.catalog = query({
      permissions: { financial: true, owner: false },
      metrics: CATALOG_METRICS,
      currency: 'PKR',
    });
    const previous = {
      freshness: { asOf: new Date().toISOString(), source: 'synthetic ledger' },
      permissions: { operational: true, financial: true },
      metrics: { refundsMinor: 98765 },
    };
    const layout = pharmacyDashboardDefault('EMPLOYEE');
    state.preferences = query({
      ...layout,
      widgets: layout.widgets.map((widget) => ({ ...widget, visible: widget.key === 'trade' })),
    });
    state.command = query(previous);
    const page = render(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.getByText(/987\.65/)).toBeVisible();
    state.command = query(previous, { isFetching: true });
    page.rerender(<PharmacyDashboardContent role="EMPLOYEE" />);
    expect(screen.queryByText(/987\.65/)).toBeNull();
  });
  it('shows the import file message when All-time sales cannot be read', () => {
    state.search = 'view=all-time&preset=all';
    const message =
      'Imported sales history could not be loaded. Ask an administrator to check the import file.';
    state.tradeError = { message, data: { code: 'PRECONDITION_FAILED' } };
    show();
    expect(screen.getByText(message)).toBeVisible();
    expect(screen.queryByRole('link', { name: /^Sales today/ })).toBeNull();
  });
  it('requests selected live demand dates with dashboard scope', () => {
    state.search = 'view=live&preset=custom&from=2026-10-01&to=2026-10-07';
    show();
    expect(state.comparisonInput).toEqual({
      from: '2026-10-01',
      to: '2026-10-07',
      dashboard: true,
      dashboardDemandPeriod: true,
    });
  });
  it('keeps lifetime dates out of the interactive comparison reader', () => {
    state.search = 'view=all-time&preset=all&from=2020-01-01&to=2026-12-01';
    show();
    expect(state.comparisonInput).toMatchObject({ dashboard: true });
    expect(state.comparisonInput).not.toHaveProperty('dashboardDemandPeriod');
    const input = state.comparisonInput as { from: string; to: string };
    expect(input.from).toBe(input.to);
    expect(input.from).not.toBe('2020-01-01');
    expect(screen.getByRole('button', { name: 'All-time sales' })).toHaveAttribute(
      'aria-pressed',
      'true'
    );
  });
  it('links the shared approval count and explains the excluded return queues', () => {
    state.approvals = [
      {
        label: 'Stock counts',
        value: 3,
        group: 'approval',
        period: 'Awaiting co-authorization',
        href: '/pharmacy/inventory',
      },
    ];
    show();
    const pill = screen.getByRole('link', { name: '3 approvals waiting' });
    expect(pill).toHaveAttribute('href', '/dashboard/approvals');
    expect(pill).toHaveAttribute(
      'title',
      'Not included: returns waiting to be checked and unidentified returns.'
    );
    expect(pill).toHaveAccessibleDescription(
      'Not included: returns waiting to be checked and unidentified returns.'
    );
  });
  it('keeps missing cash distinct from a zero close and names the closed subset', () => {
    state.branches = query({
      owner: true,
      branches: ['A', 'B', 'C'].map((id) => ({ id, name: id })),
    });
    const last = state.series.at(-1)!;
    Object.assign(last, { salesMinor: 0, cashVarianceMinor: null, closedBranches: 0 });
    const view = show();
    const cash = () => screen.getByRole('link', { name: /Cash over or short/ });
    expect(cash()).toHaveTextContent('No till closed yet');
    expect(cash()).not.toHaveTextContent('Rs 0');
    Object.assign(last, { cashVarianceMinor: 0, closedBranches: 2 });
    view.rerender(<PharmacyDashboardContent role="ADMIN" />);
    expect(cash()).toHaveTextContent('Balanced at 2 of 3 branches closed');
    Object.assign(last, { cashVarianceMinor: -50000, shortBranches: ['A'] });
    view.rerender(<PharmacyDashboardContent role="ADMIN" />);
    expect(cash()).toHaveTextContent('−Rs 500');
    expect(cash()).toHaveTextContent('Short at A');
  });
  it('keeps a hidden stock widget’s grid position between money and safety', () => {
    const layout = pharmacyDashboardDefault('ADMIN');
    state.preferences = query({
      ...layout,
      widgets: layout.widgets.map((w) => (w.key === 'stock' ? { ...w, visible: false } : w)),
    });
    show();
    const slots = screen.getByRole('region', { name: 'Business dashboard' }).children;
    expect(slots).toHaveLength(7);
    expect(slots[4]).toHaveTextContent('Money owed');
    expect(slots[5]).toBeEmptyDOMElement();
    expect(slots[6]).toHaveTextContent('Safety and cover');
  });
  it('reserves four separate trading tiles while the daily series is loading', () => {
    state.loadingSeries = true;
    show();
    const tiles = screen.getByRole('status', { name: 'Loading today’s trading figures' });
    expect(tiles.querySelectorAll('[data-slot="section-card"]')).toHaveLength(4);
    expect(screen.getByRole('heading', { name: 'Money owed' })).toBeVisible();
  });
  it('renders the full-width chart without a branch picker or comparison for one branch', () => {
    state.branches = query({ owner: true, branches: [{ id: 'b1', name: 'Main' }] });
    show();
    expect(screen.getByRole('region', { name: 'Sales and margin by day' })).toBeVisible();
    expect(screen.queryByRole('button', { name: 'All branches' })).toBeNull();
    expect(screen.queryByRole('heading', { name: 'Branches today' })).toBeNull();
  });
  it('keeps the chart but does not rank a best day for a period with zero sales', () => {
    state.search = 'view=live&preset=last-month';
    state.series = state.series.map((point) => ({
      ...point,
      salesMinor: 0,
      marginMinor: 0,
      refundsMinor: 0,
    }));
    show();
    const chart = within(screen.getByRole('region', { name: 'Sales and margin by day' }));
    expect(chart.queryByText(/was the best day/i)).not.toBeInTheDocument();
    expect(chart.getByText('No sales recorded in this period.')).toBeVisible();
    expect(chart.getAllByRole('button', { name: /sales Rs\s0/ })).toHaveLength(30);
    expect(chart.getByText('Average per day')).toBeVisible();
    expect(chart.getByRole('status')).toHaveTextContent('Sales Rs 0');
  });
  it('keeps the average and best day when the selected period has sales', () => {
    state.search = 'view=live&preset=last-month';
    show();
    const chart = screen.getByRole('region', { name: 'Sales and margin by day' });
    expect(chart).toHaveTextContent(
      'A typical day brings in Rs 114.50. Fri 30 Oct was the best day.'
    );
    expect(chart).not.toHaveTextContent('No sales recorded in this period.');
  });
  it('shows an empty trading day and no invented comparison for a new business', () => {
    state.series = [{ ...state.series[0]!, salesMinor: 0, marginMinor: 0, refundsMinor: 0 }];
    state.command = query({
      permissions: { financial: true },
      metrics: { salesMinor: 0, marginMinor: 0, refundsMinor: 0, cashVarianceMinor: 0 },
      freshness: { asOf: new Date().toISOString() },
    });
    show();
    expect(screen.getByText('No sales recorded in this period.')).toBeVisible();
    expect(screen.getAllByText('Rs 0').length).toBeGreaterThan(0);
    expect(screen.queryByText(/was the best day/i)).not.toBeInTheDocument();
  });
  it('withholds every chart with monetary data even when a previous query carries cached values', () => {
    state.catalog = query({
      permissions: { financial: false, owner: true },
      metrics: [],
      currency: 'PKR',
    });
    show();
    expect(screen.getByText("You don't have access to money figures.")).toBeVisible();
    expect(screen.queryByText(/Rs [\d,]+/)).toBeNull();
    // No sales figures, so no sales period controls and no sales request either.
    expect(screen.queryByRole('group', { name: 'Sales view' })).toBeNull();
    expect(screen.queryByLabelText('Period')).toBeNull();
    expect(state.tradeInputs).toHaveLength(0);
    expect(screen.queryByRole('heading', { name: 'Branches today' })).toBeNull();
  });
});

describe('QA pack 09 dashboard numbers', () => {
  const stockWidget = (container: HTMLElement) =>
    within(container.querySelector<HTMLElement>('[data-widget="stock"]')!);

  it('shows the known stock-alert count and names the branches not calculated yet', () => {
    state.branches = query({
      branches: [
        { id: 'g1', name: 'Gulberg' },
        { id: 'j1', name: 'Johar Town' },
      ],
    });
    state.command = query({
      freshness: { asOf: '2026-09-04T10:00:00Z', source: 'transactional pharmacy ledgers' },
      permissions: { operational: true, financial: false },
      metrics: { openStockSignals: 286, recommendedOrders: 12 },
      reorderByBranch: [
        { branchId: 'g1', count: 286 },
        { branchId: 'j1', count: null },
      ],
      signalsNotCalculatedBranchIds: ['j1'],
    });
    const { container } = render(<PharmacyDashboardContent role="ADMIN" />);
    const stock = stockWidget(container);
    expect(stock.getByText('286')).toBeVisible();
    expect(stock.queryByText('Not calculated yet')).not.toBeInTheDocument();
    expect(stock.getAllByText('286 at Gulberg; Johar Town not calculated yet')).toHaveLength(1);
    expect(stock.getByText('12 at Gulberg; Johar Town not calculated yet')).toBeVisible();
  });

  it('prints "As of" on the workspace clock, not the browser clock', () => {
    state.zone = 'Asia/Karachi';
    try {
      state.command = query({
        freshness: { asOf: '2026-09-04T20:30:00Z', source: 'transactional pharmacy ledgers' },
        permissions: { operational: true, financial: false },
        metrics: {},
      });
      render(<PharmacyDashboardContent role="ADMIN" />);
      expect(
        screen.getByText('As of 5 Sep 2026, 1:30 AM PKT · transactional pharmacy ledgers')
      ).toBeVisible();
    } finally {
      state.zone = 'UTC';
    }
  });

  it('gives Edit dashboard and Open report a 44 px touch target', () => {
    state.catalog = query({
      metrics: CATALOG_METRICS.map((metric) => ({ ...metric, drillThrough: '/pharmacy/reports' })),
      reports: [],
      permissions: { operational: true, financial: false },
    });
    render(<PharmacyDashboardContent role="ADMIN" />);
    expect(screen.getByRole('button', { name: 'Edit dashboard' })).toHaveClass('h-11');
    const links = screen.getAllByRole('link', { name: /^Open report:/ });
    expect(links.length).toBeGreaterThan(0);
    for (const link of links) expect(link).toHaveClass('h-11');
  });
});
