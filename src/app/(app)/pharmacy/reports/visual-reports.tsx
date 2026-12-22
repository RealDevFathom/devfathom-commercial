'use client';
import { useEffect, useEffectEvent, useId, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import {
  BusinessChart,
  reportMoney,
  type BusinessChartPoint,
} from '@/components/dashboard/business-chart';
import { SectionCard } from '@/components/ui/section-card';
import { Stat } from '@/components/ui/stat';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { SelectField } from '@/components/ui/select-field';
import { currentFinanceQuery, financeQueryOptions } from '@/lib/pharmacy/reports/finance-query';
import { trpc } from '@/lib/trpc';
import {
  CHARTS,
  cashOrRefundChart,
  REPORT_CHARTS,
  isRankedChart,
  chartValue,
  type ChartId,
  type ChartRow,
} from '@/lib/pharmacy/visual-chart';
import {
  reportPeriod,
  REPORT_PRESETS,
  type ReportPeriod,
  type ReportPreset,
} from '@/lib/pharmacy/visual-report-period';
import { shiftPharmacyDay } from '@/lib/pharmacy/business-day';
import {
  MAX_PHARMACY_REPORT_DAYS,
  operationalReportsHref,
} from '@/lib/pharmacy/operational-reports-href';
import { VisualReportHeader } from './visual-report-header';
import { VisualReportTable } from './visual-report-table';

type Filters = { preset: ReportPreset; custom?: ReportPeriod; branchId?: string };
type ReportName = keyof typeof REPORT_CHARTS;
type Drill = {
  chart: ChartId;
  key: string;
  label: string;
  previous?: boolean;
  periodAnchor: string;
};
const isProfit = (chart: ChartId) => REPORT_CHARTS.Profit.some((id) => id === chart);
const percent = (chart: ChartId) =>
  ['importedRate', 'returnRate', 'topMargin', 'bottomMargin', 'marginDay'].includes(chart);
const unitCount = (chart: ChartId) =>
  ['returnMedicine', 'physicalReason', 'stockout', 'slowUnits'].includes(chart);
const formatter = (chart: ChartId, currency: string | null) => (v: number) =>
  percent(chart)
    ? v.toLocaleString('en', { maximumFractionDigits: 2 }) + '%'
    : unitCount(chart)
      ? v.toLocaleString('en') + ' units'
      : reportMoney(v, currency);
const isDaily = (chart: ChartId) =>
  [
    'purchaseDay',
    'cashDay',
    'creditDay',
    'stockDay',
    'importedDay',
    'importedRate',
    'salesDay',
    'returnsDay',
    'returnRate',
    'profitDay',
    'marginDay',
  ].includes(chart);
const caption: Record<ChartId, string> = {
  purchaseDay: 'Posted goods receipts, net of reversals, alongside completed sales',
  purchaseSupplier: 'Net goods receipts at posted cost by supplier',
  supplierReturn: 'Expected credit for dispatched returns, before settlement',
  stockDay:
    'Posted inventory at each business close, including stock in transit. Today shows the latest value',
  stockCategory:
    'Posted stock value by product category at period end or now, whichever is earlier',
  stockExpiry: 'Available stock at frozen unit cost. Each window includes the shorter windows',
  stockout: 'Out-of-stock alerts',
  slowUnits: 'Fewest units sold among medicines with completed sales',
  cashDay: 'Net variance on closed shifts. Positive is over, negative is short',
  cashCashier: 'Net over or short by cashier on closed shifts',
  cashShift: 'Counted cash less expected cash for each closed shift',
  creditDay: 'Charges and payments received, excluding refunds',
  creditCustomer: 'Customer accounts ranked by credit given',
  creditAge: 'Unpaid charges by time past due, including dishonoured cheques',
  importedDay: 'Daily summary totals, separate from live sales',
  importedRate: 'Imported refunds as a share of imported sales',
  importedWeekday: 'Daily summaries grouped by weekday, separate from live sales',
  salesDay: 'Completed sales after discounts',
  salesHour: 'Sales by the local hour of payment',
  salesWeekday: 'Sales by business weekday',
  salesPayment: 'Amounts received by payment method',
  salesCashier: 'Sales by the person who completed payment',
  salesCategory: 'Sales by product category',
  returnsDay: 'Refunds paid alongside completed sales',
  returnRate: 'Refunds as a share of sales',
  returnMedicine: 'Medicines with the most units returned',
  physicalReason: 'Units returned by the recorded reason',
  returnReason: 'Refund amounts by recorded reason',
  profitDay: 'Gross profit from posted sales and returns',
  marginDay: 'Posted gross profit as a share of net revenue',
  profitCategory: 'Gross profit by product category',
  topMargin: 'Highest gross margin percentages. Only products with positive net revenue are ranked',
  bottomMargin:
    'Lowest gross margin percentages. Only products with positive net revenue are ranked',
};
const rangeLabel = (p: ReportPeriod) => (p.from === p.to ? p.from : p.from + ' to ' + p.to);
const snapshot = (chart: ChartId) => ['creditAge', 'stockExpiry', 'stockout'].includes(chart);
const hasGaps = (chart: ChartId) =>
  isProfit(chart) ||
  ['importedDay', 'importedRate', 'returnRate', 'stockDay', 'cashDay'].includes(chart);
const secondary: Partial<Record<ChartId, string>> = {
  purchaseDay: 'Completed sales',
  creditDay: 'Collected',
  returnsDay: 'Completed sales',
  importedDay: 'Refunds',
  importedWeekday: 'Refunds',
};
const extraLabel = (chart: ChartId) =>
  isProfit(chart)
    ? 'Net revenue'
    : chart === 'returnRate' || chart === 'importedRate'
      ? 'Sales'
      : secondary[chart];
const headline: Partial<Record<ChartId, string>> = {
  salesDay: 'Total sales',
  returnsDay: 'Total refunds',
  profitDay: 'Gross profit',
  creditDay: 'Credit given',
  purchaseDay: 'Net purchases',
  cashDay: 'Closed shift variance',
  stockDay: 'Closing stock value',
  importedDay: 'Imported sales',
};
function baseTotal(chart: ChartId, rows?: ChartRow[]) {
  if (!rows) return null;
  if (!rows.length && chart !== 'creditDay' && chart !== 'purchaseDay') return null;
  return rows.reduce((sum, row) => sum + row.base, 0);
}
function scopeLabel(chart: ChartId, period: ReportPeriod, coverage?: ReportPeriod | null) {
  if (chart === 'stockout')
    return 'Units needed when each alert was calculated · Check Inventory for later changes';
  if (snapshot(chart)) return 'Current position';
  return (
    (coverage ? 'Imported from Abuzar · ' + rangeLabel(coverage) + ' · Selected dates · ' : '') +
    rangeLabel(period)
  );
}

function emptyChartMessage(chart: ChartId) {
  if (chart === 'stockout') return 'No recent stockout alerts for the selected branches.';
  if (snapshot(chart)) return 'No current records for the selected branches.';
  if (REPORT_CHARTS['Imported history'].some((id) => id === chart))
    return 'No imported activity for these dates and branches. Check the import range or select another branch.';
  return 'No matching activity. Try a different branch or a wider period.';
}

function total(rows: ChartRow[] | undefined, chart: ChartId) {
  if (!rows) return null;
  if (chart === 'stockDay') return rows.at(-1)?.value ?? null;
  if (!rows.length && !hasGaps(chart) && !percent(chart)) return 0;
  if (!rows.some((row) => row.value !== null)) return null;
  return chartValue(
    chart,
    rows.reduce((n, r) => n + r.amount, 0),
    rows.reduce((n, r) => n + r.base, 0)
  );
}
const TOTAL_REFRESH_MS = 30_000;
const chartQueryOptions = { retry: false, trpc: { context: { independentSection: true } } };

function useReportQuery(
  input: Exclude<Parameters<typeof trpc.pharmacyReports.visualChart.useQuery>[0], symbol>,
  enabled = true,
  figures = false
) {
  const restricted = cashOrRefundChart(input.chart);
  const result = trpc.pharmacyReports.visualChart.useQuery(input, {
    ...chartQueryOptions,
    enabled,
    ...(restricted && {
      ...financeQueryOptions,
      // The assigned total and its comparison are revalidated together on resume.
      refetchOnWindowFocus: (query) =>
        query.state.data?.financeTotalMinor === undefined ? 'always' : false,
      // Cancel pending totals when the last observer leaves, including on filter changes.
      trpc: {
        ...chartQueryOptions.trpc,
        abortOnUnmount:
          input.bucket === undefined &&
          ['cashDay', 'returnsDay', 'importedRate'].includes(input.chart),
      },
      // Non-ranked figures already observe the mounted chart's query.
      refetchOnMount: figures && !input.allRankedFigures ? false : ('always' as const),
    }),
  });
  if (!restricted) return result;
  // A failed refresh can retain the total. Use its shape for retry only, never its value.
  const hasAssignedTotal =
    enabled &&
    !result.isPaused &&
    !result.isPlaceholderData &&
    result.data?.financeTotalMinor !== undefined;
  return {
    ...currentFinanceQuery(result),
    assignedTotal: hasAssignedTotal && !result.isError,
    failedAssignedTotal: hasAssignedTotal && result.isError,
  };
}

function useChart(chart: ChartId, filters: Filters, previous = false, enabled = true) {
  return useReportQuery({ ...filters, chart, previous }, enabled);
}
type ChartQuery = ReturnType<typeof useChart>;
type ChartData = NonNullable<ChartQuery['data']>;

// Single-branch purchases, supplier totals and dispatched returns share one read.
function chartResult(chart: ChartId, data: ChartQuery['data']) {
  return data?.purchasingCharts && (chart === 'purchaseSupplier' || chart === 'supplierReturn')
    ? data.purchasingCharts[chart]
    : data;
}

function purchasingSummary(data: ChartData, currency: string | null) {
  if (!data.purchasingCharts) return null;
  const comparison = data.purchasingComparison;
  const verified = comparison?.currency === currency ? comparison : null;
  const net = verified?.netPurchasesMinor ?? null;
  const sales = verified?.completedSalesMinor ?? null;
  const credit = verified?.expectedReturnCreditMinor ?? null;
  const relation = verified?.purchasesComparedWithSales;
  const note = relation
    ? `Net purchases were ${relation === 'equal' ? 'equal to' : relation} completed sales.`
    : 'Purchases and sales could not be compared for this period.';
  const format = (value: number | null) =>
    value === null ? 'Unavailable' : reportMoney(value, currency);
  const explanation =
    'Expected credit for dispatched returns is separate from purchases and cash payments.';
  return {
    net,
    sales,
    credit: format(credit),
    note: note + ' ' + explanation,
    scope: [
      'Whole period',
      'Net purchases ' + format(net),
      'Completed sales ' + format(sales),
      'Expected return credit ' + format(credit),
      note,
      explanation,
    ].join(' · '),
  };
}

function ChangeStat({
  label,
  value,
  prior,
  compare,
  format,
  percentage = false,
}: {
  percentage?: boolean;
  label: string;
  value: number | null;
  prior: number | null;
  compare: boolean;
  format: (n: number) => string;
}) {
  const delta = value !== null && prior !== null ? value - prior : null;
  return (
    <Stat
      label={label}
      value={value === null ? '—' : format(value)}
      valueClassName="break-words text-2xl"
      deltaDirection={delta === null || delta === 0 ? 'flat' : delta > 0 ? 'up' : 'down'}
      delta={
        compare
          ? delta === null
            ? 'Comparison unavailable'
            : delta === 0
              ? 'No change'
              : (delta > 0 ? 'Up ' : 'Down ') +
                (percentage
                  ? Math.abs(delta).toLocaleString('en', { maximumFractionDigits: 2 }) +
                    ' percentage points'
                  : format(Math.abs(delta)))
          : undefined
      }
    />
  );
}
function usePreviousChart(
  chart: ChartId,
  filters: Filters,
  current: ReturnType<typeof useChart>,
  enabled: boolean
) {
  // Finance totals accept only a preset or explicit dates. Detail-capable
  // relative reports still pair their previous period at the current cutoff.
  // Keep the previous-period observer enabled while a refresh temporarily conceals
  // the assigned total. Re-enabling a stale observer would trigger a second request.
  const unanchored =
    filters.preset === 'custom' ||
    ('assignedTotal' in current && (current.assignedTotal || current.failedAssignedTotal));
  const periodAnchor =
    unanchored || current.isPlaceholderData || current.isError
      ? undefined
      : current.data?.periodAnchor;
  const priorFilters = periodAnchor ? { ...filters, periodAnchor } : filters;
  const prior = useChart(chart, priorFilters, true, enabled && (unanchored || !!periodAnchor));
  // A disabled observer can still return a cached result from an unanchored query.
  return prior.isEnabled === false || prior.isPlaceholderData
    ? { ...prior, data: undefined, isError: false as const }
    : prior;
}
function RetryNotice({
  message,
  label,
  onRetry,
}: {
  message: string;
  label: string;
  onRetry: () => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <p role="alert">{message}</p>
      <Button variant="outline" size="touch" onClick={onRetry}>
        {label}
      </Button>
    </div>
  );
}

function PaymentStat({
  filters,
  compare,
  currency,
}: {
  filters: Filters;
  compare: boolean;
  currency: string | null;
}) {
  const current = useChart('salesPayment', filters),
    prior = usePreviousChart('salesPayment', filters, current, compare);
  if (current.isError && !current.isFetching && !current.isPaused)
    return (
      <RetryNotice
        message="Payments could not be loaded."
        label="Retry payments"
        onRetry={() => current.refetch()}
      />
    );
  if (!current.data || current.isError) return <p role="status">Loading payments…</p>;
  return (
    <ChangeStat
      label="Payments received"
      value={total(current.data.rows, 'salesPayment')}
      prior={prior.isError ? null : total(prior.data?.rows, 'salesPayment')}
      compare={compare}
      format={formatter('salesPayment', currency)}
    />
  );
}
type PanelProps = {
  chart: ChartId;
  filters: Filters;
  currency: string | null;
  select: (v: Drill) => void;
};

function SecondaryChart(props: PanelProps) {
  const current = useChart(props.chart, props.filters);
  return <ChartPanel {...props} current={current} main={false} compare={false} />;
}

type ChartPanelProps = PanelProps & {
  compare: boolean;
  main: boolean;
  current: ReturnType<typeof useChart>;
};

function ChartPanel(props: ChartPanelProps) {
  const { chart, filters, current, compare, main, currency } = props;
  const prior = usePreviousChart(chart, filters, current, compare && main);
  const assignedTotal = 'assignedTotal' in current && current.assignedTotal;
  const hasAssignedQuery =
    assignedTotal || ('failedAssignedTotal' in current && current.failedAssignedTotal);
  // Disabling the observer does not cancel an in-flight comparison. Honour a
  // late denial until a deliberate retry validates the current assignment.
  const [clearedDenial, setClearedDenial] = useState<typeof prior.error>(null);
  const priorCode = prior.error?.data?.code;
  const refused =
    main &&
    prior.error !== clearedDenial &&
    (priorCode === 'FORBIDDEN' || priorCode === 'UNAUTHORIZED');
  const [blocked, setBlocked] = useState<'denied' | 'hidden' | null>(null);
  // Disabling comparison must not reveal a current response from before a refusal.
  // A first response can also arrive while the document is already hidden.
  if ((!hasAssignedQuery && blocked) || (!assignedTotal && blocked === 'hidden')) setBlocked(null);
  else if (hasAssignedQuery && refused && blocked !== 'denied') setBlocked('denied');
  else if (assignedTotal && !blocked && document.visibilityState !== 'visible')
    setBlocked('hidden');
  // Polling stops after a refusal, but a manual retry can still straddle
  // a hidden page. Keep it denied until a visible retry finishes end to end.
  const retryVersion = useRef(0);
  useEffect(() => {
    if (blocked !== 'denied') return;
    function invalidate() {
      retryVersion.current++;
    }
    document.addEventListener('visibilitychange', invalidate);
    window.addEventListener('pagehide', invalidate);
    return () => {
      invalidate();
      document.removeEventListener('visibilitychange', invalidate);
      window.removeEventListener('pagehide', invalidate);
    };
  }, [blocked]);
  const active = assignedTotal && blocked !== 'denied';
  // Read the latest comparison setting without postponing the current total's refresh.
  const refreshTotals = useEffectEvent(() => {
    if (!active || document.visibilityState !== 'visible') return;
    const validation = current.refetch({ cancelRefetch: true });
    if (compare && main) void prior.refetch({ cancelRefetch: true });
    return validation;
  });
  useEffect(() => {
    if (!active) return;
    let generation = 0;
    let hidden = document.visibilityState !== 'visible';
    function conceal() {
      hidden = true;
      generation++;
      // Remove the old amounts before the browser can snapshot the hidden page.
      flushSync(() => setBlocked('hidden'));
    }
    function resume() {
      if (!hidden || document.visibilityState !== 'visible') return;
      hidden = false;
      const ticket = ++generation;
      void refreshTotals()?.then(() => {
        if (ticket === generation) setBlocked(null);
      });
    }
    function visibility() {
      if (document.visibilityState === 'visible') resume();
      else conceal();
    }
    const timer = window.setInterval(() => void refreshTotals(), TOTAL_REFRESH_MS);
    document.addEventListener('visibilitychange', visibility);
    window.addEventListener('pagehide', conceal);
    window.addEventListener('pageshow', resume);
    return () => {
      generation++;
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', visibility);
      window.removeEventListener('pagehide', conceal);
      window.removeEventListener('pageshow', resume);
    };
  }, [active]);
  if (hasAssignedQuery && blocked === 'denied') {
    return (
      <SectionCard title={CHARTS[chart]}>
        <p role="alert">
          This chart could not be loaded.{' '}
          <Button
            variant="outline"
            onClick={async () => {
              const version = ++retryVersion.current;
              const [latest, previous] = await Promise.all([
                current.refetch(),
                compare && main ? prior.refetch() : undefined,
              ]);
              if (version !== retryVersion.current || document.visibilityState !== 'visible')
                return;
              if (!latest.isSuccess || (previous && !previous.isSuccess)) return;
              // With comparison off, only the denial observed at click time was cleared.
              setClearedDenial(prior.error);
              setBlocked(null);
            }}
          >
            Try again
          </Button>
        </p>
      </SectionCard>
    );
  }
  if (assignedTotal && blocked === 'hidden')
    return <p role="status">Loading {CHARTS[chart].toLowerCase()}…</p>;
  const currencies = chartResult(chart, current.data)?.postedCurrencies ?? [];
  const priorData = prior.isError ? undefined : prior.data;
  const priorCurrencies = priorData?.postedCurrencies ?? [];
  const differentCurrency =
    priorCurrencies.length > 1 ||
    (chart === 'purchaseDay' && priorCurrencies.length === 1 && priorCurrencies[0] !== currency) ||
    (currencies.length === 1 &&
      priorCurrencies.length === 1 &&
      currencies[0] !== priorCurrencies[0]);
  if (current.data?.financeTotalMinor !== undefined) {
    const sameScope =
      current.data.financeScope && current.data.financeScope === priorData?.financeScope;
    const cash = chart === 'cashDay';
    const imported = chart === 'importedRate';
    return (
      <SectionCard title={cash ? 'Cash variance' : imported ? 'Imported refunds' : 'Refunds'}>
        <p className="mb-4 text-sm text-text-muted">
          {cash
            ? 'Counted cash less expected cash on final daily closes'
            : imported
              ? 'Imported daily summaries'
              : 'Refunds paid'}{' '}
          · Assigned branches only · {rangeLabel(current.data.period)}
        </p>
        <ChangeStat
          label={cash ? 'Total cash variance' : 'Total refunds'}
          value={current.data.financeTotalMinor}
          prior={sameScope && !differentCurrency ? (priorData?.financeTotalMinor ?? null) : null}
          compare={compare}
          format={formatter(imported ? 'returnsDay' : chart, currency)}
        />
        {cash && current.data.financeTotalMinor === null && (
          <p className="text-sm text-text-muted">No final close for this period.</p>
        )}
        {compare && prior.isError && (
          <Button variant="ghost" onClick={() => prior.refetch()}>
            Retry comparison
          </Button>
        )}
      </SectionCard>
    );
  }
  const comparisonData =
    !compare || differentCurrency || priorData?.financeTotalMinor !== undefined
      ? undefined
      : priorData;
  if (
    !current.isError &&
    (currencies.length > 1 ||
      (chart === 'purchaseDay' && currencies.length === 1 && currencies[0] !== currency))
  )
    return (
      <SectionCard title={CHARTS[chart]}>
        <p role="status">
          The posted currency ({currencies.join(' and ')}) must be consistent across the figures.
          Choose another branch or period.
        </p>
      </SectionCard>
    );
  return (
    <ChartContent
      {...props}
      prior={prior}
      periodComparison={comparisonData}
      differentCurrency={differentCurrency}
    />
  );
}

function ChartContent({
  chart,
  filters,
  compare,
  currency,
  main,
  select,
  current,
  prior,
  periodComparison,
  differentCurrency,
}: ChartPanelProps & {
  prior: ReturnType<typeof usePreviousChart>;
  periodComparison: ReturnType<typeof useChart>['data'];
  differentCurrency: boolean;
}) {
  const chartData = current.isPlaceholderData ? undefined : chartResult(chart, current.data);
  const currencies = chartData?.postedCurrencies ?? [];
  // A failed refresh can retain the last result. Payments have their own query.
  if (current.isError && current.data)
    return (
      <SectionCard
        title={CHARTS[chart]}
        className={main ? 'min-w-0' : 'min-w-0 h-full'}
        compact={!main}
      >
        {current.isFetching || current.isPaused ? (
          <p role="status">Loading {CHARTS[chart].toLowerCase()}…</p>
        ) : (
          <RetryNotice
            message="This chart could not be loaded."
            label="Retry report"
            onRetry={() => current.refetch()}
          />
        )}
        {main && chart === 'salesDay' && (
          <div className="mt-4 mb-6 grid gap-4 sm:grid-cols-2">
            <PaymentStat key="payments" filters={filters} compare={compare} currency={currency} />
          </div>
        )}
      </SectionCard>
    );
  const rows = chartData?.rows ?? [];
  const before = periodComparison?.rows ?? [];
  const purchasing =
    chart === 'purchaseDay' && current.data ? purchasingSummary(current.data, currency) : null;
  const salesOnly = chartData?.financeSalesOnly;
  const title = salesOnly
    ? chart === 'importedWeekday'
      ? 'Imported sales by weekday'
      : 'Imported sales by day'
    : CHARTS[chart];
  const period = chartData?.period;
  // Each prior period ends the day before its branch's current start. If even the latest
  // prior end precedes the earliest current start, distinct prior spans share an end but
  // have different lengths. The same current day then maps to different prior days.
  const branchDatesOverlap =
    main &&
    period &&
    isDaily(chart) &&
    chart !== 'stockDay' &&
    periodComparison?.comparisonDates &&
    (periodComparison.period.to < period.from ||
      periodComparison.comparisonDates.length !==
        (Date.parse(period.to) - Date.parse(period.from)) / 86400000 + 1);
  const comparisonData = branchDatesOverlap ? undefined : periodComparison;
  const previousRows = new Map(before.map((row) => [row.key, row]));
  const points: BusinessChartPoint[] = [];
  // Keep daily rates on the same calendar as totals, with gaps for unavailable rates.
  if (period && isDaily(chart) && (rows.length || before.length)) {
    const currentRows = new Map(rows.map((r) => [r.key, r]));
    for (let date = period.from, i = 0; date <= period.to; date = shiftPharmacyDay(date, 1), i++) {
      const row = currentRows.get(date);
      // Branches can be in different months. Their previous windows need not be adjacent.
      let previousKey: string | undefined;
      if (main && comparisonData) {
        const { comparisonDates, period: priorPeriod } = comparisonData;
        // Stock snapshots are aligned by days back from the last close on the server.
        const candidate =
          chart === 'stockDay'
            ? shiftPharmacyDay(
                priorPeriod.to,
                (Date.parse(date) - Date.parse(period.to)) / 86400000
              )
            : comparisonDates
              ? comparisonDates[i]
              : shiftPharmacyDay(priorPeriod.from, i);
        if (candidate && candidate >= priorPeriod.from && candidate <= priorPeriod.to)
          previousKey = candidate;
      }
      const previous = previousKey ? previousRows.get(previousKey) : undefined;
      points.push({
        key: date,
        label: date,
        value: row?.value ?? (hasGaps(chart) ? null : 0),
        previous: previous?.value ?? (previousKey && !hasGaps(chart) ? 0 : null),
        previousKey,
        secondary: row?.base ?? (hasGaps(chart) ? null : 0),
      });
    }
  } else
    for (const row of rows)
      points.push({ key: row.key, label: row.label, value: row.value, secondary: row.base });
  const priorCurrency =
    chart === 'profitDay' && points.some((point) => point.previous != null)
      ? comparisonData?.postedCurrencies?.[0]
      : undefined;
  const format = formatter(
    chart,
    chart === 'supplierReturn'
      ? (chartData?.supplierCreditCurrency ?? null)
      : (currencies[0] ?? priorCurrency ?? currency)
  );
  function retryChart() {
    void current.refetch();
    if (!main || !compare || !prior.isError) return;
    if ('failedAssignedTotal' in current && current.failedAssignedTotal)
      void prior.refetch({ cancelRefetch: false });
  }
  const excluded = chartData?.excludedLines ?? 0;
  return (
    <SectionCard title={title} className={main ? 'min-w-0' : 'min-w-0 h-full'} compact={!main}>
      {!chartData ? (
        current.isError ? (
          <p role="alert">
            {current.error?.data?.code === 'BAD_REQUEST'
              ? current.error.message
              : 'This chart could not be loaded.'}{' '}
            <Button variant="outline" onClick={retryChart}>
              Try again
            </Button>
          </p>
        ) : (
          <p aria-busy="true" className="min-h-56 text-sm text-text-muted">
            Loading {CHARTS[chart].toLowerCase()}…
          </p>
        )
      ) : (
        <>
          <p className="mb-4 text-sm text-text-muted">
            {caption[chart]} · {scopeLabel(chart, chartData.period, chartData.coverage)}.
          </p>
          {main && (
            <div
              className={
                purchasing ? 'mb-3 grid gap-4 md:grid-cols-3' : 'mb-6 grid gap-4 sm:grid-cols-2'
              }
            >
              <ChangeStat
                label={headline[chart] ?? CHARTS[chart]}
                value={purchasing ? purchasing.net : total(rows, chart)}
                prior={total(periodComparison?.rows, chart)}
                compare={compare}
                format={format}
              />
              {chart === 'salesDay' ? (
                <PaymentStat
                  key="payments"
                  filters={filters}
                  compare={compare}
                  currency={currency}
                />
              ) : chart === 'profitDay' || chart === 'returnsDay' ? (
                <ChangeStat
                  percentage
                  label={chart === 'returnsDay' ? 'Return rate' : 'Gross margin'}
                  value={total(rows, chart === 'returnsDay' ? 'returnRate' : 'marginDay')}
                  prior={total(
                    periodComparison?.rows,
                    chart === 'returnsDay' ? 'returnRate' : 'marginDay'
                  )}
                  compare={compare}
                  format={formatter('returnRate', currency)}
                />
              ) : secondary[chart] && !salesOnly ? (
                <ChangeStat
                  label={secondary[chart]!}
                  value={purchasing ? purchasing.sales : baseTotal(chart, chartData.rows)}
                  prior={baseTotal(chart, periodComparison?.rows)}
                  compare={compare}
                  format={format}
                />
              ) : null}
              {purchasing && (
                <Stat
                  label="Expected return credit"
                  value={purchasing.credit}
                  valueClassName="break-words text-2xl"
                />
              )}
            </div>
          )}
          {chart === 'purchaseDay' && (
            <p role="note" className="mb-4 text-sm text-text-muted">
              {purchasing?.note ??
                'Choose one branch to compare net purchases with completed sales.'}
            </p>
          )}
          {isProfit(chart) && (
            <p role="note" className="mb-3 text-sm text-text-muted">
              {excluded} {excluded === 1 ? 'line' : 'lines'} excluded because the sale or return has
              no ledger posting.
            </p>
          )}
          {compare && main && differentCurrency && (
            <p className="text-sm text-text-muted">
              The two periods have different posted currencies. A monetary comparison is
              unavailable.
            </p>
          )}
          {branchDatesOverlap && (
            <p role="note" className="mb-3 text-sm text-text-muted">
              Branch dates overlap. Choose one branch to compare individual days.
            </p>
          )}
          {compare && main && prior.isError && (
            <p role="status">
              The previous period could not be loaded.{' '}
              <Button variant="ghost" onClick={() => prior.refetch()}>
                Retry comparison
              </Button>
            </p>
          )}
          <BusinessChart
            title={title}
            points={points}
            empty={emptyChartMessage(chart)}
            format={format}
            line={isDaily(chart)}
            comparison={compare && main && !!comparisonData}
            secondaryLabel={salesOnly ? undefined : secondary[chart]}
            unitScale={percent(chart) || unitCount(chart) ? 1 : 100}
            onSelectPrevious={
              main && comparisonData
                ? (p) => {
                    if (p.previousKey)
                      select({
                        chart,
                        key: p.previousKey,
                        label: p.previousKey + ' (previous period)',
                        previous: true,
                        periodAnchor: comparisonData.periodAnchor,
                      });
                  }
                : undefined
            }
            onSelect={(p) =>
              select({
                chart,
                key: p.key!,
                label: p.label,
                periodAnchor: chartData.periodAnchor,
              })
            }
          />
          {main && compare && periodComparison && (
            <p className="mt-2 text-xs text-text-muted">
              Previous period · {rangeLabel(periodComparison.period)}
            </p>
          )}
        </>
      )}
    </SectionCard>
  );
}
function DetailPanel({
  selection,
  filters,
  currency,
  close,
}: {
  selection: Drill;
  filters: Filters;
  currency: string | null;
  close: () => void;
}) {
  const [offset, setOffset] = useState(0);
  const q = useReportQuery({
    ...filters,
    chart: selection.chart,
    bucket: selection.key,
    previous: selection.previous,
    periodAnchor: selection.periodAnchor,
    offset,
  });
  const currencies = q.data?.postedCurrencies ?? [];
  if (
    currencies.length > 1 ||
    (selection.chart === 'purchaseDay' && currencies.length === 1 && currencies[0] !== currency)
  )
    return (
      <Button variant="outline" onClick={close}>
        Incompatible currencies. Close details
      </Button>
    );
  const canRetry = q.isError && !q.isFetching && !q.isPaused;
  function showPage(button: HTMLElement, nextOffset: number) {
    // The current button can disappear. Keep Escape available without moving focus on arrival.
    button.closest<HTMLElement>('#visual-report-details')?.focus();
    if (nextOffset === offset) void q.refetch({ cancelRefetch: false });
    else setOffset(nextOffset);
  }
  const postedCurrency =
    selection.chart === 'supplierReturn'
      ? (q.data?.supplierCreditCurrency ?? null)
      : (currencies[0] ?? currency);
  const amount = (v: number) =>
    unitCount(selection.chart) ? v + ' units' : reportMoney(v, postedCurrency);
  return (
    <SectionCard
      className="wrap-anywhere"
      title={CHARTS[selection.chart] + ' · ' + selection.label}
      actions={
        <Button variant="outline" onClick={close}>
          Close details
        </Button>
      }
    >
      {!q.data || q.isError ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status">{canRetry ? 'The records could not be loaded.' : 'Loading records…'}</p>
          {canRetry && (
            <Button
              variant="outline"
              size="touch"
              onClick={(event) => showPage(event.currentTarget, offset)}
            >
              Retry records
            </Button>
          )}
          {canRetry && offset > 0 && (
            <Button
              variant="outline"
              size="touch"
              onClick={(event) => showPage(event.currentTarget, offset - 50)}
            >
              Previous records
            </Button>
          )}
        </div>
      ) : (
        <>
          <p className="text-sm text-text-muted">
            Records · {scopeLabel(selection.chart, q.data.period, q.data.coverage)}
          </p>
          <ul className="divide-y divide-border-subtle">
            {q.data.rows.map((row) => (
              <li className="flex flex-wrap justify-between gap-2 py-2" key={row.key}>
                <span className="min-w-0 break-words">{row.label}</span>
                <span className="tabular-nums">
                  {row.excluded ? 'Excluded' : amount(row.amount)}
                  {!q.data?.financeSalesOnly && extraLabel(selection.chart) && row.base !== 0
                    ? ' · ' +
                      extraLabel(selection.chart) +
                      ' ' +
                      reportMoney(row.base, postedCurrency)
                    : ''}
                </span>
              </li>
            ))}
          </ul>
          {!q.data.rows.length && <p>No matching records for this group.</p>}
          {(offset > 0 || q.data.more) && (
            <div className="flex flex-wrap gap-2">
              <Button
                variant="outline"
                disabled={!offset}
                onClick={(event) => showPage(event.currentTarget, offset - 50)}
              >
                Previous records
              </Button>
              <Button
                variant="outline"
                disabled={!q.data.more}
                onClick={(event) => showPage(event.currentTarget, offset + 50)}
              >
                Next records
              </Button>
            </div>
          )}
        </>
      )}
    </SectionCard>
  );
}
type FiguresProps = PanelProps & { branchLabel: string; purchasing?: ChartQuery };

function Figures(props: FiguresProps) {
  if (props.purchasing) return <FiguresResult {...props} q={props.purchasing} />;
  return isRankedChart(props.chart) && props.filters.preset !== 'custom' ? (
    <RelativeRankedFigures {...props} />
  ) : (
    <FiguresTable {...props} />
  );
}

function RelativeRankedFigures(props: FiguresProps) {
  // Observe the selected chart without refetching its top ten across a business-day cutoff.
  const current = useChart(props.chart, props.filters, false, false);
  if (current.isError && !current.isFetching && !current.isPaused)
    return (
      <RetryNotice
        message="Figures could not be loaded."
        label="Retry figures"
        onRetry={() => current.refetch()}
      />
    );
  if (current.isError || current.isPlaceholderData || !current.data?.periodAnchor)
    return <p role="status">Loading figures…</p>;
  const filters = { ...props.filters, periodAnchor: current.data.periodAnchor };
  return <FiguresTable {...props} filters={filters} />;
}

function FiguresTable(props: FiguresProps) {
  const { chart, filters } = props;
  const ranked = isRankedChart(chart);
  const q = useReportQuery(
    { ...filters, chart, previous: false, ...(ranked ? { allRankedFigures: true as const } : {}) },
    true,
    true
  );
  return <FiguresResult {...props} q={q} />;
}

function FiguresResult({
  chart,
  currency,
  branchLabel,
  select,
  q,
}: FiguresProps & { q: ChartQuery }) {
  const ranked = isRankedChart(chart);
  // Ranked figures load separately, so the chart cannot retry their first request.
  if (q.isError && (ranked || q.data))
    return q.isFetching || q.isPaused ? (
      <p role="status">Loading figures…</p>
    ) : (
      <RetryNotice
        message="Figures could not be loaded."
        label="Retry figures"
        onRetry={() => q.refetch()}
      />
    );
  if (!q.data || q.isPlaceholderData)
    return <p role="status">{q.isError ? 'Figures could not be loaded.' : 'Loading figures…'}</p>;
  if (q.data.financeTotalMinor !== undefined) return null;
  const data = chartResult(chart, q.data)!;
  const currencies = data.postedCurrencies ?? [];
  if (
    currencies.length > 1 ||
    (chart === 'purchaseDay' && currencies.length === 1 && currencies[0] !== currency)
  )
    return <p role="status">Choose one posted currency before viewing or exporting amounts.</p>;
  const postedCurrency =
    chart === 'supplierReturn' ? data.supplierCreditCurrency : (currencies[0] ?? currency);
  const { periodAnchor } = data;
  const summary = purchasingSummary(q.data, currency);
  return (
    <VisualReportTable
      rows={data.rows}
      periodExcludedLines={isProfit(chart) ? data.excludedLines : undefined}
      ranking={
        ranked
          ? chart === 'bottomMargin' || chart === 'slowUnits'
            ? 'lowest'
            : 'highest'
          : undefined
      }
      rankingTruncated={data.rankingTruncated}
      unit={percent(chart) ? 'percent' : unitCount(chart) ? 'units' : 'money'}
      currency={postedCurrency}
      title={q.data.financeSalesOnly ? 'Imported sales' : CHARTS[chart]}
      scope={[branchLabel, scopeLabel(chart, data.period, data.coverage), summary?.scope]
        .filter(Boolean)
        .join(' · ')}
      format={formatter(chart, postedCurrency)}
      extra={
        !q.data.financeSalesOnly && extraLabel(chart)
          ? {
              label: extraLabel(chart)!,
              format: (r) => reportMoney(r.base, postedCurrency),
            }
          : undefined
      }
      select={(row) => select({ chart, key: row.key, label: row.label, periodAnchor })}
    />
  );
}
export function VisualReports({
  branches,
  initialBranch,
  initialPeriod,
  today,
  currency,
  initialReport,
  access = {},
}: {
  access?: Partial<Record<ReportName, boolean>>;
  branches: { id: string; name: string; today?: string }[];
  initialBranch?: string;
  initialPeriod?: ReportPeriod;
  today: string;
  currency: string | null;
  initialReport: ReportName;
}) {
  const [report, setReport] = useState(initialReport),
    [branch, setBranch] = useState(initialBranch ?? ''),
    [preset, setPreset] = useState<ReportPreset>(initialPeriod ? 'custom' : 'month');
  const [custom, setCustom] = useState(initialPeriod ?? reportPeriod('month', today)),
    [compare, setCompare] = useState(true);
  const [selection, setSelection] = useState<(Drill & { purchasingScope?: string }) | null>(null),
    [table, setTable] = useState<ChartId>(REPORT_CHARTS[report][0]);
  // A refreshed directory can replace the only available branch. Keep its identity
  // in every purchasing query key, even if the comparison itself is unavailable.
  const branchId =
    branch || (report === 'Purchasing' && branches.length === 1 ? branches[0]?.id : undefined);
  const filters = {
    preset,
    ...(preset === 'custom' ? { custom } : {}),
    ...(branchId ? { branchId } : {}),
  };
  // A refreshed directory can omit a branch chosen locally without remounting this view.
  const scopedBranches = branch ? branches.filter((item) => item.id === branch) : branches;
  const branchUnavailable = !!branch && scopedBranches.length === 0;
  const purchasingDenied = report === 'Purchasing' && access.Purchasing === false;
  const branchLabel = branchId
    ? (scopedBranches[0]?.name ?? 'Branch unavailable')
    : 'All available branches';
  const errorId = useId();
  let error = '';
  let period: ReportPeriod | undefined;
  if (purchasingDenied) {
    error = 'Purchasing is no longer available. Choose another report.';
  } else if (branchUnavailable) {
    error = 'This branch is no longer available. Choose another branch or all available branches.';
  } else {
    try {
      // Until the chart resolves, use the business dates of the selected branches
      // at page load. Branches with different closing hours can span two dates.
      const days = scopedBranches.map((item) => item.today ?? today).sort();
      const first = reportPeriod(preset, days[0] ?? today, custom);
      const last = reportPeriod(preset, days.at(-1) ?? today, custom);
      period = { from: first.from, to: last.to };
    } catch (e) {
      error = (e as Error).message;
    }
  }
  const dateError = !!error && !branchUnavailable && !purchasingDenied;
  const charts = REPORT_CHARTS[report];
  const current = useChart(charts[0], filters, false, !error);
  const purchasing =
    report === 'Purchasing' && (scopedBranches.length === 1 || current.data?.purchasingCharts)
      ? current
      : undefined;
  // The accessible directory can change while an all-branches result is cached.
  if (purchasing?.data && !error && !purchasing.isError && !purchasing.isPlaceholderData) {
    const { purchasingCharts, purchasingComparison } = purchasing.data;
    if (
      !purchasingCharts ||
      scopedBranches.length !== 1 ||
      (purchasingComparison && purchasingComparison.branchId !== scopedBranches[0]?.id)
    ) {
      error = 'The purchasing scope changed. Select a branch or reload the report.';
      period = undefined;
    }
  }
  const showDetails =
    !cashOrRefundChart(charts[0]) || (current.data && current.data.financeTotalMinor === undefined);
  const visibleTable =
    current.data?.financeSalesOnly && table === 'importedRate' ? 'importedDay' : table;
  // A preset can cross a business-day boundary after the page was opened.
  if (
    period &&
    preset !== 'custom' &&
    current.data &&
    !current.isError &&
    !current.isPlaceholderData
  )
    period = current.data.period;
  const tooLong =
    period &&
    Date.parse(period.to) - Date.parse(period.from) >= MAX_PHARMACY_REPORT_DAYS * 86_400_000;
  // Previous-period and multi-branch supplier drills can have their own anchor.
  // Tie their lifetime to the successful main read that opened them.
  const purchasingScope =
    report === 'Purchasing' &&
    !current.isError &&
    !current.isPlaceholderData &&
    current.data?.periodAnchor
      ? JSON.stringify([scopedBranches.map(({ id }) => id), current.data.periodAnchor])
      : undefined;
  const showSelection =
    !(current.data?.financeSalesOnly && selection?.chart === 'importedRate') &&
    (report !== 'Purchasing' ||
      (!!purchasingScope && selection?.purchasingScope === purchasingScope));
  const origin = useRef<HTMLElement | null>(null);
  function closeDetails() {
    setSelection(null);
    requestAnimationFrame(() => origin.current?.focus());
  }
  function select(row: Drill) {
    origin.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setSelection({ ...row, purchasingScope });
    requestAnimationFrame(() => document.getElementById('visual-report-details')?.focus());
  }
  const content = (
    <div className="min-w-0 space-y-5" data-report-print>
      <div className="space-y-4 print:hidden">
        <nav aria-label="Visual reports" className="flex flex-wrap gap-2">
          {(Object.keys(REPORT_CHARTS) as ReportName[])
            .filter((name) => access[name] ?? ['Sales', 'Returns', 'Profit'].includes(name))
            .map((name) => (
              <Button
                key={name}
                variant={report === name ? 'default' : 'outline'}
                aria-pressed={report === name}
                onClick={() => {
                  setReport(name);
                  setSelection(null);
                  setTable(REPORT_CHARTS[name][0]);
                }}
              >
                {name}
              </Button>
            ))}
        </nav>
        <div className="flex flex-wrap items-end gap-4">
          <label className="min-w-36 text-sm font-medium">
            Period
            <SelectField
              value={preset}
              onChange={(e) => {
                setPreset(e.target.value as ReportPreset);
                setSelection(null);
              }}
            >
              {Object.entries(REPORT_PRESETS).map(([id, name]) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
            </SelectField>
          </label>
          <label className="min-w-40 max-w-full text-sm font-medium">
            Branch
            <SelectField
              value={branch}
              aria-invalid={branchUnavailable || undefined}
              aria-describedby={branchUnavailable ? errorId : undefined}
              onChange={(e) => {
                setBranch(e.target.value);
                setSelection(null);
              }}
            >
              {branchUnavailable && (
                <option value={branch} disabled>
                  {branchLabel}
                </option>
              )}
              <option value="">All available branches</option>
              {branches.map((b) => (
                <option key={b.id} value={b.id}>
                  {b.name}
                </option>
              ))}
            </SelectField>
          </label>
          {preset === 'custom' &&
            (['from', 'to'] as const).map((key) => (
              <label key={key} className="text-sm">
                {key === 'from' ? 'From' : 'To'}
                <Input
                  type="date"
                  value={custom[key]}
                  aria-invalid={dateError || undefined}
                  aria-describedby={dateError ? errorId : undefined}
                  onChange={(e) => {
                    setCustom({ ...custom, [key]: e.target.value });
                    setSelection(null);
                  }}
                />
              </label>
            ))}
          <label className="flex min-h-11 items-center gap-2 text-sm">
            <Switch
              checked={compare}
              onCheckedChange={(checked) => {
                setCompare(checked);
                if (!checked && selection?.previous) setSelection(null);
              }}
            />
            Compare with previous period
          </label>
        </div>
      </div>
      {error ? (
        <p id={errorId} role="alert">
          {error}
        </p>
      ) : (
        <>
          <div className="space-y-5 print:hidden">
            <ChartPanel
              chart={charts[0]}
              current={current}
              filters={filters}
              compare={compare}
              currency={currency}
              main
              select={select}
            />
            {showDetails && (
              <div className="grid min-w-0 gap-4 lg:grid-cols-2">
                {charts.slice(1).map((chart) => {
                  const props = { chart, filters, currency, select };
                  if (!purchasing) return <SecondaryChart key={chart} {...props} />;
                  if (purchasing.isError || !purchasing.data?.purchasingCharts) return null;
                  return (
                    <ChartPanel
                      key={chart}
                      {...props}
                      current={purchasing}
                      main={false}
                      compare={false}
                    />
                  );
                })}
              </div>
            )}
          </div>
          {showDetails && (
            <>
              {selection && showSelection && (
                <div
                  id="visual-report-details"
                  onKeyDown={(e) => {
                    if (e.key === 'Escape') closeDetails();
                  }}
                  tabIndex={-1}
                  className="print:hidden"
                >
                  <DetailPanel
                    key={JSON.stringify([
                      selection.chart,
                      selection.key,
                      selection.previous,
                      selection.periodAnchor,
                    ])}
                    selection={selection}
                    filters={filters}
                    currency={currency}
                    close={closeDetails}
                  />
                </div>
              )}
              <label className="block max-w-sm text-sm font-medium print:hidden">
                Figures to show
                <SelectField
                  value={visibleTable}
                  onChange={(e) => setTable(e.target.value as ChartId)}
                >
                  {charts
                    .filter((id) => !current.data?.financeSalesOnly || id !== 'importedRate')
                    .map((id) => (
                      <option key={id} value={id}>
                        {current.data?.financeSalesOnly
                          ? id === 'importedWeekday'
                            ? 'Imported sales by weekday'
                            : 'Imported sales by day'
                          : CHARTS[id]}
                      </option>
                    ))}
                </SelectField>
              </label>
              <Figures
                key={visibleTable}
                chart={visibleTable}
                purchasing={purchasing}
                filters={filters}
                branchLabel={branchLabel}
                currency={currency}
                select={select}
              />
            </>
          )}
        </>
      )}
    </div>
  );
  return (
    <>
      <VisualReportHeader
        href={
          period && !tooLong
            ? operationalReportsHref({ branch: branchId ?? '', ...period })
            : undefined
        }
        errorId={error ? errorId : undefined}
        reason={
          tooLong
            ? `Choose a period of ${MAX_PHARMACY_REPORT_DAYS} days or less to open operational reports.`
            : undefined
        }
      />
      {content}
    </>
  );
}
