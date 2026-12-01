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
  resolveDashboardPeriod,
  type DashboardPeriodInput,
} from '@/lib/pharmacy/dashboard-period';

type Period = ReturnType<typeof resolveDashboardPeriod>;
export function useDashboardSalesPeriod(today: string) {
  const router = useRouter(),
    path = usePathname(),
    search = useSearchParams();
  const raw = Object.fromEntries(
    ['view', 'preset', 'from', 'to'].flatMap((key) =>
      search.get(key) ? [[key, search.get(key)!]] : []
    )
  );
  const parsed = dashboardPeriodInput.safeParse(raw);
  const input: DashboardPeriodInput = parsed.success
    ? parsed.data
    : { view: 'live', preset: 'today' };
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
  const period = resolveDashboardPeriod(
    input.preset === 'custom' && !input.from ? { view: input.view } : input,
    today,
    today
  );
  return { input, period, navigate, invalid: !parsed.success, search };
}

export function DashboardSalesFilter({
  control,
  resolved,
  disabled,
}: {
  control: ReturnType<typeof useDashboardSalesPeriod>;
  resolved?: Period;
  disabled?: boolean;
}) {
  const { input, period, navigate, search } = control;
  const active = resolved ?? period;
  const [custom, setCustom] = useState(false);
  const [from, setFrom] = useState(active.from),
    [to, setTo] = useState(active.to);
  const canonical = resolved && new URLSearchParams(resolved).toString();
  useEffect(() => {
    if (!resolved) return;
    if (
      ['view', 'preset', 'from', 'to'].some(
        (key) => search.get(key) !== resolved[key as keyof Period]
      )
    )
      navigate(resolved, true);
    // Canonicalize only after the server has resolved branch clocks and lifetime bounds.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [canonical]);
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-3" aria-label="Sales period">
      <div className="flex flex-wrap items-end gap-3">
        <FilterChips
          role="group"
          aria-label="Sales view"
          className="min-h-11 [&_button]:min-h-11"
          value={input.view ?? 'live'}
          items={[
            { value: 'live', label: 'Live sales' },
            { value: 'all-time', label: 'All-time sales' },
          ]}
          onChange={(view) => {
            setCustom(false);
            navigate({
              view,
              preset: view === 'live' ? 'today' : 'all',
              from: undefined,
              to: undefined,
            });
          }}
        />
        <label className="grid gap-1 text-sm">
          Period
          <SelectField
            value={custom ? 'custom' : active.preset}
            disabled={disabled}
            className="min-h-11"
            onChange={(event) => {
              const preset = event.target.value;
              setCustom(preset === 'custom');
              if (preset === 'custom') {
                setFrom(active.from);
                setTo(active.to);
                return;
              }
              navigate({ preset, from: undefined, to: undefined });
            }}
          >
            {input.view === 'all-time' && <option value="all">All time</option>}
            {dashboardPresets.map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </SelectField>
        </label>
      </div>
      <div className="flex flex-wrap items-end gap-3">
        {(custom || active.preset === 'custom') && (
          <form
            className="flex flex-wrap items-end gap-3"
            onSubmit={(event) => {
              event.preventDefault();
              if (
                dashboardPeriodInput.safeParse({ view: input.view, preset: 'custom', from, to })
                  .success
              )
                navigate({ preset: 'custom', from, to });
            }}
          >
            <label className="grid gap-1 text-sm">
              From
              <Input
                className="min-h-11"
                type="date"
                required
                value={from}
                max={to}
                onChange={(event) => setFrom(event.target.value)}
              />
            </label>
            <label className="grid gap-1 text-sm">
              To
              <Input
                className="min-h-11"
                type="date"
                required
                value={to}
                min={from}
                onChange={(event) => setTo(event.target.value)}
              />
            </label>
            <Button type="submit" disabled={disabled || !from || !to || from > to}>
              Apply range
            </Button>
          </form>
        )}
        <p className="pb-2 text-sm text-text-muted">
          {active.from} – {active.to} · branch business dates
        </p>
      </div>
      {control.invalid && (
        <p role="status" className="text-sm text-text-muted">
          Invalid sales link. Showing Live sales for today.
        </p>
      )}
    </fieldset>
  );
}
