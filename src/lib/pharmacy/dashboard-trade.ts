import 'server-only';
import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { pharmacyBusinessDayRange, shiftPharmacyDay } from './business-day';
import { resolveDashboardPeriod, type DashboardPeriodInput } from './dashboard-period';
import { readImportedTrade } from './imported-trade';
import { readTradeWindows, type DailyTradePoint, type DashboardPeriod } from './owner-trading';

export function totalTrade(points: DailyTradePoint[]): DailyTradePoint {
  const nullableSum = (key: 'marginMinor' | 'cashVarianceMinor') =>
    points.length && points.every((p) => p[key] !== null)
      ? points.reduce((sum, p) => sum + p[key]!, 0)
      : null;
  return {
    date: points.at(-1)?.date ?? '',
    salesMinor: points.reduce((sum, p) => sum + p.salesMinor, 0),
    refundsMinor: points.reduce((sum, p) => sum + p.refundsMinor, 0),
    marginMinor: nullableSum('marginMinor'),
    cashVarianceMinor: nullableSum('cashVarianceMinor'),
    closedBranches: points.reduce((sum, p) => sum + p.closedBranches, 0),
    shortBranches: [...new Set(points.flatMap((p) => p.shortBranches))],
    overBranches: [...new Set(points.flatMap((p) => p.overBranches))],
  };
}

export async function readDashboardTrade(
  db: ScopedDb,
  organizationId: string,
  branches: DashboardPeriod[],
  input: DashboardPeriodInput
) {
  const archive =
    input.view === 'all-time'
      ? await readImportedTrade(
          organizationId,
          branches.map((b) => b.id)
        )
      : null;
  const afterCutover = archive
    ? Prisma.sql`AND ("branchId" <> ${archive.branchId} OR "businessDate" > ${new Date(archive.lastImportedDay + 'T00:00:00Z')})`
    : Prisma.empty;
  const firstRows =
    input.view === 'all-time' && !input.from && (!input.preset || input.preset === 'all')
      ? await db.$queryRaw<{ date: string | null }[]>(Prisma.sql`
    SELECT MIN(day)::text AS date FROM (
      SELECT MIN("businessDate") AS day FROM pharmacy_sales WHERE "organizationId"=${organizationId}
        AND "branchId" IN (${Prisma.join(branches.map((b) => b.id))}) AND status='COMPLETED' ${afterCutover}
      UNION ALL SELECT MIN("businessDate") FROM pharmacy_refunds WHERE "organizationId"=${organizationId}
        AND "branchId" IN (${Prisma.join(branches.map((b) => b.id))}) ${afterCutover}
    ) first_days`)
      : [];
  const today = branches
    .map((b) => b.today)
    .sort()
    .at(-1)!;
  const first = [
    firstRows[0]?.date ?? today,
    ...(archive?.days.map((d) => d.date) ?? []),
  ].sort()[0]!;
  const period = resolveDashboardPeriod(input, today, first);
  const rows = await Promise.all(
    branches.map(async (branch) => {
      const imported = archive?.branchId === branch.id ? archive : null;
      const nativeFrom =
        imported && imported.lastImportedDay >= period.from
          ? shiftPharmacyDay(imported.lastImportedDay, 1)
          : period.from;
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
        let date = period.from;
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
      const total = totalTrade(points);
      // Sparse archive days still mean unknown margin/cash throughout its covered range.
      if (imported && period.from <= imported.lastImportedDay) {
        total.marginMinor = null;
        total.cashVarianceMinor = null;
      }
      return { branchId: branch.id, branchName: branch.name, points, total };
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
  const chartUnit = points.length > 1095 ? 'year' : points.length > 93 ? 'month' : 'day';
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
  return {
    period,
    today,
    points: chartPoints,
    chartUnit,
    total: totalTrade(rows.map((r) => r.total)),
    rows: rows.map(({ branchId, branchName, total }) => ({ branchId, branchName, ...total })),
    lastImportedDay: archive?.lastImportedDay ?? null,
    currentPositionAvailable: branches.every((b) => period.from <= b.today && b.today <= period.to),
  };
}
