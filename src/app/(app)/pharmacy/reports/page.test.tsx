import { selectFieldControl } from '@/lib/testing/select-field';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { chromium } from '@playwright/test';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { TRPCError } from '@trpc/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const actor = vi.hoisted(() => ({ id: 'user_1', role: 'ADMIN' }));
type SignalRow = {
  branchId: string;
  scope: Record<string, string | undefined>;
  kind?: 'CASH_VARIANCE' | 'TENDER_MISMATCH';
  explanation?: string;
  status?: 'OPEN' | 'STALE';
};
const signalRow = vi.hoisted(() => vi.fn<() => SignalRow>());
const snoozeAnomaly = vi.hoisted(() => vi.fn(async () => ({})));
const redirect = vi.hoisted(() => vi.fn<(href: string) => void>());
vi.mock('next/navigation', async (load) => {
  const navigation = await load<typeof import('next/navigation')>();
  return { ...navigation, redirect: redirect.mockImplementation(navigation.redirect) };
});
const signalNumbers = vi.hoisted(() => vi.fn<() => Record<string, unknown>>());
const reportModules = vi.hoisted(() => ({ enabled: ['pharmacy-reports'] }));
type WinBackInput = { branchId: string; page: number; projectionMonths?: number };
const winBackPreview = vi.fn(async (input: WinBackInput) => ({
  branchId: input.branchId,
  projectionMonths: input.projectionMonths ?? 3,
  pageSize: 50,
  page: input.page,
  pageCount: 3,
  total: 101,
  scoredCustomers: 300,
  winBackChurnScorePercent: 60,
  segmentCounts: { CHAMPION: 1, LOYAL: 2, PROMISING: 3, NEEDS_ATTENTION: 4, AT_RISK: 5 },
  offerTemplateAvailable: true,
  kindCounts: { REFILL_DUE_UTILITY: 0, NON_DRUG_MARKETING: 1 },
  items: [
    {
      customerId: 'c1',
      displayName: 'Ayesha',
      segment: 'AT_RISK',
      lastPurchaseDate: '2026-08-10',
      kind: 'NON_DRUG_MARKETING',
      text: 'Save on personal-care essentials. Reply STOP to opt out.',
      includesOffer: true,
      churnScore: 80,
      observedValueMinor: 250_000,
      estimatedClvMinor: input.projectionMonths === 6 ? 375_000 : 312_500,
      clvIsEstimate: true,
    },
  ],
}));
const reportBranches = vi.fn(async () => ({ branches: [{ id: 'b1', name: 'Main' }] }));
const printExample = vi.hoisted(() => ({ expanded: false }));
const expiryError = vi.hoisted(() => ({ value: null as Error | null }));
const expiryEmpty = vi.hoisted(() => ({ value: false }));
const suppliers = vi.hoisted(() => vi.fn());
const demandAggregate = vi.hoisted(() => vi.fn());
const staffingSuggestions = vi.hoisted(() => vi.fn(async () => null));
const extraCatalog = vi.hoisted(() => ({
  visualModules: vi.fn(() => ({})),
  reports: [] as Array<{ key: string; label: string; metrics: string[]; filters: string[] }>,
  metrics: [] as Array<Record<string, string | null>>,
}));

const commandCentre = vi.fn(async () => ({
  freshness: { status: 'CURRENT', asOf: '2026-09-04T10:00:00Z', source: 'ledger' },
  metrics: {
    salesMinor: 10000,
    marginMinor: 2500,
    cashMinor: 6000,
    cashVarianceMinor: 0,
    refundsMinor: 0,
    openStockSignals: 1,
    recommendedOrders: 1,
    expiryValueMinor30: 0,
    expiryValueMinor90: 0,
  },
}));
const reportAccess = vi.hoisted(() => ({
  can: vi.fn(async () => true),
  // What the menu and the report procedures answer: the grant itself, or a Manager's branches.
  detail: vi.fn(async () => ({
    granted: true,
    branches: 'ALL' as 'ALL' | string[],
  })),
  timezone: 'Asia/Karachi',
  session: true,
  financial: true,
}));
vi.mock('@/lib/abac', () => ({
  can: reportAccess.can,
  subjectFromSession: (user: unknown) => user,
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: vi.fn(async () => ({
    db: {},
    requestMeta: { ip: null, userAgent: null },
    organization: { id: 'org-a', currency: 'PKR', timezone: reportAccess.timezone },
    entitlements: {
      organizationId: 'org-a',
      enabledModules: reportModules.enabled,
      modules: [{ key: 'pharmacy-reports', name: 'Pharmacy Reports' }],
    },
    session: reportAccess.session ? { user: actor } : null,
  })),
}));
vi.mock('@/server/routers/pharmacy-sales', () => ({
  pharmacySalesRouter: {
    createCaller: () => ({
      demandAggregate: demandAggregate.mockImplementation(
        async ({ from, to }: { from: Date; to: Date }) => ({
          label: 'Estimate',
          method: 'Explicit POS-10 events grouped by requested item and cause',
          window: { from, to },
          exclusions: ['searches without an explicit event', 'abandoned carts'],
          confidence: 'observed-events-only',
          rows: [],
        })
      ),
    }),
  },
}));
// Render the real visual header while its independent chart requests are pending.
vi.mock('@/lib/trpc', () => ({
  trpc: {
    pharmacyReports: {
      visualChart: { useQuery: () => ({ data: undefined }) },
      filterOptions: {
        useQuery: ({ dimension }: { dimension: string }) => ({
          data: {
            options:
              dimension === 'ingredient'
                ? [{ id: 'ing1', label: 'Paracetamol' }]
                : [{ id: 'lot1', label: 'Tablet · Batch B1 · Expiry not recorded' }],
            more: false,
            hasMatches: true,
          },
        }),
      },
    },
  },
}));
vi.mock('./daily-work-pack', () => ({
  DailyWorkPack: () => null,
  DailyWorkPackLoading: () => null,
}));
vi.mock('@/server/routers/pharmacy-reports', () => ({
  pharmacyReportAccessDetail: reportAccess.detail,
  pharmacyReportsRouter: {
    createCaller: () => ({
      branches: reportBranches,
      winBackPreview,
      suppliers,
      staffingSuggestions,
      commandCentre,
      anomalySignals: async () => {
        const cash = {
          id: 'anomaly_1',
          kind: 'CASH_VARIANCE',
          status: 'OPEN',
          severity: 'REVIEW',
          exactNumbers: signalNumbers(),
          explanation:
            'The close count differs from expected cash. Review the close evidence; no posting is created by this signal.',
          ...signalRow(),
          dataWindowStart: new Date('2026-09-01T00:00:00Z'),
          dataWindowEnd: new Date('2026-09-05T00:00:00Z'),
          sourceObservedAt: new Date('2026-09-04T10:00:00Z'),
          policyVersion: 'AI04-2026-09-04',
          estimateMethod: null,
          estimateWindow: null,
          estimateExclusions: null,
          estimateConfidence: null,
        };
        if (!printExample.expanded) return [cash];
        return [
          cash,
          {
            ...cash,
            ...signalRow(),
            id: 'anomaly_2',
            kind: 'DISCOUNT_OVERRIDE',
            explanation: 'Review the discounts on the affected lines.',
            exactNumbers: {
              grossMinor: 100_000,
              affectedLines: 4,
              discountMinor: 12_340,
              thresholdLines: 3,
              discountRateBps: 1234,
              thresholdRateBps: 1000,
              approvedOverrideLines: 1,
            },
          },
        ];
      },
      expiryAdvice: async () => {
        if (expiryError.value) throw expiryError.value;
        if (expiryEmpty.value) return [];
        const lots = [
          {
            lotId: 'lot-1',
            branchId: 'b1',
            medicineName: 'High-value medicine',
            batchNumber: 'B-1',
            supplierId: 'supplier-1',
            supplierName: 'Supplier',
            stockLocationId: 'location-1',
            onHandUnits: 90,
            unitCostMinor: 500,
            expiresAt: new Date('2026-10-05T00:00:00Z'),
            soldUnits: 10,
            historyDays: 30,
            returnWindowDays: 45,
            coldChain: false,
            classification: 'RETURNABLE',
            observedUnitsPerDay: 0.33,
            projectedClearAt: new Date('2027-06-01T00:00:00Z'),
            returnWindowStartsAt: new Date('2026-08-21T00:00:00Z'),
            valueAtRiskMinor: 40_000,
            projectedUnsoldUnits: 80,
            proposalAllowed: true,
            explanation: 'Observed 10 units over 30 days; projected clear after expiry.',
          },
        ];
        if (!printExample.expanded) return lots;
        const lot = lots[0];
        const note =
          'Projected sales before expiry leave stock on hand. Check the supplier return window before sending the draft proposal for review.';
        return [
          lot,
          ...[note, note, note, lot.explanation].map((explanation, index) => ({
            ...lot,
            lotId: `lot-${index + 2}`,
            batchNumber: `B-${index + 2}`,
            explanation,
          })),
        ];
      },
      proposeExpiryReturn: async () => ({}),
      refreshAnomalies: async () => ({ evaluated: 1, signals: [] }),
      acknowledgeAnomaly: async () => ({}),
      snoozeAnomaly,
      digestOverview: async () => ({
        branches: [{ id: 'b1', name: 'Main' }],
        settings: [],
        history: [],
        channels: { capture: { enabled: true }, whatsapp: { enabled: false, configured: false } },
      }),
      updateDigestSetting: async () => ({}),
      // Mirrors the reader: pack scans record no supplier, so a supplier filter reads null.
      packAuthenticationFlags: async (input: { supplierId?: string }) =>
        input.supplierId ? null : [],
      acknowledgePackAuthenticationFlag: async () => ({}),
      catalog: async () => ({
        visualModules: extraCatalog.visualModules(),
        permissions: {
          operational: true,
          financial: reportAccess.financial,
          owner: actor.role === 'ADMIN',
        },
        reports: [
          {
            key: 'sales-margin',
            label: 'Sales and margin',
            metrics: ['salesMinor'],
            filters: ['branch', 'date', 'supplier', 'ingredient', 'batch'],
          },
          ...extraCatalog.reports,
        ],
        metrics: [
          ...extraCatalog.metrics,
          {
            key: 'salesMinor',
            label: "Today's sales",
            definition: 'Completed sales.',
            source: 'pharmacy_sales',
            scope: 'selected branches',
            permission: 'reports:financial',
            drillThrough: '/pharmacy/reports/operations?section=sales',
          },
        ],
      }),
    }),
  },
}));

import PharmacyReportsPage from './operations/page';

/** True only when both a Chromium binary and Poppler's pdftotext can run here. Mirrors the
 * browser lookup in tests/helpers/pharmacy-report-print.ts, including Playwright's bundled one. */
function pdfToolsAvailable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    '/usr/bin/chromium',
    '/opt/pw-browsers/chromium',
    chromium.executablePath(),
  ];
  const hasChromium = candidates.some((path) => !!path && existsSync(path));
  return hasChromium && spawnSync('pdftotext', ['-v']).error === undefined;
}

describe('pharmacy report catalog filters', () => {
  beforeEach(() => {
    actor.role = 'ADMIN';
    reportAccess.timezone = 'Asia/Karachi';
    snoozeAnomaly.mockClear();
    reportAccess.can.mockReset().mockResolvedValue(true);
    reportAccess.session = true;
    reportAccess.financial = true;
    signalRow.mockReturnValue({
      branchId: 'b1',
      scope: { branchId: 'b1', userId: 'cashier_1' },
    });
    signalNumbers.mockReturnValue({
      expectedMinor: 10_000,
      countedMinor: 8_000,
      varianceMinor: -2_000,
    });
    reportModules.enabled = ['pharmacy-reports'];
    reportBranches.mockClear();
    commandCentre.mockClear();
    expiryError.value = null;
    expiryEmpty.value = false;
    printExample.expanded = false;
    suppliers.mockResolvedValue([{ id: 'sup1', name: 'Acme Distribution' }]);
    extraCatalog.reports = [];
    extraCatalog.metrics = [];
  });

  it('opens the read-only win-back preview for one chosen branch and page', async () => {
    winBackPreview.mockClear();
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ section: 'win-back-preview', branch: 'b1', page: '2' }),
      })
    );
    expect(screen.getByRole('heading', { name: 'Win-back preview' })).toBeVisible();
    expect(winBackPreview).toHaveBeenCalledWith({ branchId: 'b1', page: 2 });
    expect(screen.getByText('Page 2 of 3 · 50 per page')).toBeVisible();
    // The narrow-width card and the wide-width table each show the amount.
    expect(screen.getAllByText('PKR 2,500.00')).toHaveLength(2);
    expect(screen.getAllByText('PKR 3,125.00')).toHaveLength(2);
    expect(screen.getByRole('link', { name: '3 months' })).toHaveAttribute('aria-current', 'true');
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it.each([
    { page: '100000', expected: 100_000 },
    { page: '100001', expected: 1 },
    { page: '9007199254740993', expected: 1 },
  ])('requests win-back page $expected for page=$page', async ({ page, expected }) => {
    winBackPreview.mockClear();
    await PharmacyReportsPage({
      searchParams: Promise.resolve({
        section: 'win-back-preview',
        branch: 'b1',
        projectionMonths: '6',
        page,
      }),
    });
    expect(winBackPreview).toHaveBeenCalledOnce();
    expect(winBackPreview).toHaveBeenCalledWith({
      branchId: 'b1',
      page: expected,
      projectionMonths: 6,
    });
  });

  it('preserves the branch, dates, page and selected win-back projection in read-only links', async () => {
    winBackPreview.mockClear();
    const scope = {
      section: 'win-back-preview',
      branch: 'b1',
      from: '2026-09-01',
      to: '2026-09-04',
      projectionMonths: '6',
    };
    const query = { ...scope, page: '2' };
    render(await PharmacyReportsPage({ searchParams: Promise.resolve(query) }));
    expect(winBackPreview).toHaveBeenCalledWith({ branchId: 'b1', page: 2, projectionMonths: 6 });
    expect(screen.getAllByText('PKR 3,750.00')).toHaveLength(2);
    expect(screen.getByRole('link', { name: '6 months' })).toHaveAttribute('aria-current', 'true');
    const params = (name: string) =>
      Object.fromEntries(
        new URL((screen.getByRole('link', { name }) as HTMLAnchorElement).href).searchParams
      );
    expect(params('1 month')).toEqual({ ...query, projectionMonths: '1' });
    expect(params('12 months')).toEqual({ ...query, projectionMonths: '12' });
    expect(params('Next page')).toEqual({ ...query, page: '3' });
    expect(params('Previous page')).toEqual(scope);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it.each(
    ['', '03', '2', '3.0', '1e0', ['1', '3']].map((projectionMonths) => ({ projectionMonths }))
  )(
    'refuses a malformed or repeated win-back projection %j before reading customer rows',
    async ({ projectionMonths }) => {
      winBackPreview.mockClear();
      render(
        await PharmacyReportsPage({
          searchParams: Promise.resolve({
            section: 'win-back-preview',
            branch: 'b1',
            projectionMonths,
          }),
        })
      );
      expect(winBackPreview).not.toHaveBeenCalled();
      expect(screen.getByText(/Invalid projection period/)).toBeVisible();
      expect(screen.getByRole('link', { name: 'Main' }).getAttribute('href')).not.toContain(
        'projectionMonths'
      );
    }
  );

  it.each([{ branch: ['b1', 'b2'] }, { branch: 'foreign' }])(
    'does not read a win-back preview for %j',
    async (extra) => {
      winBackPreview.mockClear();
      render(
        await PharmacyReportsPage({
          searchParams: Promise.resolve({ section: 'win-back-preview', ...extra }),
        })
      );
      expect(screen.getByRole('heading', { name: 'Win-back preview' })).toBeVisible();
      expect(winBackPreview).not.toHaveBeenCalled();
    }
  );

  it('keeps repeated branch parameters from widening Category Growth to every branch', async () => {
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ section: 'category-growth', branch: ['b1', 'b2'] }),
      })
    );
    expect(screen.getByRole('heading', { name: 'Category Growth' })).toBeVisible();
    expect(
      screen.getByText('Choose an available branch and a valid period in Reports.')
    ).toBeVisible();
    expect(reportBranches).toHaveBeenCalledTimes(1);
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it('DEV-61 puts summary figures before caveats and supporting reports', async () => {
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    const summary = screen.getByRole('heading', { name: 'Selected period at a glance' });
    const sales = within(summary.closest('[data-slot="section-card"]')!).getByText('PKR 100.00');
    const caveat = screen.getByText(/Currency basis: current organization setting/);
    expect(sales.compareDocumentPosition(caveat) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    const demand = screen.getByRole('heading', { name: 'Medicines customers asked for' });
    expect(summary.compareDocumentPosition(demand) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('offers CSV export of the summary and expiry tables for the current filters', async () => {
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({
          branch: 'b1',
          supplier: 's-x',
          ingredient: 'ing-9',
          batch: 'batch-3',
          from: '2026-09-01',
          to: '2026-09-04',
        }),
      })
    );
    expect(
      screen.getByRole('link', { name: 'Export CSV: selected period summary' })
    ).toHaveAttribute(
      'href',
      '/api/pharmacy/reports/export?report=period-summary&branch=b1&from=2026-09-01&to=2026-09-04&supplier=s-x&ingredient=ing-9&batch=batch-3'
    );
    expect(
      screen.getByRole('link', { name: 'Export CSV: expiry and supplier-return advisor' })
    ).toHaveAttribute(
      'href',
      '/api/pharmacy/reports/export?report=expiry&branch=b1&from=2026-09-01&to=2026-09-04&supplier=s-x&ingredient=ing-9&batch=batch-3'
    );
    const totals = screen.getByLabelText('Expiry advisor totals');
    expect(totals).toHaveTextContent('Total on hand 90 units');
    expect(totals).toHaveTextContent('Total value at risk PKR 400.00');
  });

  it('keeps the local summary without offering financial downloads', async () => {
    reportAccess.financial = false;
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /Export CSV/ })).not.toBeInTheDocument();
  });

  it('offers a financial manager the summary but keeps detailed downloads owner-only', async () => {
    actor.role = 'MANAGER';
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.getByRole('link', { name: 'Export CSV: selected period summary' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /Export CSV: expiry/ })).not.toBeInTheDocument();
  });

  it('DEV-61 exports CSV that records every active report filter', async () => {
    reportAccess.financial = false;
    let blob: Blob | undefined;
    Object.assign(URL, {
      createObjectURL: (value: Blob) => {
        blob = value;
        return 'blob:csv';
      },
      revokeObjectURL: () => {},
    });
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
    try {
      render(
        await PharmacyReportsPage({
          searchParams: Promise.resolve({
            branch: 'b1',
            from: '2026-11-01',
            to: '2026-11-07',
            supplier: 's-x',
            ingredient: 'ing-9',
            batch: 'batch-3',
          }),
        })
      );
      fireEvent.click(screen.getByRole('button', { name: 'Export CSV' }));
      const csv = await blob!.text();
      expect(csv).toContain('"Branch","Main"');
      expect(csv).not.toContain('"Branch","b1"');
      expect(csv).toContain('"Supplier","s-x"');
      expect(csv).toContain('"Ingredient ID","ing-9"');
      expect(csv).toContain('"Batch ID","batch-3"');
      expect(csv).toContain('"From","2026-11-01"');
      expect(click).toHaveBeenCalledOnce();
    } finally {
      click.mockRestore();
    }
  });

  it('DEV-61 defaults the only authorized branch and the recent workspace week', async () => {
    reportBranches.mockResolvedValueOnce({ branches: [{ id: 'b1', name: 'Main' }] });
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-16T21:00:00Z'));
    try {
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));
      expect(selectFieldControl(screen.getByRole('combobox', { name: 'Branch' }))).toHaveValue(
        'b1'
      );
      expect(commandCentre).toHaveBeenCalledWith({
        branchId: 'b1',
        from: '2026-11-11',
        to: '2026-11-17',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('DEV-61 marks the report for print with summary first and print rules in the stylesheet', async () => {
    const { container } = render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ branch: 'b1', from: '2026-09-01', to: '2026-09-04' }),
      })
    );
    const root = container.querySelector('[data-report-print]');
    expect(root).not.toBeNull();
    const summary = within(root as HTMLElement).getByRole('heading', {
      name: 'Selected period at a glance',
    });
    expect(
      within(summary.closest('[data-slot="section-card"]')!).getByText('PKR 100.00')
    ).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Print / Save as PDF' })).toHaveClass('print:hidden');
    expect(screen.getByRole('link', { name: 'Export CSV: selected period summary' })).toHaveClass(
      'print:hidden'
    );
    const css = readFileSync('src/app/globals.css', 'utf8');
    const printBlock = css.slice(css.indexOf('body:has([data-report-print])'));
    expect(printBlock).toContain('color-scheme: light !important');
    expect(printBlock).toContain('[data-report-print]');
  });

  // The Chromium/Poppler regression needs binaries that the main unit-suite lane does not install
  // (QA installs Chromium only later), so it runs where both exist and is skipped with a reason
  // elsewhere; the plain test above keeps the print behaviour covered everywhere.
  const pdfToolsMissing = !pdfToolsAvailable();
  it.skipIf(pdfToolsMissing)(
    'DEV-61 preserves off-screen report sections in Chromium A4 PDFs across the Studio matrix',
    async () => {
      // Fill the preceding expiry section so the review heading approaches an A4 page break.
      printExample.expanded = true;
      const { verifyReportPrint } =
        await import('../../../../../tests/helpers/pharmacy-report-print');
      const { container } = render(
        await PharmacyReportsPage({
          searchParams: Promise.resolve({ branch: 'b1', from: '2026-09-01', to: '2026-09-04' }),
        })
      );
      await verifyReportPrint(container.innerHTML);
    },
    120_000
  );

  it('DEV-61 prints the loaded report without changing its selected filters', async () => {
    const print = vi.spyOn(window, 'print').mockImplementation(() => {});
    try {
      render(
        await PharmacyReportsPage({
          searchParams: Promise.resolve({ branch: 'b1', from: '2026-09-01', to: '2026-09-04' }),
        })
      );
      fireEvent.click(screen.getByRole('button', { name: 'Print / Save as PDF' }));
      expect(print).toHaveBeenCalledOnce();
      expect(screen.getByLabelText('From')).toHaveValue('2026-09-01');
      expect(screen.getByLabelText('To (included)')).toHaveValue('2026-09-04');
    } finally {
      print.mockRestore();
    }
  });

  it('DEV-61 does not offer printing for an invalid range or failed report', async () => {
    const first = render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ from: '2026-09-05', to: '2026-09-01' }),
      })
    );
    expect(screen.queryByRole('button', { name: 'Print / Save as PDF' })).toBeNull();
    first.unmount();
    commandCentre.mockRejectedValueOnce(new Error('Unavailable'));
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.queryByRole('button', { name: 'Print / Save as PDF' })).toBeNull();
  });

  it.each([
    [{ branch: 'b1' }, '/pharmacy/inventory/expiry?within=180&branch=b1'],
    [{}, '/pharmacy/inventory/expiry?within=180'],
  ])(
    'drills expiry value 180 days into the expiry board in the report branch scope (%o)',
    async (searchParams, href) => {
      // This case exercises all-branch drill-through; a sole branch now auto-selects.
      reportBranches.mockResolvedValueOnce({
        branches: [
          { id: 'b1', name: 'Main' },
          { id: 'b2', name: 'Second' },
        ],
      });
      extraCatalog.reports = [
        {
          key: 'stock-expiry',
          label: 'Stock and expiry',
          metrics: ['expiryValueMinor180'],
          filters: ['branch'],
        },
      ];
      extraCatalog.metrics = [
        {
          key: 'expiryValueMinor180',
          label: 'Expiry value · 180 days',
          definition: 'Available stock expiring within 180 days.',
          source: 'pharmacy_stock_balances',
          scope: 'selected branches at read time',
          permission: 'reports:operational',
          drillThrough: '/pharmacy/inventory/expiry?within=180',
        },
      ];

      render(await PharmacyReportsPage({ searchParams: Promise.resolve(searchParams) }));

      const card = screen.getByRole('heading', { name: 'Expiry value · 180 days' }).parentElement!;
      expect(within(card).getByRole('link', { name: 'Drill through' })).toHaveAttribute(
        'href',
        href
      );
    }
  );

  it('shows a finance employee only the licensed chart sections in their catalog (#2399)', async () => {
    actor.role = 'EMPLOYEE';
    extraCatalog.visualModules.mockReturnValueOnce({
      Purchasing: true,
      Stock: false,
      'Customers and credit': true,
      'Cash and shifts': true,
    });
    const { default: Entry } = await import('./page');
    render(await Entry({ searchParams: Promise.resolve({ section: 'profit', branch: 'b1' }) }));

    const tabs = within(screen.getByRole('navigation', { name: 'Visual reports' }));
    expect(tabs.getByRole('button', { name: 'Profit' })).toHaveAttribute('aria-pressed', 'true');
    for (const name of [
      'Sales',
      'Returns',
      'Purchasing',
      'Customers and credit',
      'Cash and shifts',
    ]) {
      expect(tabs.getByRole('button', { name })).toBeVisible();
    }
    expect(tabs.queryByRole('button', { name: 'Stock' })).not.toBeInTheDocument();
  });

  it('locks a member without the reports permission before any report read (DEV-35)', async () => {
    actor.role = 'MANAGER';
    reportAccess.detail.mockResolvedValueOnce({ granted: false, branches: [] });

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    // The shared "not open to your role" card: what it is, who to ask, one way back, no retry.
    expect(screen.getByText(/You do not have access to Reports/)).toBeVisible();
    expect(screen.getByText(/ask the owner/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Back to dashboard' })).toHaveAttribute(
      'href',
      '/dashboard'
    );
    expect(screen.queryByText(/retry/i)).toBeNull();
    expect(reportBranches).not.toHaveBeenCalled();
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it('opens for a branch-assigned manager who holds no reports grant of their own', async () => {
    actor.role = 'MANAGER';
    reportAccess.detail.mockResolvedValueOnce({ granted: false, branches: ['b1'] });

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.queryByText(/not open to your role/)).toBeNull();
    expect(reportBranches).toHaveBeenCalled();
    expect(screen.getByRole('button', { name: 'Export CSV' })).toBeVisible();
    expect(screen.queryByRole('link', { name: /Export CSV/ })).not.toBeInTheDocument();
  });

  it('asks a signed-out visitor to sign in before any report read (DEV-35)', async () => {
    reportAccess.session = false;

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Sign in again to access pharmacy reports.')).toBeVisible();
    expect(reportAccess.detail).not.toHaveBeenCalled();
    expect(reportBranches).not.toHaveBeenCalled();
  });

  it('renders a sales detail section for ?section=sales and not otherwise', async () => {
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({
          section: 'sales',
          branch: 'b1',
          from: '2026-11-01',
          to: '2026-11-08',
        }),
      })
    );
    const detail = screen.getByRole('heading', {
      name: 'Sales and margin for the selected period',
    });
    expect(detail.closest('[id="sales"]')).not.toBeNull();
    expect(screen.getByRole('link', { name: 'Back to overview' })).toHaveAttribute(
      'href',
      '/pharmacy/reports/operations?branch=b1&from=2026-11-01&to=2026-11-08'
    );
  });

  it('keeps the applied sales filters through drill-down, reload, export and return to overview', async () => {
    const filters = {
      branch: 'b1',
      supplier: 'sup1',
      ingredient: 'ing-9',
      batch: 'batch-3',
      from: '2026-11-01',
      to: '2026-11-08',
    };
    const overview = render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ ...filters, anomaly: 'saved', page: '3' }),
      })
    );
    const link = (name: string) =>
      new URL((screen.getByRole('link', { name }) as HTMLAnchorElement).href);
    const drill = link('Drill through');
    expect(drill.pathname).toBe('/pharmacy/reports/operations');
    const search = Object.fromEntries(drill.searchParams);
    expect(search).toEqual({ section: 'sales', ...filters });
    overview.unmount();

    render(await PharmacyReportsPage({ searchParams: Promise.resolve(search) }));
    expect(commandCentre).toHaveBeenLastCalledWith({
      branchId: filters.branch,
      supplierId: filters.supplier,
      ingredientId: filters.ingredient,
      batchId: filters.batch,
      from: filters.from,
      to: filters.to,
    });
    const detail = screen.getByRole('heading', {
      name: 'Sales and margin for the selected period',
    });
    expect(detail.closest('#sales')).toHaveTextContent(/2026-11-01.*2026-11-08.*Main/);
    expect(Object.fromEntries(link('Export CSV: selected period summary').searchParams)).toEqual({
      report: 'period-summary',
      ...filters,
    });
    expect(Object.fromEntries(link('Back to overview').searchParams)).toEqual(filters);
  });

  it('keeps the inclusive sales window even without a branch or stock filters', async () => {
    reportBranches.mockResolvedValueOnce({
      branches: [
        { id: 'b1', name: 'Main' },
        { id: 'b2', name: 'Second' },
      ],
    });
    const period = { from: '2026-11-01', to: '2026-11-08' };
    render(await PharmacyReportsPage({ searchParams: Promise.resolve(period) }));
    const link = screen.getByRole('link', { name: 'Drill through' }) as HTMLAnchorElement;
    expect(Object.fromEntries(new URL(link.href).searchParams)).toEqual({
      section: 'sales',
      ...period,
    });
  });

  it('passes only the branch and dates to visual profit so it opens the requested chart', async () => {
    extraCatalog.reports = [
      { key: 'margin', label: 'Margin', metrics: ['marginMinor'], filters: ['branch', 'date'] },
    ];
    extraCatalog.metrics = [
      {
        key: 'marginMinor',
        label: 'Gross margin',
        definition: 'Revenue less cost.',
        source: 'finance_journal_entries',
        scope: 'selected branches',
        permission: 'reports:financial',
        drillThrough: '/pharmacy/reports?section=profit',
      },
    ];
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({
          branch: 'b1',
          from: '2026-11-01',
          to: '2026-11-08',
          supplier: 'sup1',
          ingredient: 'ing-9',
          batch: 'batch-3',
        }),
      })
    );
    const card = screen.getByRole('heading', { name: 'Gross margin', level: 4 }).parentElement!;
    expect(within(card).getByRole('link', { name: 'Drill through' })).toHaveAttribute(
      'href',
      '/pharmacy/reports?section=profit&branch=b1&from=2026-11-01&to=2026-11-08'
    );
  });

  it('omits the sales detail section without ?section=sales', async () => {
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));
    expect(
      screen.queryByRole('heading', { name: 'Sales and margin for the selected period' })
    ).toBeNull();
  });

  it('names the missing reports capability and who can grant it', async () => {
    actor.role = 'MEMBER';
    reportBranches.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'You do not have permission for this action.' })
    );

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/You do not have access to Reports/)).toBeVisible();
    expect(screen.queryByText(/retry/i)).toBeNull();
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it.each([
    'The Pharmacy Reports module is not enabled for this organization.',
    'Pharmacy reports are not licensed.',
  ])('names the missing reports module for an authorized administrator (%s)', async (message) => {
    reportModules.enabled = [];
    reportBranches.mockRejectedValueOnce(new TRPCError({ code: 'FORBIDDEN', message }));

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/Pharmacy Reports module is not enabled/)).toHaveTextContent(
      'Ask your workspace administrator to enable it.'
    );
    expect(screen.queryByText(/You need the operational reports permission/)).toBeNull();
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it.each([
    new Error('Database unavailable'),
    new TRPCError({
      code: 'FORBIDDEN',
      message: 'Change your temporary password before continuing.',
    }),
  ])('does not describe an unrelated report failure as missing access (%s)', async (error) => {
    reportModules.enabled = [];
    reportBranches.mockRejectedValueOnce(error);

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText(/Reports could not be loaded. Try again/)).toBeVisible();
    expect(screen.queryByText(/operational reports permission|Pharmacy Reports module/)).toBeNull();
    expect(screen.queryByText('Database unavailable')).toBeNull();
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it('asks an unauthenticated report viewer to sign in again', async () => {
    reportBranches.mockRejectedValueOnce(new TRPCError({ code: 'UNAUTHORIZED' }));

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Sign in again to access pharmacy reports.')).toBeVisible();
    expect(commandCentre).not.toHaveBeenCalled();
  });

  it('defaults the period to the Karachi business day after midnight PKT, not the UTC day', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    // 01:30 PKT on 15 November is still 14 November in UTC.
    vi.setSystemTime(new Date('2026-11-14T20:30:00.000Z'));
    try {
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    } finally {
      vi.useRealTimers();
    }
    expect(commandCentre).toHaveBeenCalledWith(
      expect.objectContaining({ from: '2026-11-09', to: '2026-11-15' })
    );
    // Demand logged at 00:00–04:59 PKT on the 9th belongs to the period: bound it on the Karachi clock.
    expect(demandAggregate).toHaveBeenCalledWith({
      branchId: 'b1',
      from: new Date('2026-11-08T19:00:00.000Z'),
      to: new Date('2026-11-15T19:00:00.000Z'),
    });
    expect(staffingSuggestions).toHaveBeenCalledWith({
      branchId: 'b1',
      from: '2026-11-09',
      to: '2026-11-15',
      receiptsPerStaffHour: 12,
      minimumStaff: 1,
    });
    expect(screen.getByLabelText('To (included)')).toHaveValue('2026-11-15');
    expect(screen.getByText('Updated 4 Sep 2026, 3:00 PM PKT')).toBeVisible();
    const calculation = screen
      .getByText(/to the start of the day after the last, in PKT\. Finance/)
      .closest('details')!;
    expect(calculation).not.toHaveAttribute('open');
    calculation.open = true;
    expect(
      screen.getByText(/to the start of the day after the last, in PKT\. Finance/)
    ).toBeVisible();
    expect(screen.queryByText(/UTC posting dates/)).toBeNull();
  });

  it('carries all supported filters and exposes the metric contract', async () => {
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({
          branch: 'b1',
          from: '2026-09-01',
          to: '2026-09-04',
          supplier: 'sup1',
          ingredient: 'ing1',
          batch: 'lot1',
        }),
      })
    );
    expect(
      selectFieldControl(
        screen.getByLabelText('Supplier', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      )
    ).toHaveValue('sup1');
    expect(
      selectFieldControl(
        screen.getByLabelText('Branch', {
          selector: ':not([data-select-field-native][aria-hidden="true"])',
        })
      )
    ).toHaveValue('b1');
    expect(screen.getByRole('option', { hidden: true, name: 'Main' })).toHaveProperty(
      'selected',
      true
    );
    expect(screen.getByRole('option', { hidden: true, name: 'Acme Distribution' })).toHaveProperty(
      'selected',
      true
    );
    expect(screen.getByRole('option', { hidden: true, name: 'All suppliers' })).toHaveValue('');
    const ingredient = screen.getByRole('combobox', { name: 'Ingredient' });
    const batch = screen.getByRole('combobox', { name: 'Batch' });
    expect(selectFieldControl(ingredient)).toHaveValue('ing1');
    expect(selectFieldControl(batch)).toHaveValue('lot1');
    expect(ingredient).toHaveTextContent('Paracetamol');
    expect(batch).toHaveTextContent('Tablet · Batch B1 · Expiry not recorded');
    expect(commandCentre).toHaveBeenCalledWith(
      expect.objectContaining({ supplierId: 'sup1', ingredientId: 'ing1', batchId: 'lot1' })
    );
    // DEV-256: a filter that cannot apply is explained, never shown as unfiltered flags.
    expect(screen.getByText('Pack authentication flags')).toBeVisible();
    expect(screen.getByText(/these flags cannot be filtered by supplier/)).toBeVisible();
    expect(screen.queryByText('No pack authentication flags match these branches.')).toBeNull();
    expect(screen.getByText('Source:').parentElement).toHaveTextContent('sales');
    expect(screen.getByText('Source:').parentElement).not.toHaveTextContent('pharmacy_sales');
    expect(screen.getByText('Access:').parentElement).toHaveTextContent('Financial reports');
    expect(screen.queryByText(/reports:financial/)).not.toBeInTheDocument();
    expect(screen.getByRole('heading', { name: 'Daily owner digest' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Anomaly review signals' })).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open related audit trail' })).toHaveAttribute(
      'href',
      '/audit-logs?actorId=cashier_1'
    );
    expect(
      screen.getByRole('heading', { name: 'Expiry and supplier-return advisor' })
    ).toBeVisible();
    expect(screen.getByText('High-value medicine')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Create draft proposal' })).toBeVisible();
    expect(screen.getByText(/never rank staff, imply misconduct/)).toBeVisible();
    expect(screen.getByText(/no posting is created by this signal/)).toBeVisible();
    expect(screen.getByLabelText('Acknowledgement reason')).toBeRequired();
    expect(screen.getByLabelText('Snooze reason')).toBeRequired();
    expect(screen.getByRole('heading', { name: 'Digest history' })).toBeVisible();
    expect(
      screen.getByText(
        'No digests captured yet. Turn on a branch digest; history appears after its scheduled time.'
      )
    ).toBeVisible();
  });

  it('explains audit access to non-admin report viewers without offering an inaccessible link', async () => {
    actor.role = 'MANAGER';
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.getByRole('heading', { name: 'Anomaly review signals' })).toBeVisible();
    expect(screen.getByText('Staff drill-down · cashier_1')).toBeVisible();
    expect(screen.getByText('Related audit trail requires an administrator.')).toBeVisible();
    expect(
      screen.queryByRole('link', { name: 'Open related audit trail' })
    ).not.toBeInTheDocument();
  });

  it('preserves supplier filtering without exposing raw IDs when names cannot load', async () => {
    suppliers.mockRejectedValue(new Error('private database detail'));
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ supplier: 'sup1' }) }));
    const filter = screen.getByLabelText('Supplier', {
      selector: ':not([data-select-field-native][aria-hidden="true"])',
    });
    expect(filter).toHaveAccessibleName('Supplier');
    expect(filter).toHaveAccessibleDescription(
      'Supplier names could not load. Apply filters again to retry.'
    );
    expect(selectFieldControl(filter)).toHaveValue('sup1');
    expect(
      within(selectFieldControl(filter)).getByRole('option', {
        hidden: true,
        name: 'Selected supplier unavailable',
      })
    ).toHaveProperty('selected', true);
    expect(
      screen.getByText('Supplier names could not load. Apply filters again to retry.')
    ).toBeVisible();
    expect(screen.queryByText('sup1')).not.toBeInTheDocument();
    expect(screen.queryByText('private database detail')).not.toBeInTheDocument();
  });

  it('keeps the supplier filter named and described when lookup fails without a selection', async () => {
    suppliers.mockRejectedValue(new Error('private database detail'));
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));
    const filter = screen.getByRole('combobox', { name: /^Supplier$/ });
    expect(selectFieldControl(filter)).toHaveValue('');
    expect(filter).toHaveAccessibleDescription(
      'Supplier names could not load. Apply filters again to retry.'
    );
    expect(
      within(selectFieldControl(filter)).getByRole('option', {
        hidden: true,
        name: 'All suppliers',
      })
    ).toHaveProperty('selected', true);
    expect(
      within(selectFieldControl(filter)).queryByRole('option', {
        hidden: true,
        name: 'Selected supplier unavailable',
      })
    ).not.toBeInTheDocument();
    expect(screen.queryByText('private database detail')).not.toBeInTheDocument();
  });

  it('explains expiry loading failures without presenting them as permission restrictions', async () => {
    expiryError.value = new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'private detail' });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.getByRole('alert')).toHaveTextContent(
      'Expiry advice could not load. Apply the filters again to retry. No stock or supplier-return data was changed.'
    );
    expect(screen.queryByText(/Financial report and owner permissions/)).not.toBeInTheDocument();
    expect(screen.queryByText('private detail')).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create draft proposal' })).not.toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Apply filters' })).toBeVisible();
    expect(screen.getByRole('heading', { name: 'Selected period at a glance' })).toBeVisible();
  });

  it.each([
    new Error('private database detail'),
    new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'private database detail' }),
  ])('logs an unexpected expiry failure on the server without exposing it: %s', async (error) => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expiryError.value = error;
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
      expect(log).toHaveBeenCalledWith('[pharmacy-reports] Expiry advice failed', error);
      expect(screen.getByRole('alert')).toHaveTextContent('Expiry advice could not load.');
      expect(screen.queryByText(/private database detail/)).not.toBeInTheDocument();
      expect(screen.queryByText(/Financial report and owner permissions/)).not.toBeInTheDocument();
    } finally {
      log.mockRestore();
    }
  });

  it('shows an empty expiry result without an error or permission warning', async () => {
    expiryEmpty.value = true;
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(
      screen.getByText('No future-expiry lots with available stock match this scope.')
    ).toBeVisible();
    expect(screen.queryByText(/Expiry advice could not load/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Financial report and owner permissions/)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Create draft proposal' })).not.toBeInTheDocument();
  });

  it.each(['FORBIDDEN', 'UNAUTHORIZED'] as const)(
    'keeps %s expiry access restrictions separate from loading failures',
    async (code) => {
      expiryError.value = new TRPCError({ code });
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
      expect(screen.getByText(/Financial report and owner permissions/)).toBeVisible();
      expect(screen.queryByText(/Expiry advice could not load/)).not.toBeInTheDocument();
      expect(
        screen.queryByRole('button', { name: 'Create draft proposal' })
      ).not.toBeInTheDocument();
    }
  );

  // DEV-845: observed demand is a manager or owner report; others never see an error for it.
  it.each([{ branch: 'b1' }, {}])(
    'hides observed demand from a reports viewer without the manager capability (%o)',
    async (searchParams) => {
      actor.role = 'EMPLOYEE';
      demandAggregate.mockClear();
      reportAccess.can.mockImplementation(
        async (...args: unknown[]) => args[1] !== 'pharmacy:manage'
      );

      render(await PharmacyReportsPage({ searchParams: Promise.resolve(searchParams) }));

      expect(reportAccess.can).toHaveBeenCalledWith(
        expect.objectContaining({ id: 'user_1' }),
        'pharmacy:manage',
        undefined,
        expect.objectContaining({ source: 'TRPC' })
      );
      expect(demandAggregate).not.toHaveBeenCalled();
      expect(screen.queryByRole('heading', { name: 'Medicines customers asked for' })).toBeNull();
      expect(screen.queryByText(/Demand unavailable/)).toBeNull();
      expect(screen.queryByText(/Choose one authorized branch to view recorded/)).toBeNull();
    }
  );

  it('hides observed demand when the demand report refuses the viewer', async () => {
    demandAggregate.mockClear();
    demandAggregate.mockRejectedValueOnce(
      new TRPCError({ code: 'FORBIDDEN', message: 'Branch is outside your scope.' })
    );

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expect(demandAggregate).toHaveBeenCalledOnce();
    expect(screen.queryByRole('heading', { name: 'Medicines customers asked for' })).toBeNull();
    expect(screen.queryByText(/Demand unavailable/)).toBeNull();
  });

  it('shows observed demand to a manager, and a real failure as an alert', async () => {
    demandAggregate.mockClear();
    demandAggregate.mockRejectedValueOnce(new Error('Database unavailable'));

    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expect(screen.getByRole('heading', { name: 'Medicines customers asked for' })).toBeVisible();
    expect(screen.getByRole('alert')).toHaveTextContent(/Demand unavailable/);
  });

  function expectAnomalyEvidence(expected: Record<string, string>) {
    const card = screen
      .getByRole('heading', { name: 'Anomaly review signals' })
      .closest<HTMLElement>('[data-slot="section-card"]')!;
    const article = within(card).getByRole('article');
    for (const [label, value] of Object.entries(expected)) {
      const term = within(article).getByText(`${label}:`, { selector: 'dt' });
      expect(term).toBeVisible();
      expect(within(term.parentElement!).getByText(value, { selector: 'dd' })).toBeVisible();
    }
    expect(article).not.toHaveTextContent(/expectedMinor|countedMinor|varianceMinor/);
  }

  it('renders anomaly evidence with readable cash labels and signed currency', async () => {
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expectAnomalyEvidence({
      'Expected cash': 'PKR 100.00',
      'Counted cash': 'PKR 80.00',
      'Cash difference': 'PKR -20.00',
    });
  });

  it('renders anomaly evidence with zero, fractional currency, rates, counts and unknown keys', async () => {
    // Exercise the shared evidence list across signal types, including an unfamiliar field.
    signalNumbers.mockReturnValueOnce({
      expectedMinor: 123_456,
      countedMinor: 0,
      varianceMinor: -123_456,
      varianceRateBps: 10_000,
      thresholdRateBps: 125,
      voidEvents: 7,
      thresholdEvents: 3,
      futureMinor: 251,
    });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expectAnomalyEvidence({
      'Expected cash': 'PKR 1,234.56',
      'Counted cash': 'PKR 0.00',
      'Cash difference': 'PKR -1,234.56',
      'Cash difference rate': '100.00%',
      'Review rate': '1.25%',
      'Total voids': '7',
      'Void threshold': '3',
      futureMinor: '251',
    });
  });

  const zeroCash = {
    expectedMinor: 0,
    countedMinor: 125_000,
    varianceMinor: 125_000,
    varianceRateBps: 0,
    materialityMinor: 100_000,
  };
  const legacyCash =
    'The 2026-09-04 close counted PKR 1250.00 against PKR 0.00 expected, a PKR 1250.00 variance (0.00%). Review the close evidence; no posting is created by this signal.';
  const cashWithoutRate = legacyCash.replace(' (0.00%)', '');
  const unavailable = 'Unavailable (expected cash is zero)';

  async function renderRateSignal(
    kind: NonNullable<SignalRow['kind']>,
    facts: Record<string, unknown>,
    explanation: string,
    status: SignalRow['status'] = 'OPEN'
  ) {
    signalRow.mockReturnValueOnce({
      branchId: 'b1',
      scope: { branchId: 'b1' },
      kind,
      explanation,
      status,
    });
    signalNumbers.mockReturnValueOnce(facts);
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
  }

  it('anomaly zero base marks tender rate unavailable', async () => {
    await renderRateSignal(
      'TENDER_MISMATCH',
      {
        tenderNetMinor: 900_000,
        closeExpectedMinor: 0,
        mismatchMinor: 900_000,
        mismatchRateBps: 0,
        materialityMinor: 100_000,
      },
      'Review the tender and close records.'
    );
    expectAnomalyEvidence({
      'Net cash payments': 'PKR 9,000.00',
      'Expected cash at close': 'PKR 0.00',
      'Payment difference': 'PKR 9,000.00',
      'Payment difference rate': unavailable,
    });
  });

  it('anomaly zero base removes legacy cash percentage', async () => {
    await renderRateSignal('CASH_VARIANCE', zeroCash, legacyCash);
    expectAnomalyEvidence({
      'Expected cash': 'PKR 0.00',
      'Counted cash': 'PKR 1,250.00',
      'Cash difference': 'PKR 1,250.00',
      'Cash difference rate': unavailable,
    });
    expect(screen.getByText(cashWithoutRate)).toBeVisible();
  });

  it('anomaly zero base keeps stale warning', async () => {
    const warning = 'Unusable until refreshed: ';
    await renderRateSignal('CASH_VARIANCE', zeroCash, warning + legacyCash, 'STALE');
    expect(screen.getByText(warning + cashWithoutRate)).toBeVisible();
    expectAnomalyEvidence({ 'Cash difference rate': unavailable });
  });

  it('anomaly rate keeps custom wording even when it quotes the legacy text', async () => {
    const note = legacyCash + ' Manager note (0.00%).';
    await renderRateSignal('CASH_VARIANCE', zeroCash, note);
    expect(screen.getByText(note)).toBeVisible();
  });

  it('anomaly rate keeps a measured zero and unrelated fields', async () => {
    await renderRateSignal(
      'CASH_VARIANCE',
      {
        expectedMinor: 125_000,
        varianceRateBps: 0,
        closeExpectedMinor: 0,
        mismatchRateBps: 0,
        futureRateBps: 0,
      },
      'Review the cash count.'
    );
    expectAnomalyEvidence({
      'Cash difference rate': '0.00%',
      'Payment difference rate': '0.00%',
      futureRateBps: '0',
    });
  });

  it('anomaly rate keeps nonzero rates and signed differences', async () => {
    await renderRateSignal(
      'TENDER_MISMATCH',
      {
        tenderNetMinor: 900_000,
        closeExpectedMinor: 1_100_000,
        mismatchMinor: -200_000,
        mismatchRateBps: 1_818,
      },
      'Review the tender and close records.'
    );
    expectAnomalyEvidence({
      'Payment difference rate': '18.18%',
      'Payment difference': 'PKR -2,000.00',
    });
  });

  it('anomaly rate keeps recorded zero when expected cash is missing', async () => {
    await renderRateSignal('CASH_VARIANCE', { varianceRateBps: 0 }, legacyCash);
    expectAnomalyEvidence({ 'Cash difference rate': '0.00%' });
    expect(screen.getByText(legacyCash)).toBeVisible();
  });

  it('anomaly rate keeps malformed evidence as recorded', async () => {
    await renderRateSignal(
      'TENDER_MISMATCH',
      {
        closeExpectedMinor: '0',
        mismatchRateBps: 0,
        varianceRateBps: '0',
      },
      'Review the tender and close records.'
    );
    expectAnomalyEvidence({
      closeExpectedMinor: '0',
      'Payment difference rate': '0.00%',
      varianceRateBps: '0',
    });
  });

  it('anomaly scope uses each branch name and preserves action and audit IDs', async () => {
    reportBranches.mockResolvedValueOnce({
      branches: [
        { id: 'b1', name: 'Main' },
        { id: 'b2', name: 'Riverside' },
      ],
    });
    printExample.expanded = true;
    signalRow.mockReturnValueOnce({
      branchId: 'b2',
      scope: { userId: ' cashier_2 ', branchId: 'b2' },
    });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    const verbatim = { normalizer: (text: string) => text };
    for (const [kind, branch, name, staff, actorParam, signal] of [
      ['cash variance', 'b2', 'Riverside', ' cashier_2 ', '+cashier_2+', 'anomaly_1'],
      ['discount override', 'b1', 'Main', 'cashier_1', 'cashier_1', 'anomaly_2'],
    ]) {
      const article = screen.getByRole('heading', { name: kind }).closest('article')!;
      const row = within(article);
      expect(row.getByText(`Scope · Branch: ${name} · Staff ID: ${staff}`, verbatim)).toBeVisible();
      expect(row.getByText(`Staff drill-down · ${staff}`, verbatim)).toBeVisible();
      expect(row.getByRole('link', { name: 'Open related audit trail' })).toHaveAttribute(
        'href',
        `/audit-logs?actorId=${actorParam}`
      );
      for (const label of ['Acknowledgement reason', 'Snooze reason']) {
        const form = row.getByLabelText(label).closest('form')!;
        const data = new FormData(form);
        expect(data.get('branchId')).toBe(branch);
        expect(data.get('signalId')).toBe(signal);
      }
    }
  });

  it('anomaly scope labels known IDs and preserves unfamiliar details', async () => {
    signalRow.mockReturnValueOnce({
      branchId: 'b1',
      scope: {
        branchId: 'b1',
        medicineId: 'med_7',
        batchId: 'batch_3',
        supplierId: 'sup1',
        packLevelId: 'pack_8',
        futureField: 'recorded value',
      },
    });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expect(
      screen.getByText(
        'Scope · Branch: Main · Medicine ID: med_7 · Batch ID: batch_3 · ' +
          'Supplier ID: sup1 · Pack level ID: pack_8 · futureField: recorded value'
      )
    ).toBeVisible();
  });

  it('anomaly scope keeps a long branch name intact', async () => {
    const name = 'Riverside'.repeat(12);
    reportBranches.mockResolvedValueOnce({ branches: [{ id: 'b1', name }] });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    const scope = screen.getByText(`Scope · Branch: ${name} · Staff ID: cashier_1`);
    expect(scope).toBeVisible();
    expect(scope).toHaveClass('wrap-anywhere');
  });

  it.each([
    { condition: 'missing', scope: { branchId: 'b1' } },
    { condition: 'blank', scope: { branchId: 'b1', userId: '   ' } },
  ])('anomaly scope omits $condition staff', async ({ scope }) => {
    signalRow.mockReturnValueOnce({ branchId: 'b1', scope });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

    expect(screen.getByText('Scope · Branch: Main')).toBeVisible();
    expect(screen.queryByText(/Staff drill-down/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Open related audit trail' })).toHaveAttribute(
      'href',
      '/audit-logs?search=anomaly_1'
    );
  });

  it.each([
    { condition: 'a mismatched branch', branchId: 'b1', recorded: 'b2', name: 'Main' },
    { condition: 'a missing branch', branchId: 'b1', recorded: undefined, name: 'Main' },
    { condition: 'an unknown branch', branchId: 'b9', recorded: 'b9', name: 'Main' },
    { condition: 'a blank branch name', branchId: 'b1', recorded: 'b1', name: '   ' },
  ])('anomaly scope marks $condition unavailable', async ({ branchId, recorded, name }) => {
    reportBranches.mockResolvedValueOnce({
      branches: [
        { id: 'b1', name },
        { id: 'b2', name: 'Riverside' },
      ],
    });
    signalRow.mockReturnValueOnce({
      branchId,
      scope: { ...(recorded ? { branchId: recorded } : {}), userId: 'cashier_1' },
    });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));

    expect(screen.getByText('Scope · Branch unavailable · Staff ID: cashier_1')).toBeVisible();
    expect(screen.getByRole('link', { name: 'Open related audit trail' })).toHaveAttribute(
      'href',
      '/audit-logs?actorId=cashier_1'
    );
  });

  it('links signals without staff attribution to the supported audit search filter', async () => {
    signalRow.mockReturnValueOnce({ branchId: 'b1', scope: { branchId: 'b1', userId: undefined } });
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(screen.getByRole('link', { name: 'Open related audit trail' })).toHaveAttribute(
      'href',
      '/audit-logs?search=anomaly_1'
    );
  });

  async function submitSnooze(minute: string, actionZone: string) {
    const filters = { branch: 'b1', from: '2026-09-01', to: '2026-09-04' };
    render(await PharmacyReportsPage({ searchParams: Promise.resolve(filters) }));
    const until = screen.getByLabelText(/^Snooze until/);
    fireEvent.change(until, { target: { value: minute } });
    expect(until).toHaveValue(minute);
    fireEvent.change(screen.getByLabelText('Snooze reason'), {
      target: { value: 'Check invoice' },
    });
    reportAccess.timezone = actionZone;
    // Capture this form's result while keeping real Next redirects for other routes.
    redirect.mockClear().mockImplementationOnce(() => undefined);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Snooze with reason' }));
    });
    return until;
  }

  it.each([
    {
      scenario: 'preserves Karachi minutes across midnight',
      zone: 'Asia/Karachi',
      label: 'PKT',
      minute: '2026-05-01T01:30',
      instant: '2026-04-30T20:30:00Z',
    },
    {
      scenario: 'chooses the earlier repeated London minute',
      zone: 'Europe/London',
      label: 'Europe/London',
      minute: '2026-10-25T01:30',
      instant: '2026-10-25T00:30:00Z',
    },
    {
      scenario: 'uses the fresh action workspace',
      zone: 'UTC',
      actionZone: 'Europe/London',
      label: 'UTC',
      minute: '2026-07-01T09:17',
      instant: '2026-07-01T08:17:00Z',
    },
  ])('anomaly snooze clock $scenario', async ({ zone, actionZone, label, minute, instant }) => {
    reportAccess.timezone = zone;
    const until = await submitSnooze(minute, actionZone ?? zone);
    expect(snoozeAnomaly).toHaveBeenCalledExactlyOnceWith({
      branchId: 'b1',
      signalId: 'anomaly_1',
      reason: 'Check invoice',
      snoozedUntil: instant,
    });
    expect(until).toHaveAccessibleName(`Snooze until (${label})`);
    expect(redirect).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/reports?branch=b1&from=2026-09-01&to=2026-09-04&anomaly=saved'
    );
  });

  it('anomaly snooze clock rejects a skipped London minute', async () => {
    reportAccess.timezone = 'Europe/London';
    await submitSnooze('2026-03-29T01:30', reportAccess.timezone);
    expect(snoozeAnomaly).not.toHaveBeenCalled();
    expect(redirect).toHaveBeenCalledExactlyOnceWith(
      '/pharmacy/reports?branch=b1&from=2026-09-01&to=2026-09-04&anomaly=error'
    );
  });

  it('shows the anomaly data window on the workspace clock, not the server locale', async () => {
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    expect(
      screen.getByText(
        /Window 1 Sep 2026, 5:00 AM PKT–5 Sep 2026, 5:00 AM PKT · source observed 4 Sep 2026, 3:00 PM PKT/
      )
    ).toBeInTheDocument();
  });

  it('offers the sub-reports as header actions styled like every other Studio control', async () => {
    render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
    const header = document.querySelector('[data-slot="page-header"]')!;
    const subReports = within(header as HTMLElement).getByRole('navigation', {
      name: 'Sub-reports',
    });
    const links = within(subReports).getAllByRole('link');
    expect(links.map((link) => link.textContent)).toEqual([
      'Replenishment',
      'Repeat purchasing',
      'Supplier-credit follow-up',
      'Category Growth',
      'Win-back preview',
      'Compare branches',
    ]);
    expect(links[0]).toHaveAttribute('href', '/pharmacy/reports/replenishment?branch=b1');
    expect(links[1]).toHaveAttribute('href', '/pharmacy/reports/repeat-purchasing?branch=b1');
    // Button geometry, not bare underlined text.
    for (const link of links) {
      expect(link.className).toContain('border');
      expect(link.className).not.toMatch(/(^|\s)underline(\s|$)/);
    }
  });

  describe('KPI review flags and unavailable values (DEV-733)', () => {
    const kpi = (label: string) =>
      Array.from(document.querySelectorAll<HTMLElement>('[data-slot="stat"]')).find(
        (stat) => stat.querySelector('.eyebrow')?.textContent === label
      )!;
    const withMetrics = (metrics: Record<string, number | null>, cashRefunds?: object) =>
      commandCentre.mockResolvedValueOnce({
        metricScopes: { cashRefunds },
        freshness: { status: 'CURRENT', asOf: '2026-09-04T10:00:00Z', source: 'ledger' },
        metrics: {
          salesMinor: 212_197,
          marginMinor: 2500,
          cashMinor: 6000,
          cashVarianceMinor: 0,
          refundsMinor: 0,
          openStockSignals: 1,
          recommendedOrders: 1,
          expiryValueMinor30: 0,
          expiryValueMinor90: 0,
          ...metrics,
        },
      } as never);

    it('labels assigned totals and shows the assigned rate alongside full sales', async () => {
      const coverage = 'Assigned branches only (1 of 2 selected)';
      withMetrics(
        { salesMinor: 1_000_000, refundsMinor: 50_000 },
        {
          coverage,
          available: true,
          flags: { refundsMinor: { detail: 'Refunds are 20.00% of sales.' } },
        }
      );
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));
      expect(kpi('Refunds')).toHaveTextContent('20.00%');
      expect(kpi('Refunds')).toHaveTextContent(coverage);
      expect(kpi('Cash variance')).toHaveTextContent(coverage);
      expect(kpi('Sales')).not.toHaveTextContent(coverage);
    });
    it('shows unavailable after revocation without attributing it to missing closes', async () => {
      const coverage = 'Unavailable · no assigned branch in this selection';
      withMetrics(
        { refundsMinor: null, cashVarianceMinor: null },
        { coverage, available: false, flags: {} }
      );
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({}) }));
      for (const name of ['Cash variance', 'Refunds']) {
        expect(kpi(name)).toHaveTextContent(coverage);
        expect(kpi(name)).not.toHaveTextContent(/no final|0\.00/i);
      }
    });

    it('flags abnormal refunds in amber and short cash in red with visible labels', async () => {
      withMetrics({ refundsMinor: 82_797, cashVarianceMinor: -400 });
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

      const refunds = kpi('Refunds');
      expect(refunds).toHaveAttribute('data-flagged', 'true');
      expect(refunds.querySelector('.stat-figure')).toHaveClass('text-warning');
      expect(within(refunds).getByText('Review')).toBeVisible();
      expect(
        within(refunds).getByText(
          'Refunds are 39.02% of sales, at or above the 10.00% review threshold.'
        )
      ).toBeVisible();

      const variance = kpi('Cash variance');
      expect(variance).toHaveAttribute('data-flagged', 'true');
      expect(variance.querySelector('.stat-figure')).toHaveTextContent('PKR 4 short');
      expect(variance.querySelector('.stat-figure')).toHaveClass('text-destructive');
      expect(within(variance).getByText('Review')).toBeVisible();
    });

    it('leaves normal figures unflagged', async () => {
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));
      for (const label of ['Refunds', 'Cash variance', 'Sales']) {
        expect(kpi(label)).not.toHaveAttribute('data-flagged');
        expect(kpi(label).querySelector('.stat-figure')).not.toHaveClass('text-warning');
      }
    });

    it('shows a cash variance with no final close as not computed, never 0.00', async () => {
      withMetrics({ cashVarianceMinor: null });
      render(await PharmacyReportsPage({ searchParams: Promise.resolve({ branch: 'b1' }) }));

      const variance = kpi('Cash variance');
      expect(variance.querySelector('.stat-figure')).toHaveTextContent('—');
      expect(variance).not.toHaveTextContent('0.00');
      expect(
        within(variance).getByText('Not computed · no final day close in period')
      ).toBeVisible();
      expect(variance).not.toHaveAttribute('data-flagged');
    });
  });
  it('shows a concise owner period with calculation caveats under a disclosure', async () => {
    render(
      await PharmacyReportsPage({
        searchParams: Promise.resolve({ from: '2026-10-28', to: '2026-11-03', branch: '' }),
      })
    );
    const owner = screen
      .getByRole('heading', { name: 'Selected period at a glance' })
      .closest<HTMLDivElement>('[data-slot="section-card"]')!;
    expect(within(owner).getByText('28 Oct – 3 Nov · All branches')).toBeVisible();
    expect(
      within(owner)
        .getByText(/historical transaction currency is not verified/)
        .closest('details')
    ).not.toBeNull();
    expect(within(owner).getByText('How is this calculated?')).toHaveAttribute(
      'class',
      expect.stringContaining('focus-visible')
    );
    expect(within(owner).queryByText(/All available branches · ledger source/)).toBeNull();
  });
});

it('opens the visual reports without reading the legacy command centre', async () => {
  reportAccess.can.mockResolvedValue(true);
  reportAccess.session = true;
  commandCentre.mockClear();
  const { default: VisualEntry } = await import('./page');
  const element = await VisualEntry({ searchParams: Promise.resolve({}) });
  expect(commandCentre).not.toHaveBeenCalled();
  expect(element).toBeDefined();
});

it('sends an operational-only reader directly to their scoped operational reports', async () => {
  const { default: Entry } = await import('./page');
  reportAccess.financial = false;
  try {
    await expect(
      Entry({
        searchParams: Promise.resolve({ branch: 'b1', from: '2026-11-23', to: '2026-11-24' }),
      })
    ).rejects.toMatchObject({
      digest: expect.stringContaining(
        '/pharmacy/reports/operations?branch=b1&from=2026-11-23&to=2026-11-24'
      ),
    });
  } finally {
    reportAccess.financial = true;
  }
});

it('keeps the branch and period when opening Operational reports from the visual header', async () => {
  const { default: Entry } = await import('./page');
  render(
    await Entry({
      searchParams: Promise.resolve({ branch: 'b1', from: '2026-11-23', to: '2026-11-24' }),
    })
  );
  expect(screen.getByRole('link', { name: 'Operational reports' })).toHaveAttribute(
    'href',
    '/pharmacy/reports/operations?branch=b1&from=2026-11-23&to=2026-11-24'
  );
});

it('does not load visual controls for an unavailable branch', async () => {
  const { default: Entry } = await import('./page');
  render(await Entry({ searchParams: Promise.resolve({ branch: 'unassigned' }) }));
  expect(screen.getByText('Branch unavailable')).toBeVisible();
  expect(screen.queryByRole('navigation', { name: 'Visual reports' })).not.toBeInTheDocument();
});
