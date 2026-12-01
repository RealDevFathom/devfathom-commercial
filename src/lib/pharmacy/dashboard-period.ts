import { z } from 'zod';
import { shiftPharmacyDay } from './business-day';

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
  });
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

export function resolveDashboardPeriod(input: DashboardPeriodInput, today: string, first: string) {
  const parsed = dashboardPeriodInput.parse(input);
  const preset =
    parsed.preset ?? (parsed.from ? 'custom' : parsed.view === 'all-time' ? 'all' : 'today');
  if (preset === 'all' && parsed.view !== 'all-time')
    throw new Error('All time requires All-time sales.');
  if (parsed.from && parsed.to)
    return { view: parsed.view, preset, from: parsed.from, to: parsed.to };
  let from = today,
    to = today;
  if (preset === 'yesterday') from = to = shiftPharmacyDay(today, -1);
  if (preset === 'week')
    from = shiftPharmacyDay(today, -(new Date(today + 'T12:00:00Z').getUTCDay() + 6) % 7);
  if (preset === 'month') from = today.slice(0, 7) + '-01';
  if (preset === 'last-month') {
    to = shiftPharmacyDay(today.slice(0, 7) + '-01', -1);
    from = to.slice(0, 7) + '-01';
  }
  if (preset === 'year') from = today.slice(0, 4) + '-01-01';
  if (preset === 'all') from = first < today ? first : today;
  if (preset === 'custom') throw new Error('Choose both dates for a custom range.');
  return { view: parsed.view, preset, from, to };
}
