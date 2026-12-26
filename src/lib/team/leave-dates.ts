// HTML date inputs are stored as UTC calendar dates, independent of the viewer’s time zone.
export const monthDayFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  timeZone: 'UTC',
});
export const calendarDateFormat = new Intl.DateTimeFormat('en-US', {
  month: 'short',
  day: 'numeric',
  year: 'numeric',
  timeZone: 'UTC',
});

export function formatDateRange(range: { startDate: Date | string; endDate: Date | string }) {
  return `${monthDayFormat.format(new Date(range.startDate))} – ${calendarDateFormat.format(new Date(range.endDate))}`;
}

export function leaveDayMs(date: Date) {
  return Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate());
}

// Count both endpoints, even when daylight saving changes within the range.
export function leaveDayCount(start: Date, end: Date): number {
  return Math.max(0, (leaveDayMs(end) - leaveDayMs(start)) / 86_400_000 + 1);
}
