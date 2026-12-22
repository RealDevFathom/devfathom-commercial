import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';

/**
 * One rule for "how many days are left" on a batch, used by the counter, the stock signals and
 * the near-expiry board so the three can never disagree.
 *
 * A stored expiry is the EXCLUSIVE boundary: the first instant the lot may no longer be sold
 * (the next local midnight after the printed date, see `expiryInstant`), and a lot is expired
 * and sale-blocked once `expiresAt <= now` (`hasKnownExpiryPassed`). So days are counted from
 * the last sellable instant, `expiresAt - 1 ms`, in whole calendar days on the organisation's
 * own clock, never as elapsed 24-hour blocks. A lot printed to expire today has 0 days left and
 * is still sellable; once the boundary passes it is expired and is never near expiry, so the two
 * rules meet with no gap and no overlap. The answer does not change with the time of day.
 */

/** Days ahead of today a batch is flagged near expiry, on every screen. */
export const NEAR_EXPIRY_WINDOW_DAYS = 90;

const NEAR_EXPIRY_BANDS = [30, 60, NEAR_EXPIRY_WINDOW_DAYS] as const;

/** Name the smallest standard window containing an already eligible lot. Today is day zero. */
export function nearExpiryAlertBand(daysLeft: number) {
  return NEAR_EXPIRY_BANDS.find((limit) => daysLeft >= 0 && daysLeft <= limit);
}

const DAY_MS = 86_400_000;

function civilDayNumber(day: string): number {
  const [year, month, date] = day.split('-').map(Number);
  return Date.UTC(year, month - 1, date) / DAY_MS;
}

/**
 * Whole calendar days from `now` to the last sellable day of a lot stored to expire at `expiry`
 * (exclusive), on the organisation's calendar. 0 means the last sellable day is today. A missing
 * or invalid zone reads as UTC. Returns NaN for an invalid date.
 */
export function daysUntilExpiry(
  expiry: Date,
  now: Date,
  timezone: string | null | undefined
): number {
  if (!Number.isFinite(expiry.getTime()) || !Number.isFinite(now.getTime())) return Number.NaN;
  const lastSellable = new Date(expiry.getTime() - 1);
  return (
    civilDayNumber(pharmacyCalendarDay(timezone, lastSellable)) -
    civilDayNumber(pharmacyCalendarDay(timezone, now))
  );
}

/**
 * True while a batch can still be sold (`expiry > now`, the opposite of `hasKnownExpiryPassed`)
 * and its last sellable day is within `windowDays` calendar days.
 */
export function isNearExpiry(
  expiry: Date,
  now: Date,
  timezone: string | null | undefined,
  windowDays: number = NEAR_EXPIRY_WINDOW_DAYS
): boolean {
  if (!(expiry.getTime() > now.getTime())) return false;
  const days = daysUntilExpiry(expiry, now, timezone);
  return Number.isFinite(days) && days >= 0 && days <= windowDays;
}
