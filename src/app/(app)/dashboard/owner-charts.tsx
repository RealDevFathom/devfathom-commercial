'use client';
import Link from 'next/link';
import { useEffect, useState, type ReactNode } from 'react';
import { PageHeader } from '@/components/ui/page-header';
import { Button } from '@/components/ui/button';
import { SectionCard } from '@/components/ui/section-card';
import { StatusPill } from '@/components/ui/status-pill';
import { Skeleton } from '@/components/ui/skeleton';
import { currentFinanceQuery, financeQueryOptions } from '@/lib/pharmacy/reports/finance-query';
import { formatMinorGrouped } from '@/lib/pharmacy/receipt-number';
import { trpc } from '@/lib/trpc';
import {
  PHARMACY_WIDGET_REGISTRY,
  approvalReturnExclusions,
  dashboardApprovalCount,
  type PharmacyDashboardPreference,
  type PharmacyWidgetKey,
} from '@/lib/pharmacy/dashboard';
import {
  DailyChart,
  TradeTiles,
  TradeTilesLoading,
  type Branch,
  type Money,
} from './owner-trade-charts';
import { Balances, BranchComparison, Expiry, Reorder, Safety } from './owner-position-cards';
import styles from './owner-charts.module.css';
import { DashboardSalesFilter, useDashboardSalesPeriod } from './dashboard-sales-filter';
import { FilterChips } from '@/components/ui/filter-chips';
import { formatDashboardDay, formatDashboardPeriod } from '@/lib/pharmacy/dashboard-period';
import type { DashboardTradeSources } from '@/lib/pharmacy/dashboard-trade';

export const dashboardRefresh = {
  retry: false,
  refetchOnWindowFocus: 'always' as const,
  refetchInterval: 300000,
  refetchIntervalInBackground: true,
  trpc: { context: { independentSection: true } },
};
type State = { error: unknown; refetch: () => unknown; data?: unknown; dataUpdatedAt?: number };
function Pending({ query, label }: { query: State; label: string }) {
  return (
    <SectionCard className={styles.panel} aria-label={label}>
      <h2>{label}</h2>
      {query.error ? (
        <div role="alert">
          <p>These figures could not be loaded.</p>
          <Button variant="outline" onClick={() => void query.refetch()}>
            Retry
          </Button>
        </div>
      ) : (
        <div role="status" aria-label={'Loading ' + label}>
          <Skeleton className="mt-3 h-4 w-2/3" />
          <Skeleton className="mt-3 h-12 w-full" />
        </div>
      )}
    </SectionCard>
  );
}
type Command = State & {
  data?: {
    freshness: { asOf: string };
    permissions: { financial: boolean };
    metrics: Record<string, number | null>;
    reorderByBranch?: { branchId: string; count: number | null }[];
  };
};
type Catalog = {
  permissions: { financial: boolean; owner: boolean };
  currency?: string | null;
  metrics: readonly { key: string; drillThrough: string | null }[];
};
export function OwnerCharts({
  organizationName,
  branches,
  branchId,
  pick,
  today,
  timeZone,
  command,
  catalog,
  layout,
  edit,
  editor,
}: {
  organizationName: string;
  branches: Branch[];
  branchId: string;
  pick: (id: string) => void;
  today: string;
  timeZone?: string | null;
  command: Command;
  catalog: Catalog;
  layout: PharmacyDashboardPreference;
  edit?: () => void;
  editor?: ReactNode;
}) {
  const [clock, setClock] = useState(() => Date.now());
  const selected = branches.find((b) => b.id === branchId);
  const visible = (k: PharmacyWidgetKey) =>
    Boolean(layout.widgets.find((w) => w.key === k)?.visible);
  const financial = catalog.permissions.financial && command.data?.permissions.financial !== false;
  const hasComparison = branches.length > 1 && catalog.permissions.owner;
  const scope = branchId ? { branchId } : {};
  const periodControl = useDashboardSalesPeriod(today);
  const trade = currentFinanceQuery(
    trpc.pharmacyReports.dashboardTrade.useQuery(
      { ...periodControl.input, ...scope },
      {
        ...dashboardRefresh,
        ...financeQueryOptions,
        enabled: financial && (visible('trade') || visible('branches')),
      }
    )
  );
  const days = { ...trade, data: trade.data?.points };
  const comparison = currentFinanceQuery(
    trpc.pharmacyReports.dashboardTrade.useQuery(periodControl.input, {
      ...dashboardRefresh,
      ...financeQueryOptions,
      enabled: financial && hasComparison && visible('branches') && Boolean(branchId),
    })
  );
  const compared = branchId ? comparison : trade;
  const importError = [trade.error, compared.error].find(
    (error) => error?.data?.code === 'PRECONDITION_FAILED'
  );
  const currentPosition =
    trade.data?.currentPositionAvailable ??
    (periodControl.period.from <= today && today <= periodControl.period.to);
  const period = trade.data?.period ?? periodControl.period;
  const periodDays = (Date.parse(period.to) - Date.parse(period.from)) / 86400000 + 1;
  const boundedComparison = periodDays <= 90;
  const comparisonPosition = trpc.pharmacyReports.branchComparison.useQuery(
    {
      from: boundedComparison ? period.from : today,
      to: boundedComparison ? period.to : today,
      dashboard: true,
      ...(period.view === 'live' && boundedComparison
        ? { dashboardDemandPeriod: true as const }
        : {}),
    },
    {
      ...dashboardRefresh,
      enabled:
        financial &&
        hasComparison &&
        visible('branches') &&
        (currentPosition || (period.view === 'live' && boundedComparison)),
    }
  );
  const allStock = currentFinanceQuery(
    trpc.pharmacyReports.commandCentre.useQuery(
      { from: today, to: today, dashboard: true },
      {
        ...dashboardRefresh,
        ...financeQueryOptions,
        enabled: Boolean(branchId) && visible('stock'),
      }
    )
  );
  const approvals = trpc.pharmacyReports.ownerWatch.useQuery(
    { ...scope, section: 'approvals' },
    dashboardRefresh
  );
  const waiting = dashboardApprovalCount(approvals.data ?? []);
  const money: Money = (n, compact = false) => {
    if (n == null) return '—';
    const prefix = catalog.currency === 'PKR' ? 'Rs' : (catalog.currency ?? '');
    const amount = Math.abs(n) / 100;
    return (
      (n < 0 ? '−' : '') +
      // A no-break space keeps the currency with its amount when a narrow cell wraps.
      (prefix ? prefix + '\u00a0' : '') +
      (compact && amount >= 1000
        ? new Intl.NumberFormat('en-GB', { notation: 'compact', maximumFractionDigits: 1 })
            .format(amount)
            .replace('K', 'k')
        : formatMinorGrouped(Math.abs(n)).replace(/\.00$/, ''))
    );
  };
  const href = (key: string) => {
    const path = catalog.metrics.find((m) => m.key === key)?.drillThrough ?? '/pharmacy/reports';
    return branchId
      ? path + (path.includes('?') ? '&' : '?') + new URLSearchParams({ branch: branchId })
      : path;
  };
  const activeQueries: State[] = [
    command,
    approvals,
    ...(financial && visible('trade') ? [days] : []),
    ...(financial && hasComparison && visible('branches') && branchId ? [comparison] : []),
    ...(branchId && visible('stock') ? [allStock] : []),
  ];
  const asOf = command.data?.freshness.asOf;
  const oldest = asOf
    ? Math.min(
        Date.parse(asOf),
        ...activeQueries.flatMap((q) => (q.dataUpdatedAt ? [q.dataUpdatedAt] : []))
      )
    : null;
  useEffect(() => {
    if (oldest == null) return;
    const updateClock = () => setClock(Date.now());
    const timer = window.setTimeout(updateClock, Math.max(0, oldest + 600000 - Date.now()));
    window.addEventListener('focus', updateClock);
    return () => {
      window.clearTimeout(timer);
      window.removeEventListener('focus', updateClock);
    };
  }, [oldest]);
  const stamp =
    oldest != null
      ? new Intl.DateTimeFormat('en-GB', {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: timeZone ?? 'UTC',
        }).format(oldest)
      : null;
  const live =
    oldest != null && clock - oldest < 600000 && activeQueries.every((q) => q.data && !q.error);
  const fullDate = new Intl.DateTimeFormat('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(today + 'T12:00:00Z'));
  // Stock, reorder and money owed are positions, not period totals: they always show today.
  const m = command.data?.metrics ?? {};
  const safetyKeys = (['safety', 'coverage', 'exceptions'] as const).filter(visible);
  const registryOrder = layout.widgets.every((w, i) => w.key === PHARMACY_WIDGET_REGISTRY[i]?.key);
  const slot = (key: PharmacyWidgetKey, rank: number, span: string, content: ReactNode) => {
    const pref = layout.widgets.find((w) => w.key === key)!;
    const defaultSpan = PHARMACY_WIDGET_REGISTRY.find((w) => w.key === key)!.defaultSpan;
    const order = registryOrder
      ? rank
      : layout.widgets.indexOf(pref) * 10 + (key === 'trade' && rank === 1 ? 1 : 0);
    const wide =
      pref.span !== defaultSpan ? (pref.span === 'wide' ? styles.full : styles.compact) : span;
    return {
      order,
      node: (
        <div
          key={rank}
          className={wide}
          aria-hidden={pref.visible ? undefined : true}
          data-vacant={
            pref.visible ? undefined : rank === 0 ? 'tiles' : rank < 3 ? 'chart' : 'position'
          }
        >
          {pref.visible ? content : null}
        </div>
      ),
    };
  };
  const ready = (label: string, children: ReactNode) =>
    command.data ? (
      <div className="flex h-full flex-col">
        {!currentPosition && (
          <p className="mb-2 text-sm text-text-muted">As of today · not part of the period</p>
        )}
        {children}
      </div>
    ) : (
      <Pending query={command} label={label} />
    );
  const sources = trade.data?.sources ?? null;
  const periodText = formatDashboardPeriod(period);
  const cards = [
    financial &&
      slot(
        'trade',
        0,
        styles.full,
        days.data ? (
          <TradeTiles
            points={days.data}
            total={trade.data?.total}
            cashRefundTotalsOnly={trade.data?.cashRefundTotalsOnly}
            periodLabel={
              period.view === 'live' && period.preset === 'today' ? undefined : periodText
            }
            closedDays={trade.data?.closedDays}
            periodDays={periodDays}
            todayOnly={period.from === today && period.to === today}
            unavailable={sources?.imported ? 'Not in imported sales history' : undefined}
            unit={trade.data?.chartUnit}
            money={money}
            branches={selected ? [selected] : branches}
            href={href}
          />
        ) : days.error ? (
          <Pending query={days} label="Sales figures" />
        ) : (
          <TradeTilesLoading />
        )
      ),
    financial &&
      slot(
        'trade',
        1,
        hasComparison ? styles.half : styles.full,
        days.data ? (
          <DailyChart
            key={branchId}
            points={days.data}
            money={money}
            today={trade.data?.today ?? today}
            unit={trade.data?.chartUnit}
            fullPeriod
          />
        ) : (
          <Pending query={days} label="Sales and margin by day" />
        )
      ),
    financial &&
      hasComparison &&
      slot(
        'branches',
        2,
        styles.half,
        compared.data ? (
          <BranchComparison
            rows={compared.data.rows.map((row) => {
              const position = comparisonPosition.data?.rows.find(
                (p) => p.branchId === row.branchId
              );
              return {
                ...row,
                lostDemandEstimateMinor:
                  period.view === 'live' && boundedComparison
                    ? (position?.lostDemandEstimateMinor ?? null)
                    : null,
                expiryAtRiskMinor: currentPosition ? (position?.expiryAtRiskMinor ?? null) : null,
                khataAgingMinor: currentPosition ? (position?.khataAgingMinor ?? null) : null,
              };
            })}
            periodLabel={period.from === today && period.to === today ? 'Today' : periodText}
            selected={branchId}
            pick={pick}
            money={money}
          />
        ) : (
          <Pending query={compared} label="Branches" />
        )
      ),
    financial &&
      slot(
        'expiry',
        3,
        styles.compact,
        ready(
          'Stock about to expire',
          <Expiry metrics={m} money={money} href={href('expiryValueMinor30')} />
        )
      ),
    financial &&
      slot(
        'finance',
        4,
        styles.compact,
        ready(
          'Money owed',
          <Balances metrics={m} money={money} href={href('accountsPayableMinor')} />
        )
      ),
    slot(
      'stock',
      5,
      styles.compact,
      ready(
        'Stock to reorder',
        <Reorder
          metrics={m}
          branches={branches}
          counts={(branchId ? allStock.data : command.data)?.reorderByBranch ?? []}
          selected={branchId}
          href={href('recommendedOrders')}
        />
      )
    ),
    slot(
      layout.widgets.find((w) => safetyKeys.some((k) => k === w.key))?.key ?? 'safety',
      6,
      styles.compact,
      ready(
        'Safety and cover',
        <Safety
          metrics={m}
          count={branchId ? 1 : branches.length}
          visible={visible}
          href={href(
            visible('safety')
              ? 'openRecalls'
              : visible('coverage')
                ? 'pharmacistCoverage'
                : 'openReceivingExceptions'
          )}
        />
      )
    ),
  ]
    .filter((card) => typeof card === 'object')
    .sort((a, b) => a.order - b.order);
  return (
    <div className={styles.owner}>
      <PageHeader
        variant="compact"
        showMarker={false}
        className={styles.header}
        heading={'Sales at ' + (selected?.name ?? organizationName)}
        description={fullDate + (stamp ? ' · figures up to ' + stamp : '')}
        actions={
          <>
            {branches.length > 1 && (
              <FilterChips
                variant="segmented"
                role="group"
                aria-label="Dashboard branch"
                value={branchId}
                onChange={pick}
                items={[{ id: '', name: 'All branches' }, ...branches].map((b) => ({
                  value: b.id,
                  label: b.name,
                }))}
              />
            )}
            {waiting > 0 && (
              <Link
                className={styles.approvals}
                aria-description={approvalReturnExclusions}
                title={approvalReturnExclusions}
                href={
                  '/dashboard/approvals' +
                  (branchId ? '?' + new URLSearchParams({ branch: branchId }) : '')
                }
              >
                {waiting} {waiting === 1 ? 'approval' : 'approvals'} waiting
              </Link>
            )}
            {stamp && (
              <StatusPill
                status={live ? 'Live' : 'Updated ' + stamp}
                tone={live ? 'success' : 'neutral'}
              />
            )}
            {edit && (
              <Button variant="outline" onClick={edit}>
                Edit dashboard
              </Button>
            )}
          </>
        }
      />
      {financial && (
        <div className="flex flex-col gap-2">
          <DashboardSalesFilter
            key={JSON.stringify(trade.data?.period ?? periodControl.period)}
            control={periodControl}
            resolved={trade.data?.period}
          />
          {period.view === 'all-time' && importError && <p role="alert">{importError.message}</p>}
          {period.view === 'all-time' && trade.data?.lastImportedDay && (
            <p className="text-sm text-text-muted">
              Includes sales imported from your previous system up to{' '}
              {formatDashboardDay(trade.data.lastImportedDay)}.
            </p>
          )}
        </div>
      )}
      {editor}
      {!financial && (
        <p role="status" className={styles.restricted}>
          <StatusPill status="Restricted" tone="neutral" /> You don&apos;t have access to money
          figures.
        </p>
      )}
      <div className={styles.grid} aria-label="Business dashboard" role="region">
        {cards.map((card) => card.node)}
      </div>
      {financial && sources?.imported && <SalesSources sources={sources} money={money} />}
    </div>
  );
}

/** All-time only: the two halves of the total, either side of the Abuzar cut-over. */
function SalesSources({ sources, money }: { sources: DashboardTradeSources; money: Money }) {
  const rows = [
    sources.imported && {
      key: 'imported',
      name: 'Imported sales history',
      ...sources.imported,
    },
    sources.devFathom && {
      key: 'devfathom',
      name: 'Recorded in DevFathom',
      ...sources.devFathom,
    },
  ].filter((row) => Boolean(row)) as {
    key: string;
    name: string;
    from: string;
    to: string;
    salesMinor: number;
    refundsMinor?: number;
  }[];
  const showRefunds = rows.some((row) => row.refundsMinor !== undefined);
  return (
    <SectionCard
      role="region"
      className={styles.panel + ' mt-4'}
      aria-labelledby="sales-sources-heading"
    >
      <h2 id="sales-sources-heading">Where these sales come from</h2>
      <p>
        For the branch with imported sales history, DevFathom sales count from the day after its
        last imported day.
      </p>
      <div className="mt-3 overflow-x-auto">
        <table className="w-full text-sm">
          <thead>
            <tr className="border-b border-border-subtle text-left font-mono text-[11px] tracking-wide text-text-muted uppercase">
              <th scope="col" className="py-2 pr-3 font-medium">
                Source and days
              </th>
              <th scope="col" className="py-2 pr-3 text-right font-medium">
                Sales
              </th>
              {showRefunds && (
                <th scope="col" className="py-2 text-right font-medium">
                  Refunds
                </th>
              )}
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => (
              <tr key={row.key} className="border-b border-border-subtle last:border-0">
                <th scope="row" className="py-2 pr-3 text-left align-top font-normal">
                  <span className="block font-medium text-text-strong">{row.name}</span>
                  <span className="block text-text-muted">{formatDashboardPeriod(row)}</span>
                </th>
                <td className="py-2 pr-3 text-right align-top whitespace-nowrap tabular-nums">
                  {money(row.salesMinor)}
                </td>
                {showRefunds && (
                  <td className="py-2 text-right align-top whitespace-nowrap tabular-nums">
                    {money(row.refundsMinor)}
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </SectionCard>
  );
}
