import { createHash } from 'node:crypto';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { workspaceTimezone } from '@/lib/timezone';
import { pharmacyBusinessDay, pharmacyBusinessDayRange, shiftPharmacyDay } from './business-day';
import {
  previousReportPeriod,
  reportPeriod,
  type ReportPeriod,
  type ReportPreset,
} from './visual-report-period';
import { cashVarianceSql, refundTotalSql, safeMinor } from './reports';
import { pharmacyBranchWindowSql } from './business-day-sql';
import { receiptLabel } from './visual-report-receipt';
import { physicalReturnLines } from './visual-report-returns';
import { importedTradeBranch, readImportedTradeWindow } from './imported-trade';
import { creditFacts } from './visual-credit-query';
import {
  purchaseFacts,
  cashFacts,
  stockActivityFacts,
  stockValueFacts,
  STOCK_LINE_LIMIT,
} from './visual-operations-query';
import { profitFacts, visualDays } from './visual-profit-query';
import {
  REPORT_CHARTS,
  RANKED_FIGURE_LIMIT,
  isRankedChart,
  chartValue,
  type ChartId,
  type ChartRow,
} from './visual-chart';
import { reportSaleLineJoin, reportSaleLineMinor } from './trading-report-sql';

type Branch = { id: string; businessDayEndsAtHistory?: unknown };
type ChartInput = {
  chart: ChartId;
  preset: ReportPreset;
  custom?: ReportPeriod;
  previous?: boolean;
  allRankedFigures?: true;
  bucket?: string;
  periodAnchor?: string;
  offset?: number;
};
type Row = {
  size?: bigint;
  currencies: string[] | null;
  periodExcluded?: bigint;
  included: bigint;
  key: string;
  label: string;
  amount: bigint;
  base: bigint;
  excluded: bigint;
};
const sql = Prisma.sql;

function saleFacts(chart: ChartId, zone: string, branchSuffix: Prisma.Sql) {
  let key = sql`s."businessDate"::text`;
  let label = key;
  let joins = Prisma.empty;
  if (chart === 'salesHour') {
    key =
      label = sql`COALESCE(to_char((s."completedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${zone}, 'HH24:00'), 'Time unknown')`;
  } else if (chart === 'salesWeekday') {
    key = sql`EXTRACT(ISODOW FROM s."businessDate")::int::text`;
    label = sql`to_char(s."businessDate", 'FMDay')`;
  } else if (chart === 'salesCategory') {
    key = label = sql`COALESCE(initcap(replace(m."productFamily"::text,'_',' ')), 'Uncategorised')`;
  } else if (chart === 'salesCashier') {
    joins = sql`LEFT JOIN LATERAL (SELECT e."actorId" FROM pharmacy_sale_events e
      WHERE e."organizationId"=s."organizationId" AND e."branchId"=s."branchId" AND e."saleId"=s.id AND e.kind='COMPLETED'
      ORDER BY e."occurredAt" DESC,e.id DESC LIMIT 1) completion ON TRUE
      LEFT JOIN users u ON u."organizationId"=s."organizationId" AND u.id=COALESCE(completion."actorId",s."createdByUserId")`;
    key = sql`COALESCE(completion."actorId",s."createdByUserId")`;
    label = sql`COALESCE(u.name, 'Unknown cashier')`;
  }
  const returns = chart === 'returnRate' || chart === 'returnsDay' || chart === 'purchaseDay';
  return sql`SELECT ${key} AS key, ${label} AS label, l.id AS ref,
    concat(${receiptLabel}, ' · ',m."productName"${branchSuffix}) AS detail,
    ${returns ? sql`0` : reportSaleLineMinor}::bigint AS amount, ${returns ? reportSaleLineMinor : sql`0`}::bigint AS base, 0 AS excluded
    FROM bounds b JOIN pharmacy_sales s ON s."organizationId"=${org} AND s."branchId"=b.id
      AND s.status='COMPLETED' AND s."businessDate">=b.first AND s."businessDate"<b.stop
    JOIN pharmacy_sale_lines l ON ${reportSaleLineJoin}
    LEFT JOIN pharmacy_medicines m ON m."organizationId"=l."organizationId" AND m.id=l."medicineId"
    ${joins}`;
}

const org = sql`current_setting('app.current_organization_id',true)`;

function chartFacts(chart: ChartId, zone: string, branchSuffix: Prisma.Sql) {
  if (chart === 'salesPayment')
    return sql`SELECT t.type::text AS key, initcap(replace(t.type::text,'_',' ')) AS label,
    t.id AS ref,concat('Payment · ',${receiptLabel}${branchSuffix}) AS detail,t."amountMinor"::bigint AS amount,0::bigint AS base,0 AS excluded
    FROM bounds b JOIN pharmacy_tenders t ON t."organizationId"=${org} AND t."branchId"=b.id
    AND t."businessDate">=b.first AND t."businessDate"<b.stop
    LEFT JOIN pharmacy_sales s ON s."organizationId"=t."organizationId" AND s."branchId"=t."branchId" AND s.id=t."saleId"`;
  if (chart === 'returnMedicine' || chart === 'physicalReason') {
    const reason = sql`COALESCE(NULLIF(trim(reason),''),'No reason recorded')`;
    return sql`SELECT ${chart === 'returnMedicine' ? sql`"medicineId"` : reason} AS key,
      ${chart === 'returnMedicine' ? sql`"productName"` : reason} AS label,id AS ref,
      concat("productName",' · ',reason) AS detail,units::bigint AS amount,0::bigint AS base,0 AS excluded
      FROM (${physicalReturnLines}) physical`;
  }
  if (chart === 'returnReason' || chart === 'returnsDay' || chart === 'returnRate') {
    const group =
      chart === 'returnReason'
        ? sql`COALESCE(NULLIF(trim(r.reason),''),'No reason recorded')`
        : sql`r."businessDate"::text`;
    const refunds = sql`SELECT ${group} AS key,${group} AS label,r.id AS ref,concat('Refund · ',r.reason) AS detail,
      r."amountMinor"::bigint AS amount,0::bigint AS base,0 AS excluded
      FROM bounds b JOIN pharmacy_refunds r ON r."organizationId"=${org} AND r."branchId"=b.id
      AND r."businessDate">=b.first AND r."businessDate"<b.stop`;
    return chart === 'returnReason'
      ? refunds
      : sql`${refunds} UNION ALL ${saleFacts(chart, zone, branchSuffix)}`;
  }
  return saleFacts(chart, zone, branchSuffix);
}

export async function readVisualChart(
  db: ScopedDb,
  branches: Branch[],
  timeZone: string | undefined | null,
  input: ChartInput,
  now = new Date(),
  organizationId?: string,
  projection?: 'total' | 'imported-sales'
): Promise<{
  period: ReportPeriod;
  periodAnchor: string;
  coverage: ReportPeriod | null;
  comparisonDates?: string[];
  financeTotalMinor?: number | null;
  financeScope?: string;
  financeSalesOnly?: boolean;
  excludedLines: number;
  postedCurrencies: string[];
  more: boolean;
  rankingTruncated: boolean;
  rows: ChartRow[];
}> {
  if (!branches.length) throw new RangeError('A report needs at least one permitted branch.');
  const zone = workspaceTimezone(timeZone);
  // Resolve comparisons, drill-downs and expanded rankings at the chart's original instant.
  // Only dates are pinned. Permission checks and current inventory still use the live clock.
  const drill = input.bucket !== undefined;
  const ranked = !drill && isRankedChart(input.chart);
  const expanded = ranked && input.allRankedFigures === true;
  const canAnchor = drill || input.previous || (expanded && input.preset !== 'custom');
  const anchor = input.periodAnchor === undefined ? now : new Date(input.periodAnchor);
  if (input.periodAnchor !== undefined && (!canAnchor || !Number.isFinite(+anchor) || anchor > now))
    throw new RangeError('Choose a valid report time for these details.');
  // A second branch's cutoff must not shift the dates paired with the archive's daily rows.
  const archiveBranch =
    organizationId && REPORT_CHARTS['Imported history'].some((id) => id === input.chart)
      ? importedTradeBranch(organizationId, branches)
      : undefined;
  const currentWindows: [string, string, string][] = [];
  const windows = (archiveBranch ? [archiveBranch] : branches).map((branch) => {
    const clock = { timeZone: zone, dayEnd: branch.businessDayEndsAtHistory };
    const current = reportPeriod(input.preset, pharmacyBusinessDay(clock, anchor), input.custom);
    if (projection === 'total') currentWindows.push([branch.id, current.from, current.to]);
    const period = input.previous ? previousReportPeriod(current) : current;
    const range = pharmacyBusinessDayRange(period.from, period.to, clock);
    return {
      id: branch.id,
      first: period.from,
      last: period.to,
      stop: shiftPharmacyDay(period.to, 1),
      start_at: range.from.toISOString(),
      stop_at: range.to.toISOString(),
    };
  });
  const period = {
    from: windows.map((w) => w.first).sort()[0]!,
    to: windows
      .map((w) => w.last)
      .sort()
      .at(-1)!,
  };
  const salesOnly = projection === 'imported-sales';
  if (projection === 'total') {
    if (drill || !['cashDay', 'returnsDay', 'importedRate'].includes(input.chart))
      throw new RangeError('Choose a cash or refund total.');
    const summary = {
      // Independent reads can straddle a reassignment or a business-day cutoff.
      // Both periods must refer to the same current dates for each participating branch.
      financeScope: createHash('sha256')
        .update(
          JSON.stringify([
            organizationId,
            input.chart,
            branches.map((branch) => branch.id).sort(),
            currentWindows.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
          ])
        )
        .digest('hex'),
      period,
      periodAnchor: anchor.toISOString(),
      coverage: null,
      comparisonDates: undefined,
      excludedLines: 0,
      postedCurrencies: [],
      more: false,
      rankingTruncated: false,
      rows: [],
    };
    if (input.chart === 'importedRate') {
      if (!organizationId) throw new RangeError('Choose an authorized workspace.');
      const archive = await readImportedTradeWindow(organizationId, windows);
      return {
        ...summary,
        financeTotalMinor: safeMinor(
          archive?.days.reduce((sum, day) => sum + BigInt(day.refundsMinor), BigInt(0))
        ),
      };
    }
    const ids = Prisma.join(windows.map((w) => w.id));
    const cash = input.chart === 'cashDay';
    const selected = pharmacyBranchWindowSql(
      windows.map((w) => ({ branchIds: [w.id], from: new Date(w.first), to: new Date(w.stop) })),
      cash ? sql`c."branchId"` : sql`r."branchId"`,
      cash ? sql`c."businessDate"` : sql`r."businessDate"`
    );
    const column = cash
      ? sql`${cashVarianceSql(ids, selected)} AS "cashVarianceMinor"`
      : sql`${refundTotalSql(ids, selected)} AS "refundsMinor"`;
    const [total] = await db.$queryRaw<
      { cashVarianceMinor?: bigint | null; refundsMinor?: bigint }[]
    >(sql`SELECT ${column}`);
    return {
      ...summary,
      financeTotalMinor: safeMinor(cash ? total?.cashVarianceMinor : total?.refundsMinor),
    };
  }
  const profit = REPORT_CHARTS.Profit.some((id) => id === input.chart);
  const { chart } = input;
  const stockValue = chart === 'stockDay' || chart === 'stockCategory';
  const purchases = chart === 'purchaseDay' || chart === 'purchaseSupplier';
  const days = ['stockDay', 'purchaseDay', 'creditDay', 'creditCustomer'].includes(chart)
    ? visualDays(windows, branches, zone)
    : [];
  // A balance is a snapshot, not a flow. When branches are on different business
  // dates, align their closing points by days back from their own last close. Never
  // label the last branch to close as the entire business's stock value.
  if (chart === 'stockDay') {
    const offsets = new Map(
      windows.map((w) => [w.id, (Date.parse(period.to) - Date.parse(w.last)) / 86400000])
    );
    for (const d of days) d.day = shiftPharmacyDay(d.day, offsets.get(d.id)!);
  }
  const stockActivity = !stockValue && REPORT_CHARTS.Stock.some((id) => id === chart);
  const showBranch =
    drill &&
    windows.length > 1 &&
    (profit ||
      stockActivity ||
      REPORT_CHARTS.Sales.some((id) => id === chart) ||
      ['purchaseDay', 'returnsDay', 'returnRate'].includes(chart));
  const branchSuffix = !showBranch
    ? Prisma.empty
    : chart === 'stockExpiry'
      ? sql`, w.receipt_suffix`
      : sql`, b.receipt_suffix`;
  let coverage: ReportPeriod | null = null;
  async function selectFacts() {
    if (profit) return profitFacts(chart, windows, branches, zone, input.bucket !== undefined);
    if (stockValue) return stockValueFacts(chart, now);
    if (stockActivity) return stockActivityFacts(chart, branchSuffix);
    if (REPORT_CHARTS['Cash and shifts'].some((id) => id === chart)) return cashFacts(chart);
    if (REPORT_CHARTS['Customers and credit'].some((id) => id === chart))
      return creditFacts(
        db,
        chart,
        branches.map((b) => b.id),
        days
      );
    if (chart === 'purchaseDay')
      return sql`${purchaseFacts(chart)} UNION ALL SELECT sales.*,NULL::text AS currency FROM (${saleFacts(chart, zone, branchSuffix)}) sales`;
    if (chart === 'purchaseSupplier' || chart === 'supplierReturn') return purchaseFacts(chart);
    if (REPORT_CHARTS['Imported history'].some((id) => id === chart)) {
      if (!organizationId) throw new RangeError('Choose an authorized workspace.');
      const archive = await readImportedTradeWindow(organizationId, windows);
      coverage = archive?.coverage ?? null;
      const days = archive?.days ?? [];
      const rows = salesOnly ? days.map(({ date, salesMinor }) => ({ date, salesMinor })) : days;
      const rate = chart === 'importedRate';
      // Imported dates already represent branch business days. Keep the date as the drill reference.
      const weekday = chart === 'importedWeekday';
      const key = weekday ? sql`EXTRACT(ISODOW FROM d.date::date)::int::text` : sql`d.date`;
      const label = weekday ? sql`to_char(d.date::timestamp, 'FMDay')` : key;
      return sql`SELECT ${key} AS key,${label} AS label,d.date AS ref,concat('Abuzar daily summary · ',d.date) AS detail,
        ${rate ? sql`"refundsMinor"` : sql`"salesMinor"`} AS amount,${salesOnly ? sql`0::bigint` : rate ? sql`"salesMinor"` : sql`"refundsMinor"`} AS base,0 AS excluded
        FROM jsonb_to_recordset(${JSON.stringify(rows)}::jsonb) AS d(date text,"salesMinor" bigint${salesOnly ? Prisma.empty : sql`,"refundsMinor" bigint`})`;
    }
    return chartFacts(chart, zone, branchSuffix);
  }
  const facts = await selectFacts();
  const groups = drill ? sql`ref,detail` : sql`key,label`;
  const rankMargin = input.chart === 'topMargin' || input.chart === 'bottomMargin';
  const currencies =
    profit || purchases || stockValue
      ? sql`ARRAY_AGG(DISTINCT currency) FILTER(WHERE currency IS NOT NULL)`
      : sql`NULL::text[]`;
  const grouped = sql`SELECT ${drill ? sql`ref AS key,detail AS label` : sql`key,label`},
    ${stockValue ? sql`MAX(size) AS size,` : Prisma.empty} ${currencies} AS currencies, COUNT(*) FILTER (WHERE excluded=0) AS included,
    SUM(amount)::bigint AS amount, SUM(base)::bigint AS base, SUM(excluded)::bigint AS excluded
    FROM facts ${drill ? sql`WHERE key=${input.bucket}` : Prisma.empty} GROUP BY ${groups}`;
  // Rank on the displayed percentage (the same rounding as reportRatePercent), then a stable tie-break.
  const sort = rankMargin
    ? sql`floor(amount::numeric * 10000 / NULLIF(base,0) + 0.5) ${input.chart === 'bottomMargin' ? sql`ASC` : sql`DESC`}, label, key`
    : sql`amount ${chart === 'slowUnits' ? sql`ASC` : sql`DESC`}, label, key`;
  const result = ranked
    ? sql`, ranked AS (
          SELECT * FROM grouped ${rankMargin ? sql`WHERE included>0 AND base>0` : Prisma.empty}
          ORDER BY ${sort} LIMIT ${expanded ? RANKED_FIGURE_LIMIT + 1 : 10}
        ), metadata AS (
          SELECT ${currencies} AS currencies, COALESCE(SUM(excluded),0)::bigint AS "periodExcluded" FROM facts
        )
        SELECT r.key,r.label,r.amount,r.base,r.included,r.excluded,metadata.*
        FROM metadata LEFT JOIN ranked r ON TRUE ORDER BY ${sort}`
    : sql` SELECT * FROM grouped ORDER BY key ${drill ? sql`LIMIT 51 OFFSET ${input.offset ?? 0}` : Prisma.empty}`;
  // VALUES exposes the number of authorized windows to the planner, including a single branch.
  // Each branch keeps its own half-open business-date and UTC instant ranges.
  const bounds = Prisma.join(
    windows.map(
      (w) => sql`(${w.id}::text, ${w.first}::date, ${w.stop}::date,
        ${w.start_at}::timestamp, ${w.stop_at}::timestamp)`
    )
  );
  // Only enrich drill-down details for branches already in the permitted windows.
  const scopedBounds = showBranch
    ? sql`bounds AS (SELECT w.*, ' · ' || br.name || ' (' || br.code || ')' AS receipt_suffix
        FROM (VALUES ${bounds}) w(id, first, stop, start_at, stop_at)
        LEFT JOIN pharmacy_branches br ON br."organizationId"=${org} AND br.id=w.id)`
    : sql`bounds(id, first, stop, start_at, stop_at) AS (VALUES ${bounds})`;
  const data = await db.$queryRaw<Row[]>(sql`WITH ${scopedBounds},
    days AS (SELECT * FROM jsonb_to_recordset(${JSON.stringify(days)}::jsonb)
    AS d(id text,day text,start_at timestamp,stop_at timestamp)), facts AS (${facts}), grouped AS (${grouped}) ${result}`);
  if (Number(data[0]?.size) > STOCK_LINE_LIMIT)
    throw new RangeError('Too many stock postings. Choose one branch or an earlier date.');
  // An empty ranking still has one metadata row to disclose excluded lines and currencies.
  const rows = ranked ? data.filter((row) => row.key != null) : data;
  const number = (value: bigint) => {
    const n = Number(value);
    if (!Number.isSafeInteger(n)) throw new RangeError('Report total exceeds supported precision.');
    return n;
  };
  // Across a month boundary one branch may compare a single day while another
  // compares a whole month. Skip any intervening days that neither branch queried.
  // Stock snapshots already use offsets from each branch's last close.
  let comparisonDates: string[] | undefined;
  if (input.previous && !drill && chart !== 'stockDay') {
    const spans = new Map(windows.map((w) => [w.first, w.last]));
    if (spans.size > 1) {
      const dates = new Set<string>();
      for (const [start, end] of spans) {
        for (let day = start; day <= end; day = shiftPharmacyDay(day, 1)) dates.add(day);
      }
      comparisonDates = [...dates].sort();
    }
  }
  return {
    period,
    periodAnchor: anchor.toISOString(),
    comparisonDates,
    ...(salesOnly && { financeSalesOnly: true }),
    coverage: coverage as ReportPeriod | null,
    excludedLines: number(
      data[0]?.periodExcluded ?? rows.reduce((sum, row) => sum + row.excluded, BigInt(0))
    ),
    postedCurrencies: [...new Set(data.flatMap((row) => row.currencies ?? []))].sort(),
    more: drill && rows.length > 50,
    rankingTruncated: expanded && rows.length > RANKED_FIGURE_LIMIT,
    rows: (drill ? rows.slice(0, 50) : expanded ? rows.slice(0, RANKED_FIGURE_LIMIT) : rows).map(
      (row) => {
        const amount = number(row.amount),
          base = salesOnly ? 0 : number(row.base);
        return {
          key: row.key,
          label: row.label,
          amount,
          base,
          excluded: number(row.excluded),
          value:
            profit && Number(row.included) === 0 ? null : chartValue(input.chart, amount, base),
        };
      }
    ),
  };
}
