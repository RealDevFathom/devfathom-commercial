import 'server-only';
import { Prisma } from '@/generated/prisma/client';
import { workspaceTimezone } from '@/lib/timezone';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  pharmacyBusinessDay,
  pharmacyBusinessDayRange,
  pharmacyDayEndHourOn,
  shiftPharmacyDay,
} from './business-day';
import { readExpiryBalances } from './reports';
import {
  grossMarginQuery,
  perpetualValuation,
  postedInventoryValue,
  unallocatedInventoryValue,
  postedInventoryChanges,
} from './finance-reports';
import { reportSaleLineJoin, reportSaleLineMinor, reportTenderTotal } from './trading-report-sql';

type Branch = { id: string; name: string; businessDayEndsAtHistory?: unknown };
export function dashboardPeriods(branches: Branch[], timeZone?: string | null, at = new Date()) {
  return branches.map((branch) => {
    const clock = { timeZone, dayEnd: branch.businessDayEndsAtHistory };
    return { ...branch, clock, asOf: at, today: pharmacyBusinessDay(clock, at) };
  });
}
export type DashboardPeriod = ReturnType<typeof dashboardPeriods>[number];
type Row = { key: string; value: number };
export type TradingPoint = {
  label: string;
  value: number | null;
  previous?: number | null;
  count?: boolean;
};
export type TradingSection =
  | 'summary'
  | 'days'
  | 'hours'
  | 'payments'
  | 'branches'
  | 'medicines'
  | 'profits'
  | 'stock'
  | 'expiry';
export function comparisonDays(rows: Row[]): TradingPoint[] {
  const totals = new Map(rows.map((row) => [Number(row.key), row.value]));
  return Array.from({ length: 30 }, (_, index) => {
    const offset = index - 29;
    return {
      label: offset === 0 ? 'Today' : offset === -1 ? 'Yesterday' : `${-offset}d ago`,
      value: totals.get(offset) ?? 0,
      previous: totals.get(offset - 30) ?? 0,
    };
  });
}

function periodsTable(periods: DashboardPeriod[]) {
  return Prisma.sql`(VALUES ${Prisma.join(periods.map((p) => Prisma.sql`(${p.id}::text, ${p.today}::date,${pharmacyDayEndHourOn(p.clock, p.today)}::int)`))}) AS period(id, today, opening_hour)`;
}

function margin(
  organizationId: string,
  periods: DashboardPeriod[],
  days: number,
  endOffset: number,
  by: 'branch' | 'product'
) {
  const windows = periods.map((p) => {
    const end = shiftPharmacyDay(p.today, endOffset);
    return { id: p.id, ...pharmacyBusinessDayRange(shiftPharmacyDay(end, 1 - days), end, p.clock) };
  });
  return grossMarginQuery(
    { organizationId, branchIds: periods.map((p) => p.id) },
    {
      from: new Date(Math.min(...windows.map((w) => w.from.getTime()))),
      to: new Date(Math.max(...windows.map((w) => w.to.getTime()))),
      by,
      where: Prisma.sql`AND (${Prisma.join(
        windows.map(
          (w) =>
            Prisma.sql`(line."branchId"=${w.id} AND entry."occurredAt">=${w.from} AND entry."occurredAt"<${w.to})`
        ),
        ' OR '
      )})`,
    }
  );
}

export type DailyTradePoint = {
  date: string;
  salesMinor: number;
  marginMinor: number | null;
  refundsMinor: number;
  cashVarianceMinor: number | null;
  closedBranches: number;
  shortBranches: string[];
  overBranches: string[];
};

/** Align each branch's business day before combining branches at the same offset. */
export async function readDailyTrade(
  db: ScopedDb,
  organizationId: string,
  periods: DashboardPeriod[],
  days: number,
  openedAt: Date
) {
  if (!Number.isInteger(days) || days < 1 || days > 30)
    throw new RangeError('Choose up to 30 days.');
  const windows = periods.flatMap((p) => {
    const first = pharmacyBusinessDay(p.clock, openedAt);
    return Array.from({ length: days }, (_, i) => {
      const offset = i + 1 - days;
      const date = shiftPharmacyDay(p.today, offset);
      return { id: p.id, date, offset, ...pharmacyBusinessDayRange(date, date, p.clock) };
    }).filter((row) => row.date >= first);
  });
  return readTradeWindows(db, organizationId, periods, windows);
}

export async function readTradeWindows(
  db: ScopedDb,
  organizationId: string,
  periods: DashboardPeriod[],
  windows: { id: string; date: string; offset: number; from: Date; to: Date }[]
): Promise<DailyTradePoint[]> {
  if (!windows.length) return [];
  const profit = grossMarginQuery(
    { organizationId, branchIds: periods.map((p) => p.id) },
    {
      from: new Date(Math.min(...windows.map((w) => +w.from))),
      to: new Date(Math.max(...windows.map((w) => +w.to))),
      by: 'branch',
      dayGrouping: {
        key: Prisma.sql`w.day_offset`,
        join: Prisma.sql`JOIN windows w ON w.id=line."branchId" AND entry."occurredAt">=w.start_at AND entry."occurredAt"<w.end_at`,
      },
    }
  );
  // The join to the window list alone leaves the planner unable to bound the sales it reads, so it
  // scans them all. These bounds repeat what the join already enforces, letting the
  // (organization, branch, business date) index serve the read; they cannot change the result.
  const dates = windows.map((w) => w.date).sort();
  const first = dates[0]!;
  const last = dates[dates.length - 1]!;
  const branchIds = [...new Set(windows.map((w) => w.id))];
  return db.$queryRaw<DailyTradePoint[]>(Prisma.sql`
    WITH windows AS (
      SELECT id, date::date AS day, "offset" AS day_offset, "from"::timestamp AS start_at, "to"::timestamp AS end_at
      FROM jsonb_to_recordset(${JSON.stringify(windows)}::jsonb)
        AS w(id text, date text, "offset" int, "from" text, "to" text)
    ),
    sales AS (
      SELECT w.day_offset,SUM(${reportSaleLineMinor}) AS amount
      FROM windows w JOIN pharmacy_sales s ON s."organizationId"=${organizationId} AND s."branchId"=w.id
        AND s."businessDate"=w.day AND s.status='COMPLETED'
        AND s."branchId"=ANY(${branchIds}::text[]) AND s."businessDate" BETWEEN ${first}::date AND ${last}::date
      JOIN pharmacy_sale_lines l ON ${reportSaleLineJoin} GROUP BY 1
    ), margin AS (${profit}), refunds AS (
      SELECT w.day_offset,SUM(r."amountMinor") AS amount FROM windows w JOIN pharmacy_refunds r
      ON r."organizationId"=${organizationId} AND r."branchId"=w.id AND r."businessDate"=w.day GROUP BY 1
    ), closes AS (
      SELECT DISTINCT ON (w.day_offset,w.id) w.day_offset,w.id,
        (c."isFinal" AND NOT EXISTS (SELECT 1 FROM pharmacy_day_reopens ro WHERE ro."organizationId"=c."organizationId" AND ro."closeId"=c.id)) AS "isFinal",
        c."cashVarianceMinor" AS variance
      FROM windows w JOIN pharmacy_daily_closes c ON c."organizationId"=${organizationId} AND c."branchId"=w.id AND c."businessDate"=w.day
      ORDER BY w.day_offset,w.id,c.sequence DESC
    ), cash AS (
      SELECT day_offset,COUNT(*)::int AS closed,SUM(variance) AS amount,array_agg(id ORDER BY id) FILTER (WHERE variance<0) AS short,
        array_agg(id ORDER BY id) FILTER (WHERE variance>0) AS over FROM closes WHERE "isFinal" GROUP BY 1
    )
    SELECT d.date,COALESCE(sales.amount,0)::float8 AS "salesMinor", margin."grossMarginMinor" AS "marginMinor",
      COALESCE(refunds.amount,0)::float8 AS "refundsMinor",cash.amount::float8 AS "cashVarianceMinor",
      COALESCE(cash.closed,0) AS "closedBranches",COALESCE(cash.short,'{}') AS "shortBranches",COALESCE(cash.over,'{}') AS "overBranches"
    FROM (SELECT day_offset,MAX(day)::text AS date FROM windows GROUP BY day_offset) d
    LEFT JOIN sales USING(day_offset) LEFT JOIN margin ON margin.key=d.day_offset
    LEFT JOIN refunds USING(day_offset) LEFT JOIN cash USING(day_offset) ORDER BY d.day_offset`);
}

export async function readOwnerTrading(
  db: ScopedDb,
  organizationId: string,
  periods: DashboardPeriod[],
  section: TradingSection,
  financial: boolean,
  wholeBusiness?: { timeZone?: string | null; at: Date }
): Promise<TradingPoint[]> {
  if (!periods.length && !(section === 'stock' && wholeBusiness)) return [];
  if (section !== 'summary' && !financial) return [];
  if (section === 'expiry') {
    const [row] = await readExpiryBalances(
      db,
      periods.map((p) => p.id)
    );
    return ([30, 60, 90] as const).map((days) => ({
      label: `${days} days`,
      value: row?.[`d${days}`] ?? 0,
    }));
  }
  if (section === 'stock') {
    const at = wholeBusiness?.at ?? periods[0]!.asOf;
    const scope = wholeBusiness
      ? { organizationId }
      : { organizationId, branchIds: periods.map((p) => p.id) };
    // Value today once with the Finance report. Walk back 29 branch-local closing
    // balances using only changes between those closes, in the same journal snapshot.
    return db.$transaction(
      async (tx) => {
        const ledger = tx as ScopedDb;
        const otherPeriods = wholeBusiness
          ? dashboardPeriods(
              await ledger.pharmacyBranch.findMany({
                where: { organizationId, id: { notIn: periods.map((p) => p.id) } },
                select: { id: true, name: true, businessDayEndsAtHistory: true },
              }),
              wholeBusiness.timeZone,
              at
            )
          : [];
        const windows: {
          branchId: string | null;
          today: string;
          clock: DashboardPeriod['clock'];
        }[] = [...periods, ...otherPeriods].map((p) => ({
          branchId: p.id,
          today: p.today,
          clock: p.clock,
        }));
        if (wholeBusiness) {
          // A posting with no branch belongs to the organization's civil business date.
          const clock = { timeZone: wholeBusiness.timeZone, dayEnd: undefined };
          windows.push({ branchId: null, today: pharmacyBusinessDay(clock, at), clock });
        }
        const days = windows.flatMap((p) =>
          Array.from({ length: 29 }, (_, i) => {
            const day = shiftPharmacyDay(p.today, -i);
            return {
              branchId: p.branchId,
              offset: -i,
              ...pharmacyBusinessDayRange(day, day, p.clock),
            };
          })
        );
        const [lots, unallocated, changes] = await Promise.all([
          perpetualValuation(ledger, scope, at),
          unallocatedInventoryValue(ledger, scope, at),
          postedInventoryChanges(ledger, organizationId, days, at),
        ]);
        let balance = postedInventoryValue(lots, unallocated);
        const deltas = new Map(changes.map((row) => [row.offset, row.delta]));
        const points: TradingPoint[] = [];
        for (let ago = 0; ago < 30; ago++) {
          const amount = balance === null ? null : Number(balance);
          points.push({
            label: ago ? `${ago}d ago` : 'Today',
            value: Number.isSafeInteger(amount) ? amount : null,
          });
          if (balance !== null) balance -= deltas.get(-ago) ?? BigInt(0);
        }
        return points.reverse();
      },
      { isolationLevel: 'RepeatableRead' }
    );
  }
  const dates = periodsTable(periods);
  const sales = Prisma.sql`FROM ${dates} JOIN pharmacy_sales s ON s."organizationId"=${organizationId} AND s."branchId"=period.id AND s.status='COMPLETED'`;
  const lines = Prisma.sql`JOIN pharmacy_sale_lines l ON ${reportSaleLineJoin}`;
  const amount = Prisma.sql`COALESCE(SUM(${reportSaleLineMinor}),0)::float8`;
  if (section === 'summary' || section === 'payments') {
    const day = Prisma.sql`t."businessDate"-period.today`;
    const tenders = financial
      ? await db.$queryRaw<{ offset: number; type: string; value: number }[]>(Prisma.sql`
      SELECT ${day} AS offset, t.type::text AS type, ${reportTenderTotal}::float8 AS value FROM ${dates}
      JOIN pharmacy_tenders t ON t."organizationId"=${organizationId} AND t."branchId"=period.id
      AND t."businessDate" IN (period.today, period.today-7) GROUP BY 1,2 ORDER BY 2`)
      : [];
    if (section === 'payments')
      return tenders
        .filter((t) => t.offset === 0)
        .map((t) => ({ label: t.type.replaceAll('_', ' '), value: t.value }));
    const rows = await db.$queryRaw<
      { offset: number; bills: number; value: number | null }[]
    >(Prisma.sql`
      SELECT s."businessDate"-period.today AS offset, COUNT(DISTINCT s.id)::int AS bills, ${financial ? amount : Prisma.sql`NULL::float8`} AS value
      ${sales} ${financial ? Prisma.sql`LEFT JOIN pharmacy_sale_lines l ON ${reportSaleLineJoin}` : Prisma.empty}
      WHERE s."businessDate" IN (period.today,period.today-7) GROUP BY 1`);
    const points = await Promise.all(
      [0, -7].map(async (offset) => {
        const row = rows.find((r) => r.offset === offset);
        const bills = row?.bills ?? 0;
        const points: TradingPoint[] = [{ label: 'Bills', value: bills, count: true }];
        if (!financial) return points;
        const revenue = row?.value ?? 0;
        const profit = margin(organizationId, periods, 1, offset, 'branch');
        const [total] = await db.$queryRaw<{ value: number | null }[]>(
          Prisma.sql`SELECT SUM("grossMarginMinor")::float8 AS value FROM (${profit}) AS posted`
        );
        points.unshift({ label: 'Sales', value: revenue });
        points.push(
          { label: 'Average bill', value: bills ? Math.round(revenue / bills) : null },
          { label: 'Gross profit', value: total?.value ?? null }
        );
        for (const [label, methods] of [
          ['Cash', ['CASH']],
          ['Card', ['CARD']],
          ['Wallet', ['WALLET', 'JAZZCASH', 'EASYPAISA']],
        ] as const) {
          points.push({
            label,
            value: tenders
              .filter((t) => t.offset === offset && methods.some((m) => m === t.type))
              .reduce((sum, t) => sum + t.value, 0),
          });
        }
        return points;
      })
    );
    return points[0]!.map((p, i) => ({ ...p, previous: points[1]![i]!.value }));
  }
  if (section === 'profits') {
    const profit = margin(organizationId, periods, 30, 0, 'product');
    return db.$queryRaw<TradingPoint[]>(
      Prisma.sql`SELECT m."productName" AS label, p."grossMarginMinor" AS value FROM (${profit}) p JOIN pharmacy_medicines m ON m.id=p.key AND m."organizationId"=${organizationId} WHERE m."productFamily"<>'FRONT_SHOP' ORDER BY value DESC, m.id LIMIT 10`
    );
  }
  const group = {
    days: Prisma.sql`s."businessDate"-period.today`,
    hours: Prisma.sql`(24+EXTRACT(HOUR FROM (s."completedAt" AT TIME ZONE 'UTC') AT TIME ZONE ${workspaceTimezone(periods[0]!.clock.timeZone)})::int-period.opening_hour)%24`,
    branches: Prisma.sql`s."branchId"`,
    medicines: Prisma.sql`m.id`,
  }[section];
  const back = section === 'days' ? 59 : section === 'medicines' ? 29 : 0;
  const medicines = section === 'medicines';
  const rows = await db.$queryRaw<
    (Row & { name: string | null })[]
  >(Prisma.sql`SELECT (${group})::text AS key, ${amount} AS value, ${medicines ? Prisma.sql`MIN(m."productName")` : Prisma.sql`NULL::text`} AS name
    ${sales} ${lines}
    ${medicines ? Prisma.sql`JOIN pharmacy_medicines m ON m."organizationId"=s."organizationId" AND m.id=l."medicineId" AND m."productFamily"<>'FRONT_SHOP'` : Prisma.empty}
    WHERE s."businessDate" BETWEEN period.today-${back}::int AND period.today
    GROUP BY 1 ORDER BY value DESC, key ${medicines ? Prisma.sql`LIMIT 10` : Prisma.empty}`);
  if (section === 'days') return comparisonDays(rows);
  if (section === 'hours') {
    const starts = new Set(periods.map((p) => pharmacyDayEndHourOn(p.clock, p.today)));
    const openingHour = pharmacyDayEndHourOn(periods[0]!.clock, periods[0]!.today);
    return Array.from({ length: 24 }, (_, offset) => ({
      label:
        starts.size === 1
          ? `${String((openingHour + offset) % 24).padStart(2, '0')}:00`
          : offset === 0
            ? 'Opening hour'
            : `+${offset} h`,
      value: rows.find((row) => row.key === String(offset))?.value ?? 0,
    }));
  }
  if (section === 'branches')
    return periods.map((p) => ({
      label: p.name,
      value: rows.find((r) => r.key === p.id)?.value ?? 0,
    }));
  return rows.map((r) => ({ label: r.name ?? r.key, value: r.value }));
}
