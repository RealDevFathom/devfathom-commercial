// PR 2551 visual QA harness: the real AppShell and pharmacy owner dashboard, synthetic data only.
// Built and photographed by scripts/capture-dashboard-screens.mjs; nothing here is a route.
import { createRoot } from 'react-dom/client';
import { LazyMotion, domMax } from 'motion/react';

import { AppShell } from '@/components/layout/app-shell';
import { PreferencesProvider } from '@/components/preferences-provider';
import { ThemeProvider } from '@/components/theme-provider';
import { PharmacyDashboardContent } from '@/app/(app)/dashboard/pharmacy-dashboard-content';
import { resolveDashboardPeriod, type DashboardPeriodInput } from '@/lib/pharmacy/dashboard-period';
import { shiftPharmacyDay } from '@/lib/pharmacy/business-day';

const params = new URLSearchParams(location.search);
const financial = params.get('financial') !== 'false';
const branches = [
  { id: 'synthetic-main', name: 'Main Street' },
  { id: 'synthetic-canal', name: 'Canal Road' },
];
// The synthetic Abuzar summary covers Main Street up to and including this day.
const lastImportedDay = '2026-06-30';
const firstImportedDay = '2024-03-01';
let today = '';

const hash = (date: string, salt: number) =>
  [...date].reduce((n, c) => (n * 31 + c.charCodeAt(0) + salt) % 100000, 7);
const dayFor = (date: string, branch: string, imported: boolean) => {
  const salt = branch === 'synthetic-main' ? 3 : 11;
  const sales = (branch === 'synthetic-main' ? 1_600_000 : 950_000) + hash(date, salt) * 9;
  return {
    date,
    salesMinor: sales,
    refundsMinor: Math.round(sales * 0.012),
    marginMinor: imported ? null : Math.round(sales * 0.21),
    cashVarianceMinor: imported ? null : date === today ? null : 0,
    closedBranches: imported || date === today ? 0 : 1,
    shortBranches: [] as string[],
    overBranches: [] as string[],
  };
};
type Point = ReturnType<typeof dayFor>;
const total = (points: Point[]): Point => ({
  date: points.at(-1)?.date ?? '',
  salesMinor: points.reduce((s, p) => s + p.salesMinor, 0),
  refundsMinor: points.reduce((s, p) => s + p.refundsMinor, 0),
  marginMinor: !points.some((p) => p.salesMinor !== 0 && p.marginMinor == null)
    ? points.reduce((s, p) => s + (p.marginMinor ?? 0), 0)
    : null,
  cashVarianceMinor: points.some((p) => p.cashVarianceMinor != null)
    ? points.reduce((s, p) => s + (p.cashVarianceMinor ?? 0), 0)
    : null,
  closedBranches: points.reduce((s, p) => s + p.closedBranches, 0),
  shortBranches: [],
  overBranches: [],
});

function dashboardTrade(raw: unknown) {
  const input = raw as DashboardPeriodInput;
  const allTime = input.view === 'all-time';
  const period = resolveDashboardPeriod(
    input,
    today,
    allTime ? firstImportedDay : shiftPharmacyDay(lastImportedDay, 1)
  );
  const span = (Date.parse(period.to) - Date.parse(period.from)) / 86400000 + 1;
  const chartFrom = span < 7 ? shiftPharmacyDay(period.to, -13) : period.from;
  const scope = branches.filter((b) => !input.branchId || b.id === input.branchId);
  const rows = scope.map((branch) => {
    const points: Point[] = [];
    const historical: Point[] = [];
    const native: Point[] = [];
    for (let date = chartFrom; date <= period.to; date = shiftPharmacyDay(date, 1)) {
      // Canal Road opened with DevFathom; Main Street switched over after the cut-over.
      const opened = branch.id === 'synthetic-main' ? firstImportedDay : '2026-07-01';
      if (date < opened) continue;
      const imported = allTime && branch.id === 'synthetic-main' && date <= lastImportedDay;
      const point = dayFor(date, branch.id, imported);
      points.push(point);
      if (date >= period.from) (imported ? historical : native).push(point);
    }
    return { branch, points, historical, native };
  });
  const daily = new Map<string, Point[]>();
  for (const row of rows)
    for (const p of row.points) daily.set(p.date, [...(daily.get(p.date) ?? []), p]);
  const days = [...daily].sort(([a], [b]) => a.localeCompare(b)).map(([, v]) => total(v));
  const unit = days.length > 1095 ? 'year' : days.length > 93 ? 'month' : 'day';
  const buckets = new Map<string, Point[]>();
  for (const p of days) {
    const key =
      unit === 'year'
        ? p.date.slice(0, 4) + '-01-01'
        : unit === 'month'
          ? p.date.slice(0, 7) + '-01'
          : p.date;
    buckets.set(key, [...(buckets.get(key) ?? []), p]);
  }
  const imported = rows.find((r) => r.historical.length);
  return {
    period,
    today,
    points: [...buckets].map(([date, v]) => ({ ...total(v), date })),
    chartUnit: unit,
    closedDays: days.filter((day) => day.date >= period.from && day.closedBranches > 0).length,
    total: total(rows.map((r) => total(r.points.filter((p) => p.date >= period.from)))),
    rows: rows.map((r) => ({
      branchId: r.branch.id,
      branchName: r.branch.name,
      ...total(r.points.filter((p) => p.date >= period.from)),
      lostDemandEstimateMinor: null,
      expiryAtRiskMinor: null,
      khataAgingMinor: null,
    })),
    lastImportedDay:
      allTime && scope.some((b) => b.id === 'synthetic-main') ? lastImportedDay : null,
    currentPositionAvailable: period.from <= today && today <= period.to,
    sources: allTime
      ? {
          imported: imported
            ? {
                from: period.from,
                to: imported.historical.at(-1)!.date,
                ...total(imported.historical),
              }
            : null,
          devFathom: rows.some((r) => r.native.length)
            ? {
                from: rows.flatMap((r) => r.native.map((p) => p.date)).sort()[0]!,
                to: period.to,
                ...total(rows.flatMap((r) => r.native)),
              }
            : null,
        }
      : null,
  };
}

const metrics = {
  expiryValueMinor30: 4_250_000,
  expiryValueMinor60: 7_900_000,
  expiryValueMinor90: 11_300_000,
  accountsPayableMinor: 182_000_000,
  accountsReceivableMinor: 36_500_000,
  khataAgingMinor: 9_800_000,
  recommendedOrders: 14,
  openStockSignals: 9,
  openRecalls: 0,
  pharmacistCoverage: 2,
  openReceivingExceptions: 1,
  agingFiscalDocuments: 0,
  rejectedFiscalDocuments: 0,
  deviceFiscalOfflineExceptions: 0,
};
window.__dashboardScenario = {
  modules: [
    'pharmacy-core',
    'pharmacy-counter',
    'pharmacy-inventory',
    'pharmacy-dispensing',
    'pharmacy-safety',
    'pharmacy-reports',
  ],
  data: {
    branches: { owner: true, branches },
    catalog: {
      permissions: { financial, owner: true, operational: true },
      currency: 'PKR',
      metrics: [],
      reports: [],
    },
    getPreferences: undefined,
    commandCentre: (input: unknown) => {
      today = (input as { from: string }).from;
      return {
        freshness: { asOf: new Date().toISOString(), source: 'synthetic' },
        permissions: { financial, operational: true },
        metrics,
        reorderByBranch: [
          { branchId: 'synthetic-main', count: 9 },
          { branchId: 'synthetic-canal', count: 5 },
        ],
      };
    },
    dashboardTrade,
    branchComparison: { rows: [] },
    ownerWatch: [],
    ownerTrading: [],
  },
};

document.documentElement.dataset.theme = params.get('theme') === 'dark' ? 'dark' : 'light';
if (document.documentElement.dataset.theme === 'dark')
  document.documentElement.classList.add('dark');

createRoot(document.getElementById('root')!).render(
  <ThemeProvider>
    <LazyMotion features={domMax}>
      <PreferencesProvider>
        <AppShell
          brand={{
            organizationId: 'synthetic-org',
            displayName: 'Synthetic Pharmacy',
            logoUrl: null,
            markUrl: null,
            faviconUrl: null,
            primaryColor: null,
            accentColor: null,
          }}
        >
          <div className="pharmacy-workspace contents">
            <PharmacyDashboardContent role="ADMIN" organizationName="Synthetic Pharmacy" />
          </div>
        </AppShell>
      </PreferencesProvider>
    </LazyMotion>
  </ThemeProvider>
);
