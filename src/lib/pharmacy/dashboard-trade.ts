import 'server-only';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyBusinessDayRange, shiftPharmacyDay } from './business-day';
import { resolveDashboardPeriod, type DashboardPeriodInput } from './dashboard-period';
import { readImportedTrade } from './imported-trade';
import { readTradeWindows, type DailyTradePoint, type DashboardPeriod } from './owner-trading';

export function totalTrade(points: DailyTradePoint[]): DailyTradePoint {
  const closes = points.filter((point) => point.cashVarianceMinor !== null);
  return {
    date: points.at(-1)?.date ?? '',
    salesMinor: points.reduce((sum, p) => sum + p.salesMinor, 0),
    refundsMinor: points.reduce((sum, p) => sum + p.refundsMinor, 0),
    marginMinor: points.some((point) => point.salesMinor !== 0 && point.marginMinor === null)
      ? null
      : points.reduce((sum, point) => sum + (point.marginMinor ?? 0), 0),
    cashVarianceMinor: closes.length
      ? closes.reduce((sum, point) => sum + point.cashVarianceMinor!, 0)
      : null,
    closedBranches: points.reduce((sum, p) => sum + p.closedBranches, 0),
    shortBranches: [...new Set(points.flatMap((p) => p.shortBranches))],
    overBranches: [...new Set(points.flatMap((p) => p.overBranches))],
  };
}

/**
 * Cut-over rule between the Abuzar summary and DevFathom's own sales, per imported branch:
 * the summary owns every business day up to and including `lastImportedDay`, and DevFathom
 * sales count from the next business day. A day is never counted from both sources, so a sale
 * recorded in DevFathom on or before the cut-over day is left out of All-time sales (the
 * summary already holds that day). Other branches always use DevFathom sales only.
 */
export function devFathomSalesStartDay(lastImportedDay: string) {
  return shiftPharmacyDay(lastImportedDay, 1);
}

export type DashboardTradeSources = {
  imported: { from: string; to: string; salesMinor: number; refundsMinor?: number } | null;
  devFathom: { from: string; to: string; salesMinor: number; refundsMinor?: number } | null;
};

function chartStart(period: { from: string; to: string }) {
  // A period shorter than a week is one or a few bars on its own. Chart the 14 days ending
  // with it for context; every total below still covers the chosen period only.
  const periodDays = (Date.parse(period.to) - Date.parse(period.from)) / 86400000 + 1;
  return periodDays < 7 ? shiftPharmacyDay(period.to, -13) : period.from;
}

export type TradePoint = Pick<DailyTradePoint, 'date' | 'salesMinor' | 'marginMinor'> &
  Partial<Omit<DailyTradePoint, 'refundsMinor'>> & { refundsMinor?: number | null };

export async function readDashboardTrade(
  db: ScopedDb,
  organizationId: string,
  branches: DashboardPeriod[],
  input: DashboardPeriodInput,
  cashRefundBranches?: readonly string[]
): Promise<{
  period: ReturnType<typeof resolveDashboardPeriod>;
  today: string;
  chartUnit: 'day' | 'month' | 'year';
  sources: DashboardTradeSources | null;
  lastImportedDay: string | null;
  currentPositionAvailable: boolean;
  cashRefundTotalsOnly?: boolean;
  closedDays?: number;
  points: TradePoint[];
  total: TradePoint;
  rows: Array<TradePoint & { branchId: string; branchName: string }>;
}> {
  const today = branches
    .map((b) => b.today)
    .sort()
    .at(-1)!;
  // Only lifetime needs the archive and native minimum to resolve its start.
  const requested = resolveDashboardPeriod(input, today, today);
  const lifetime = requested.preset === 'all';
  const archive =
    input.view === 'all-time'
      ? await readImportedTrade(
          organizationId,
          branches.map((b) => b.id),
          lifetime ? undefined : { first: chartStart(requested), last: requested.to }
        )
      : null;
  const afterCutover = archive
    ? Prisma.sql`AND ("branchId" <> ${archive.branchId} OR "businessDate" > ${new Date(archive.lastImportedDay + 'T00:00:00Z')})`
    : Prisma.empty;
  const admitted =
    cashRefundBranches === undefined
      ? branches
      : branches.filter((b) => cashRefundBranches.includes(b.id));
  const firstRefund = admitted.length
    ? Prisma.sql`
      UNION ALL SELECT MIN("businessDate") FROM pharmacy_refunds WHERE "organizationId"=${organizationId}
        AND "branchId" IN (${Prisma.join(admitted.map((b) => b.id))}) ${afterCutover}`
    : Prisma.empty;
  const firstRows = lifetime
    ? await db.$queryRaw<{ date: string | null }[]>(Prisma.sql`
    SELECT MIN(day)::text AS date FROM (
      SELECT MIN("businessDate") AS day FROM pharmacy_sales WHERE "organizationId"=${organizationId}
        AND "branchId" IN (${Prisma.join(branches.map((b) => b.id))}) AND status='COMPLETED' ${afterCutover}
      ${firstRefund}
    ) first_days`)
    : [];
  const first = [firstRows[0]?.date ?? today, archive?.days[0]?.date ?? today].sort()[0]!;
  const period = lifetime ? resolveDashboardPeriod(input, today, first) : requested;
  const chartFrom = chartStart(period);
  const inPeriod = (point: DailyTradePoint) => point.date >= period.from;
  const rows = await Promise.all(
    branches.map(async (branch) => {
      const imported = archive?.branchId === branch.id ? archive : null;
      const nativeFrom =
        imported && imported.lastImportedDay >= chartFrom
          ? devFathomSalesStartDay(imported.lastImportedDay)
          : chartFrom;
      const windows = [];
      for (let date = nativeFrom; date <= period.to; date = shiftPharmacyDay(date, 1)) {
        windows.push({
          id: branch.id,
          date,
          offset: windows.length,
          ...pharmacyBusinessDayRange(date, date, branch.clock),
        });
      }
      const native = await readTradeWindows(db, organizationId, [branch], windows);
      const historical: DailyTradePoint[] = [];
      const importedDays = new Map(imported?.days.map((day) => [day.date, day]));
      for (
        let date = chartFrom;
        imported && date <= imported.lastImportedDay && date <= period.to;
        date = shiftPharmacyDay(date, 1)
      ) {
        historical.push({
          date,
          salesMinor: importedDays.get(date)?.salesMinor ?? 0,
          refundsMinor: importedDays.get(date)?.refundsMinor ?? 0,
          marginMinor: null,
          cashVarianceMinor: null,
          closedBranches: 0,
          shortBranches: [],
          overBranches: [],
        });
      }
      const points = [...historical, ...native].sort((a, b) => a.date.localeCompare(b.date));
      const periodHistorical = historical.filter(inPeriod),
        periodNative = native.filter(inPeriod);
      const total = totalTrade(points.filter(inPeriod));
      return {
        branchId: branch.id,
        branchName: branch.name,
        points,
        total,
        historical: totalTrade(periodHistorical),
        native: totalTrade(periodNative),
        historicalTo: periodHistorical.at(-1)?.date ?? null,
        nativeFrom:
          nativeFrom <= period.to ? (nativeFrom > period.from ? nativeFrom : period.from) : null,
      };
    })
  );
  const daily = new Map<string, DailyTradePoint[]>();
  for (const row of rows)
    for (const point of row.points) {
      const values = daily.get(point.date) ?? [];
      values.push(point);
      daily.set(point.date, values);
    }
  const points = [...daily]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, values]) => ({ ...totalTrade(values), date }));
  const chartUnit: 'day' | 'month' | 'year' =
    points.length > 1095 ? 'year' : points.length > 93 ? 'month' : 'day';
  const buckets = new Map<string, DailyTradePoint[]>();
  for (const point of points) {
    const date =
      chartUnit === 'year'
        ? point.date.slice(0, 4) + '-01-01'
        : chartUnit === 'month'
          ? point.date.slice(0, 7) + '-01'
          : point.date;
    buckets.set(date, [...(buckets.get(date) ?? []), point]);
  }
  const chartPoints = [...buckets].map(([date, values]) => ({ ...totalTrade(values), date }));
  // All-time only: how much of the period came from the Abuzar summary and how much was
  // recorded in DevFathom, so the owner can see the join instead of trusting one number.
  const importedRow = rows.find((row) => row.historicalTo);
  const sources: DashboardTradeSources | null =
    input.view === 'all-time'
      ? {
          imported: importedRow
            ? {
                from: period.from,
                to: importedRow.historicalTo!,
                salesMinor: importedRow.historical.salesMinor,
                refundsMinor: importedRow.historical.refundsMinor,
              }
            : null,
          devFathom: rows.some((row) => row.nativeFrom)
            ? {
                from: rows.flatMap((row) => (row.nativeFrom ? [row.nativeFrom] : [])).sort()[0]!,
                to: period.to,
                salesMinor: rows.reduce((sum, row) => sum + row.native.salesMinor, 0),
                refundsMinor: rows.reduce((sum, row) => sum + row.native.refundsMinor, 0),
              }
            : null,
        }
      : null;
  const total = totalTrade(rows.map((r) => r.total));
  const common = {
    period,
    today,
    chartUnit,
    lastImportedDay: archive?.lastImportedDay ?? null,
    currentPositionAvailable: branches.every((b) => period.from <= b.today && b.today <= period.to),
  };
  if (cashRefundBranches !== undefined) {
    // Only the selected period contributes. Never return the longer chart window,
    // source amounts, closure counts or branch names for the two restricted measures.
    const assignedRows = rows.filter((row) => cashRefundBranches.includes(row.branchId));
    const sensitive = assignedRows.length ? totalTrade(assignedRows.map((row) => row.total)) : null;
    const sales = ({ date, salesMinor, marginMinor }: DailyTradePoint) => ({
      date,
      salesMinor,
      marginMinor,
    });
    const source = (row: DashboardTradeSources['imported']) =>
      row && { from: row.from, to: row.to, salesMinor: row.salesMinor };
    return {
      ...common,
      cashRefundTotalsOnly: true as const,
      sources: sources && {
        imported: source(sources.imported),
        devFathom: source(sources.devFathom),
      },
      points: chartPoints.map(sales),
      total: {
        ...sales(total),
        cashVarianceMinor: sensitive?.cashVarianceMinor ?? null,
        refundsMinor: sensitive?.refundsMinor ?? null,
      },
      rows: rows.map(({ branchId, branchName, total }) => ({
        branchId,
        branchName,
        ...sales(total),
      })),
    };
  }
  return {
    ...common,
    sources,
    points: chartPoints,
    closedDays: points.filter((point) => inPeriod(point) && point.closedBranches > 0).length,
    total,
    rows: rows.map(({ branchId, branchName, total }) => ({ branchId, branchName, ...total })),
  };
}
