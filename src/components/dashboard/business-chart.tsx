'use client';

import {
  Bar,
  ComposedChart,
  CartesianGrid,
  Dot,
  Line,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
  type ActiveDotProps,
  type DotItemDotProps,
} from 'recharts';
import { Button } from '@/components/ui/button';

export type BusinessChartPoint = {
  label: string;
  value: number | null;
  previous?: number | null;
  previousKey?: string;
  secondary?: number | null;
  key?: string;
};
export function reportMoney(minor: number, currency?: string | null) {
  const value = (minor / 100).toLocaleString(undefined, {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return currency ? `${currency} ${value}` : `${value} (currency unconfirmed)`;
}

/** Common dashboard chart for a named period. The table also works before hydration. */
export function BusinessChart({
  title,
  points,
  empty,
  format,
  comparison = false,
  line = false,
  secondaryLabel,
  onSelect,
  onSelectPrevious,
  unitScale = 100,
}: {
  title: string;
  points: BusinessChartPoint[];
  empty: string;
  format: (value: number) => string;
  comparison?: boolean;
  line?: boolean;
  secondaryLabel?: string;
  onSelect?: (point: BusinessChartPoint) => void;
  onSelectPrevious?: (point: BusinessChartPoint) => void;
  unitScale?: number;
}) {
  if (!points.length || (!onSelect && !points.some((point) => point.value || point.previous))) {
    return (
      <p className="text-sm text-text-muted">
        {points.some((point) => point.value === null)
          ? 'No recorded value for this period.'
          : empty}
      </p>
    );
  }
  const previousLabel = onSelect ? 'Previous period' : 'Previous 30 days';
  const missingValue = onSelect ? 'Unavailable' : 'No recorded value';

  function renderCurrentDot(dot: DotItemDotProps | ActiveDotProps, radius = dot.r) {
    const point = points[dot.index];
    if (point?.value == null) return null;
    return (
      <Dot
        cx={dot.cx}
        cy={dot.cy}
        r={radius}
        fill={dot.fill}
        stroke={dot.stroke}
        strokeWidth={dot.strokeWidth}
        onClick={(_dot, event) => {
          event.preventDefault();
          onSelect?.(point);
        }}
      />
    );
  }

  const values = (
    <table className={onSelect ? 'w-full text-sm tabular-nums' : 'sr-only'}>
      <caption className="sr-only">{title}</caption>
      <thead>
        <tr>
          <th scope="col" className="text-left">
            Period or category
          </th>
          <th scope="col" className="text-right">
            Value
          </th>
          {comparison && <th scope="col">{previousLabel}</th>}
          {secondaryLabel && <th scope="col">{secondaryLabel}</th>}
        </tr>
      </thead>
      <tbody>
        {points.map((p, i) => (
          <tr className="border-t border-border-subtle" key={p.key ?? i}>
            <th scope="row" className="text-left">
              {onSelect ? (
                <Button type="button" variant="ghost" onClick={() => onSelect(p)}>
                  {p.label}
                </Button>
              ) : (
                p.label
              )}
            </th>
            <td className="text-right">{p.value == null ? missingValue : format(p.value)}</td>
            {comparison && (
              <td className="text-right">
                {onSelectPrevious && p.previousKey ? (
                  <Button
                    variant="ghost"
                    aria-label={'Previous period, ' + p.previousKey}
                    onClick={() => onSelectPrevious(p)}
                  >
                    {p.previous == null ? missingValue : format(p.previous)}
                  </Button>
                ) : p.previous == null ? (
                  missingValue
                ) : (
                  format(p.previous)
                )}
              </td>
            )}
            {secondaryLabel && (
              <td className="text-right">{p.secondary == null ? '—' : format(p.secondary)}</td>
            )}
          </tr>
        ))}
      </tbody>
    </table>
  );
  // Leave half a date inside the SVG even if Recharts measured a narrower fallback font.
  const dailyDates =
    line && points.length > 1 && points.every(({ label }) => /^\d{4}-\d{2}-\d{2}$/.test(label));
  return (
    <figure aria-label={title} className="min-w-0">
      <div className="h-56 w-full min-w-0" aria-hidden="true">
        <ResponsiveContainer width="100%" height="100%" minWidth={0}>
          <ComposedChart
            accessibilityLayer={false}
            data={points}
            onClick={(state, event) => {
              // Handled bars and dots still bubble so Recharts can dismiss touch tooltips.
              if (event.defaultPrevented || state.activeIndex == null) return;
              const point = points[Number(state.activeIndex)];
              if (point) onSelect?.(point);
            }}
            margin={{ top: 8, right: dailyDates ? 36 : 12, bottom: 0, left: 0 }}
          >
            <CartesianGrid vertical={false} stroke="var(--border-subtle)" />
            <XAxis
              dataKey="label"
              tickLine={false}
              axisLine={false}
              tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
              minTickGap={18}
            />
            <YAxis
              width={48}
              tickLine={false}
              axisLine={false}
              tick={{ fill: 'var(--text-muted)', fontSize: 11 }}
              tickFormatter={(value) =>
                Intl.NumberFormat(undefined, { notation: 'compact' }).format(
                  Number(value) / unitScale
                )
              }
            />
            <Tooltip
              formatter={(value) => format(Number(value))}
              itemStyle={{ color: 'var(--text-strong)' }}
              cursor={{ stroke: 'var(--border-default)', fill: 'var(--surface-sunken)' }}
              contentStyle={{
                background: 'var(--surface-card)',
                borderColor: 'var(--border-subtle)',
                color: 'var(--text-strong)',
              }}
            />
            {comparison && (
              <Line
                dataKey="previous"
                name={previousLabel}
                activeDot={
                  onSelectPrevious
                    ? ({ cx, cy, payload }) => (
                        <circle
                          cx={cx}
                          cy={cy}
                          r={5}
                          fill="var(--text-muted)"
                          onClick={(event) => {
                            event.preventDefault();
                            onSelectPrevious(payload);
                          }}
                        />
                      )
                    : undefined
                }
                stroke="var(--text-muted)"
                strokeDasharray="4 4"
                dot={false}
                isAnimationActive={false}
              />
            )}
            {secondaryLabel && (
              <Line
                dataKey="secondary"
                name={secondaryLabel}
                stroke="var(--text-muted)"
                strokeDasharray="2 3"
                dot={false}
                isAnimationActive={false}
              />
            )}
            {line ? (
              <Line
                dataKey="value"
                name={title}
                stroke={onSelect ? 'var(--accent-brand)' : 'var(--text-strong)'}
                strokeWidth={2}
                dot={onSelect ? (dot) => renderCurrentDot(dot, 2) : false}
                activeDot={onSelect ? renderCurrentDot : undefined}
                isAnimationActive={false}
              />
            ) : (
              <Bar
                dataKey="value"
                name={title}
                fill="var(--text-strong)"
                maxBarSize={44}
                onClick={(_bar, index, event) => {
                  if (!onSelect) return;
                  // The chart's hover index can lag behind a tap or a quick click.
                  event.preventDefault();
                  const point = points[index];
                  if (point) onSelect(point);
                }}
                isAnimationActive={false}
              />
            )}
          </ComposedChart>
        </ResponsiveContainer>
      </div>
      {onSelect && comparison && (
        <p className="text-xs text-text-muted">Dashed line · {previousLabel}</p>
      )}
      {secondaryLabel && <p className="text-xs text-text-muted">Dotted line · {secondaryLabel}</p>}
      {onSelect ? (
        <details className="mt-3">
          <summary className="cursor-pointer py-2 text-sm font-medium focus-visible:outline-ring">
            Chart values and details
          </summary>
          <div className="overflow-x-auto">{values}</div>
        </details>
      ) : (
        values
      )}
    </figure>
  );
}
