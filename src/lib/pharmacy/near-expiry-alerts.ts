import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';

/**
 * One rule for "how many days are left" on a batch, used by the counter, the stock signals and
 * the near-expiry board so the three can never disagree.
 *
 * A printed expiry is a calendar date, so days are counted in whole calendar days on the
 * organisation's own clock, never as elapsed 24-hour blocks. A batch that expires today has 0
 * days left and is still saleable, so it counts as near expiry; it is expired from tomorrow.
 * The answer does not change with the time of day the question is asked.
 */

const DAY_MS = 86_400_000;

function civilDayNumber(day: string): number {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date) / DAY_MS;
}

/**
 * Whole calendar days from `now` to `expiry` on the organisation's calendar. 0 means it expires
 * today, negative means it has already expired. A missing or invalid zone reads as UTC. Returns
 * NaN for an invalid date.
 */
export function daysUntilExpiry(
  expiry: Date,
  now: Date,
  timezone: string | null | undefined
): number {
  if (!Number.isFinite(expiry.getTime()) || !Number.isFinite(now.getTime())) return Number.NaN;
  return (
    civilDayNumber(pharmacyCalendarDay(timezone, expiry)) -
    civilDayNumber(pharmacyCalendarDay(timezone, now))
  );
}

/** True while a batch is not yet expired and ends within `windowDays` calendar days. */
export function isNearExpiry(
  expiry: Date,
  now: Date,
  timezone: string | null | undefined,
  windowDays: number
): boolean {
  const days = daysUntilExpiry(expiry, now, timezone);
  return Number.isFinite(days) && days >= 0 && days <= windowDays;
}
