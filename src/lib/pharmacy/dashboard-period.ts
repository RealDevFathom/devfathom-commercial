import { z } from 'zod';
import { shiftPharmacyDay } from './business-day';

export const dashboardRangeMessage = 'Choose a custom range of 366 days or fewer.';
export function dashboardRangeTooLong(from: string, to: string) {
  // Both endpoints count as trading days.
  return (Date.parse(to) - Date.parse(from)) / 86400000 >= 366;
}

export const dashboardDay = z
  .string()
  .regex(/^(19|20)\d{2}-\d{2}-\d{2}$/)
  .refine((day) => {
    const date = new Date(`${day}T00:00:00Z`);
    return Number.isFinite(+date) && date.toISOString().slice(0, 10) === day;
  }, 'Choose a valid business date.');
export const dashboardPeriodInput = z
  .object({
    view: z.enum(['live', 'all-time']).default('live'),
    preset: z
      .enum(['today', 'yesterday', 'week', 'month', 'last-month', 'year', 'all', 'custom'])
      .optional(),
    from: dashboardDay.optional(),
    to: dashboardDay.optional(),
    branchId: z.string().min(1).max(128).optional(),
  })
  .strict()
  .refine((v) => Boolean(v.from) === Boolean(v.to) && (!v.from || v.from <= v.to!), {
    message: 'Choose both dates, with the start before the end.',
  })
  .refine((v) => v.preset !== 'all' || v.view === 'all-time', {
    message: 'All time requires All-time sales.',
  })
  .refine((v) => v.preset !== 'custom' || Boolean(v.from && v.to), {
    message: 'Custom range requires both dates.',
  })
  .refine(
    (v) =>
      !v.from ||
      !v.to ||
      (v.preset && v.preset !== 'custom') ||
      !dashboardRangeTooLong(v.from, v.to),
    {
      message: dashboardRangeMessage,
    }
  );
export type DashboardPeriodInput = z.input<typeof dashboardPeriodInput>;
export const dashboardPresets = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['week', 'This week'],
  ['month', 'This month'],
  ['last-month', 'Last month'],
  ['year', 'This year'],
  ['custom', 'Custom range'],
] as const;

export type DashboardPeriodPreset = NonNullable<z.output<typeof dashboardPeriodInput>['preset']>;
export type ResolvedDashboardPeriod = {
  view: 'live' | 'all-time';
  preset: DashboardPeriodPreset;
  from: string;
  to: string;
};

export function resolveDashboardPeriod(
  input: DashboardPeriodInput,
  today: string,
  first: string
): ResolvedDashboardPeriod {
  const parsed = dashboardPeriodInput.parse(input);
  const preset =
    parsed.preset ?? (parsed.from ? 'custom' : parsed.view === 'all-time' ? 'all' : 'today');
  if (preset === 'all' && parsed.view !== 'all-time')
    throw new Error('All time requires All-time sales.');
  // Only a custom range is pinned to its dates. Every other preset moves with the calendar, so
  // a shared or refreshed "Today" link opened tomorrow means tomorrow; from/to in the URL are
  // then written for readability and recomputed here.
  if (preset === 'custom') {
    if (!parsed.from || !parsed.to) throw new Error('Choose both dates for a custom range.');
    return { view: parsed.view, preset, from: parsed.from, to: parsed.to };
  }
  let from = today,
    to = today;
  if (preset === 'yesterday') from = to = shiftPharmacyDay(today, -1);
  // Weeks start on Monday.
  if (preset === 'week')
    from = shiftPharmacyDay(today, -(new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7);
  if (preset === 'month') from = today.slice(0, 7) + '-01';
  if (preset === 'last-month') {
    to = shiftPharmacyDay(today.slice(0, 7) + '-01', -1);
    from = to.slice(0, 7) + '-01';
  }
  if (preset === 'year') from = today.slice(0, 4) + '-01-01';
  if (preset === 'all') from = first < today ? first : today;
  return { view: parsed.view, preset, from, to };
}

const day = (value: string, withYear: boolean) =>
  new Intl.DateTimeFormat('en-GB', {
    day: 'numeric',
    month: 'short',
    ...(withYear ? { year: 'numeric' as const } : {}),
    timeZone: 'UTC',
  }).format(new Date(value + 'T12:00:00Z'));

/** "1 Dec 2026" for one day, "1 Nov – 30 Nov 2026" or "1 Dec 2025 – 3 Jan 2026" for a range. */
export function formatDashboardDay(value: string) {
  return day(value, true);
}
export function formatDashboardPeriod({ from, to }: { from: string; to: string }) {
  if (from === to) return day(from, true);
  return `${day(from, from.slice(0, 4) !== to.slice(0, 4))} – ${day(to, true)}`;
}
