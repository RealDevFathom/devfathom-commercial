'use client';

import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { SectionCard } from '@/components/ui/section-card';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import type { TradePoint } from '@/lib/pharmacy/dashboard-trade';
import styles from './owner-charts.module.css';

export type Money = (value: number | null | undefined, compact?: boolean) => string;
export type Branch = { id: string; name: string };
export function percentage(value: number | null | undefined, total: number | null | undefined) {
  return value != null && total ? `${((100 * value) / total).toFixed(1)}%` : '—';
}
function dateLabel(date: string, month = false) {
  return new Intl.DateTimeFormat('en-GB', {
    weekday: 'short',
    day: 'numeric',
    ...(month ? { month: 'short' as const } : {}),
    timeZone: 'UTC',
  })
    .format(new Date(date + 'T12:00:00Z'))
    .replace(',', '');
}
const tiles = [
  ['salesMinor', 'Sales today', 'var(--text-strong)'],
  ['marginMinor', 'Margin today', 'var(--accent-brand)'],
  ['cashVarianceMinor', 'Cash over or short', 'var(--destructive)'],
  ['refundsMinor', 'Refunds today', 'var(--text-muted)'],
] as const;
export function TradeTilesLoading() {
  return (
    <div className={styles.tiles} role="status" aria-label="Loading today’s trading figures">
      {tiles.map(([key, label]) => (
        <SectionCard key={key} className={styles.tile}>
          <div className="min-w-0 flex-1">
            <div className={styles.muted}>{label}</div>
            <Skeleton className="my-2 h-6 w-2/3" />
            <Skeleton className="h-3 w-3/4" />
          </div>
          <div className={styles.strip}>
            <Skeleton className="w-full" />
          </div>
        </SectionCard>
      ))}
    </div>
  );
}
export function TradeTiles({
  points,
  money,
  branches,
  href,
  total,
  periodLabel,
  unavailable,
  todayOnly = false,
  periodDays = 1,
  closedDays,
  cashRefundTotalsOnly,
  unit = 'day',
}: {
  /** The period is today alone, so tiles keep their "today" labels. */
  todayOnly?: boolean;
  periodDays?: number;
  closedDays?: number;
  cashRefundTotalsOnly?: boolean;
  unit?: 'day' | 'month' | 'year';
  total?: TradePoint;
  /** The period in words; when set, tiles total that period instead of today. */
  periodLabel?: string;
  /** Why margin or cash over/short has no figure, in words a shop owner uses. */
  unavailable?: string;
  points: TradePoint[];
  money: Money;
  branches: Branch[];
  href: (key: string) => string;
}) {
  const last = total ?? points.at(-1),
    yesterday = points.at(-2);
  const short = last?.shortBranches ?? [],
    over = last?.overBranches ?? [];
  const affected = [...new Set([...short, ...over])];
  const cashText = affected.length
    ? `${short.length && over.length ? 'Out' : short.length ? 'Short' : 'Over'} at ${affected.length === 1 ? (branches.find((b) => b.id === affected[0])?.name ?? 'one branch') : affected.length + ' branches'}`
    : last?.cashVarianceMinor == null
      ? (unavailable ?? 'No till closed yet')
      : periodDays === 1 && last.closedBranches != null && last.closedBranches < branches.length
        ? `Balanced at ${last.closedBranches} of ${branches.length} branches closed`
        : 'Balanced at every till close';
  const strips = points.slice(-14);
  return (
    <div className={styles.tiles}>
      {tiles.map(([key, label, color]) => {
        const max = Math.max(1, ...strips.map((p) => Math.abs(p[key] ?? 0)));
        const value = last?.[key] ?? null;
        if ((key === 'refundsMinor' || key === 'cashVarianceMinor') && cashRefundTotalsOnly) {
          // No contextual series, till counts or branch-level direction is authorized.
          return (
            <SectionCard key={key} className={styles.tile}>
              <div>
                <div className={styles.muted}>
                  {periodLabel && !todayOnly ? label.replace(' today', '') : label}
                </div>
                <strong className={styles.big}>{money(value)}</strong>
                <small className={styles.muted}>
                  {value == null ? 'Total unavailable' : 'Assigned branches'}
                </small>
              </div>
            </SectionCard>
          );
        }
        const detail =
          key === 'cashVarianceMinor'
            ? cashText +
              (periodDays > 1 && closedDays != null
                ? ` · ${closedDays} of ${periodDays} days closed`
                : '')
            : value == null
              ? (unavailable ?? (last?.salesMinor ? 'Margin unavailable' : 'No sales yet'))
              : key === 'salesMinor'
                ? (periodLabel ??
                  (yesterday
                    ? money(yesterday.salesMinor) + ' all day yesterday'
                    : 'First day of trading'))
                : last?.salesMinor
                  ? percentage(value, last.salesMinor) + ' of sales'
                  : 'No sales yet';
        return (
          <Link key={key} href={href(key)} className={styles.tileLink}>
            <SectionCard className={styles.tile}>
              <div>
                <div className={styles.muted}>
                  {periodLabel && !todayOnly ? label.replace(' today', '') : label}
                </div>
                <strong className={styles.big}>{money(value)}</strong>
                <small
                  className={
                    key === 'cashVarianceMinor' && last?.cashVarianceMinor != null
                      ? affected.length
                        ? styles.warningText
                        : styles.balancedText
                      : styles.muted
                  }
                >
                  {detail}
                </small>
              </div>
              <div
                className={styles.strip}
                role="img"
                aria-label={strips.map((p) => p.date + ' ' + money(p[key])).join(', ')}
              >
                <div>
                  {strips.map((p, i) => (
                    <i
                      key={p.date}
                      style={{
                        height: (Math.abs(p[key] ?? 0) / max) * 100 + '%',
                        background:
                          key === 'cashVarianceMinor' && !affected.length
                            ? 'var(--success)'
                            : color,
                        opacity: i === strips.length - 1 ? 1 : 0.45,
                      }}
                    />
                  ))}
                </div>
                <small>
                  Last {strips.length} {unit}
                  {strips.length === 1 ? '' : 's'}
                </small>
              </div>
            </SectionCard>
          </Link>
        );
      })}
    </div>
  );
}

export function DailyChart({
  points,
  money,
  today: businessToday,
  fullPeriod = false,
  unit = 'day',
}: {
  points: TradePoint[];
  money: Money;
  today?: string;
  fullPeriod?: boolean;
  unit?: 'day' | 'month' | 'year';
}) {
  const labelFor = (date: string) =>
    unit === 'year'
      ? date.slice(0, 4)
      : unit === 'month'
        ? new Intl.DateTimeFormat('en-GB', {
            month: 'short',
            year: 'numeric',
            timeZone: 'UTC',
          }).format(new Date(date + 'T12:00:00Z'))
        : dateLabel(date, true);
  const [range, setRange] = useState(14),
    [active, setActive] = useState('');
  const days = fullPeriod ? points : points.slice(-range),
    today = days.at(-1),
    selected = days.find((p) => p.date === active) ?? today;
  const chartViewport = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const view = chartViewport.current;
    if (view && view.scrollWidth > view.clientWidth) {
      const last = view.lastElementChild?.lastElementChild;
      last?.scrollIntoView({
        inline: 'end',
        block: 'nearest',
        container: 'nearest',
      } as ScrollIntoViewOptions);
    }
  }, [range, today?.date]);
  const currentDate = businessToday ?? today?.date;
  const currentBucket =
    currentDate &&
    (unit === 'year'
      ? currentDate.slice(0, 4) + '-01-01'
      : unit === 'month'
        ? currentDate.slice(0, 7) + '-01'
        : currentDate);
  const noSales = days.length > 0 && days.every((day) => day.salesMinor === 0);
  const complete = days.filter((day) => day.date !== currentBucket);
  const avg =
    complete.length && points.length >= 14
      ? complete.reduce((n, p) => n + p.salesMinor, 0) / complete.length
      : null;
  const best = complete.reduce<TradePoint | undefined>(
    (a, p) => (!a || p.salesMinor > a.salesMinor ? p : a),
    undefined
  );
  const max = Math.max(100, ...days.map((d) => d.salesMinor));
  const base = 10 ** Math.floor(Math.log10(max / 3));
  const step = Math.ceil(max / (3 * base)) * base,
    ceiling = 3 * step;
  const todaySelected = unit === 'day' && selected?.date === (businessToday ?? today?.date);
  const difference = selected && avg ? 100 * (selected.salesMinor / avg - 1) : null;
  return (
    <SectionCard role="region" aria-label={`Sales and margin by ${unit}`} className={styles.panel}>
      <div className={styles.chartHead}>
        <div>
          <h2>Sales and margin by {unit}</h2>
          <p>
            {!fullPeriod && today?.salesMinor === 0 ? (
              'No sales yet today.'
            ) : noSales ? (
              'No sales recorded in this period.'
            ) : avg === 0 && today && today.date === currentBucket ? (
              <>
                Sales {unit === 'day' ? 'today' : 'this ' + unit} total{' '}
                <b>{money(today.salesMinor)}</b>. No earlier sales to compare.
              </>
            ) : avg != null && best ? (
              <>
                A typical {unit} brings in <b>{money(Math.round(avg))}</b>. {labelFor(best.date)}{' '}
                was the best {unit}.
              </>
            ) : (
              'The chart shows the selected trading period.'
            )}
          </p>
        </div>
        {!fullPeriod && (
          <div className={styles.segment} aria-label="Chart range">
            {[7, 14, 30].map((n) => (
              <Button
                variant="ghost"
                key={n}
                aria-pressed={range === n}
                onClick={() => {
                  setRange(n);
                  setActive('');
                }}
              >
                {n} days
              </Button>
            ))}
          </div>
        )}
      </div>
      <div className={styles.legend}>
        <span>
          <i />
          Sales
        </span>
        <span>
          <i className={styles.margin} />
          Margin (profit before costs)
        </span>
        <span>
          <i className={styles.stripe} />
          Current business day
        </span>
        {avg != null && (
          <span>
            <i className={styles.dash} />
            Average per {unit}
          </span>
        )}
      </div>
      <div className={styles.chartBody}>
        <div className={styles.scale} aria-label="Sales scale">
          {[1, 2, 3].map((n) => (
            <small key={n} style={{ insetBlockEnd: (n / 3) * 100 + '%' }}>
              {money(n * step, true)}
            </small>
          ))}
        </div>
        <div ref={chartViewport} className={styles.chartViewport}>
          <div
            className={styles.plot}
            style={{ '--day-count': days.length } as React.CSSProperties}
          >
            {[1, 2, 3].map((n) => (
              <div
                key={n}
                className={styles.gridline}
                style={{ insetBlockEnd: (n / 3) * 100 + '%' }}
              ></div>
            ))}
            {avg != null && (
              <div
                className={styles.average}
                style={{ insetBlockEnd: (avg / ceiling) * 100 + '%' }}
              />
            )}
            {days.map((p, i) => {
              const isToday = unit === 'day' && p.date === currentDate;
              const label = labelFor(p.date);
              const tick =
                unit === 'day' && days.length > 7
                  ? label[0] + ' ' + Number(p.date.slice(-2))
                  : label;
              const fullLabel = unit === 'day' ? label + ' ' + p.date.slice(0, 4) : label;
              const sparse = days.length > 7 && i % Math.ceil(days.length / 7) !== 0;
              return (
                <button
                  type="button"
                  key={p.date}
                  aria-label={
                    (tick === label ? '' : tick + ', ') +
                    fullLabel +
                    ': sales ' +
                    money(p.salesMinor) +
                    ', margin ' +
                    (p.marginMinor == null ? 'unavailable' : money(p.marginMinor))
                  }
                  onClick={() => setActive(p.date)}
                  onFocus={() => setActive(p.date)}
                  onMouseEnter={() => setActive(p.date)}
                  className={styles.barButton}
                  aria-pressed={selected === p}
                >
                  <span
                    className={isToday ? styles.todayBar : styles.saleBar}
                    style={{ height: (p.salesMinor / ceiling) * 100 + '%' }}
                  >
                    <i
                      className={styles.margin}
                      style={{
                        height:
                          Math.min(
                            100,
                            Math.max(0, (100 * (p.marginMinor ?? 0)) / (p.salesMinor || 1))
                          ) + '%',
                      }}
                    />
                  </span>
                  <small
                    className={
                      (sparse ? styles.mobileHide : '') +
                      ' ' +
                      (days.length > 14 && i % 5 !== 0 && !isToday ? styles.desktopHide : '')
                    }
                  >
                    {tick}
                  </small>
                </button>
              );
            })}
          </div>
        </div>
      </div>
      {selected && (
        <div role="status" className={styles.readout}>
          <b>{todaySelected ? 'Today so far' : labelFor(selected.date)}</b>
          <span>
            Sales <b>{money(selected.salesMinor)}</b>
          </span>
          <span>
            Margin{' '}
            <b>
              {money(selected.marginMinor)} ·{' '}
              {percentage(selected.marginMinor, selected.salesMinor)}
            </b>
          </span>
          {difference != null && (
            <span>
              {selected.date === currentBucket
                ? `${Math.round(100 + difference)}% of a typical ${unit} so far`
                : `${Math.abs(difference).toFixed(1)}% ${difference < 0 ? 'below' : 'above'} a typical ${unit}`}
            </span>
          )}
        </div>
      )}
    </SectionCard>
  );
}
