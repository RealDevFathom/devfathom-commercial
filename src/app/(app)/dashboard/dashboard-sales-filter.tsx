'use client';

import { useEffect, useState } from 'react';
import { usePathname, useRouter, useSearchParams } from 'next/navigation';
import { FilterChips } from '@/components/ui/filter-chips';
import { SelectField } from '@/components/ui/select-field';
import { Input } from '@/components/ui/input';
import { Button } from '@/components/ui/button';
import {
  dashboardPeriodInput,
  dashboardPresets,
  dashboardRangeMessage,
  dashboardRangeTooLong,
  formatDashboardPeriod,
  resolveDashboardPeriod,
  type DashboardPeriodInput,
  type ResolvedDashboardPeriod,
} from '@/lib/pharmacy/dashboard-period';

const keys = ['view', 'preset', 'from', 'to'] as const;

/** Reads `?view=&preset=&from=&to=`; a malformed link falls back to Live, today. */
export function useDashboardSalesPeriod(today: string) {
  const router = useRouter(),
    path = usePathname(),
    search = useSearchParams();
  const raw = Object.fromEntries(
    keys.flatMap((key) => (search.get(key) ? [[key, search.get(key)!]] : []))
  );
  const parsed = dashboardPeriodInput.safeParse(raw);
  const period = resolveDashboardPeriod(parsed.success ? parsed.data : {}, today, today);
  const input: DashboardPeriodInput =
    period.preset === 'custom' ? period : { view: period.view, preset: period.preset };
  const navigate = (patch: Record<string, string | undefined>, replace = false) => {
    const next = new URLSearchParams(search.toString());
    for (const [key, value] of Object.entries(patch)) {
      if (value === undefined) next.delete(key);
      else next.set(key, value);
    }
    const url = `${path}?${next}`;
    if (replace) router.replace(url, { scroll: false });
    else router.push(url, { scroll: false });
  };
  const linkError = !parsed.success
    ? parsed.error.issues.some((issue) => issue.message === dashboardRangeMessage)
      ? dashboardRangeMessage
      : "That dashboard link wasn't valid, so it shows Live for today."
    : null;
  return { input, period, navigate, linkError, search };
}

/**
 * One toolbar for both views: the Live | All-time sales switch, then the period. Each view
 * opens on its own default period (Live: today; All-time: everything) and every preset is
 * available in both.
 */
export function DashboardSalesFilter({
  control,
  resolved,
}: {
  control: ReturnType<typeof useDashboardSalesPeriod>;
  /** The server's period, once branch clocks and the first sale day are known. */
  resolved?: ResolvedDashboardPeriod;
}) {
  const { input, period, navigate, search, linkError } = control;
  const active = resolved ?? period;
  const view = input.view ?? 'live';
  const [custom, setCustom] = useState(active.preset === 'custom');
  const [from, setFrom] = useState(active.from),
    [to, setTo] = useState(active.to);
  const canonical = resolved && new URLSearchParams(resolved).toString();
  useEffect(() => {
    if (!resolved || linkError) return;
    // Write the server's dates beside the preset so the link reads plainly; replace, not
    // push, so Back still leaves the dashboard in one step.
    if (keys.some((key) => search.get(key) !== resolved[key])) navigate(resolved, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonical, linkError]);
  const tooLong = dashboardRangeTooLong(from, to);
  const rangeValid = Boolean(from && to && from <= to && !tooLong);
  return (
    <section aria-label="Sales period" className="flex min-w-0 flex-col gap-3">
      <div className="flex flex-wrap items-end gap-3">
        <FilterChips
          variant="segmented"
          role="group"
          aria-label="Sales view"
          value={view}
          items={[
            { value: 'live', label: 'Live' },
            { value: 'all-time', label: 'All-time sales' },
          ]}
          onChange={(next) => {
            if (next === view) return;
            setCustom(false);
            navigate({
              view: next,
              preset: next === 'live' ? 'today' : 'all',
              from: undefined,
              to: undefined,
            });
          }}
        />
        <label className="grid min-w-44 gap-1 text-xs font-medium text-text-muted">
          Period
          <SelectField
            value={custom ? 'custom' : active.preset}
            onChange={(event) => {
              const preset = event.target.value;
              if (preset === 'custom') {
                setCustom(true);
                setFrom(active.from);
                setTo(active.to);
                return;
              }
              setCustom(false);
              navigate({ preset, from: undefined, to: undefined });
            }}
          >
            {view === 'all-time' && <option value="all">All time</option>}
            {dashboardPresets.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
        </label>
        {custom && (
          <form
            className="flex flex-wrap items-end gap-3"
            aria-label="Custom range"
            onSubmit={(event) => {
              event.preventDefault();
              if (rangeValid) navigate({ preset: 'custom', from, to });
            }}
          >
            <label className="grid gap-1 text-xs font-medium text-text-muted">
              From
              <Input
                className="min-h-11"
                type="date"
                required
                value={from}
                max={to || undefined}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label className="grid gap-1 text-xs font-medium text-text-muted">
              To
              <Input
                className="min-h-11"
                type="date"
                required
                value={to}
                min={from || undefined}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
            <Button type="submit" className="min-h-11" disabled={!rangeValid}>
              Show range
            </Button>
          </form>
        )}
      </div>
      <p className="text-sm text-text-muted">
        <span className="font-medium text-text-body">{formatDashboardPeriod(active)}</span> · each
        day ends at the branch&apos;s day-end time
      </p>
      {(linkError || (custom && tooLong)) && (
        <p role="status" className="text-sm text-text-muted">
          {linkError ?? dashboardRangeMessage}
        </p>
      )}
    </section>
  );
}
