import { differenceInCalendarDays, parseISO } from 'date-fns';

// Project and milestone days are stored at midnight UTC. Keep their calendar
// fields intact when populating a date input or formatting in the browser.
export function projectDateInput(value: Date | string) {
  return new Date(value).toISOString().slice(0, 10);
}

export function projectCalendarDate(value: Date | string) {
  return parseISO(projectDateInput(value));
}

export function daysUntilProjectDate(value: Date | string, today = new Date()) {
  return differenceInCalendarDays(projectCalendarDate(value), today);
}

export const PROJECT_DATE_ORDER_MESSAGE = 'End date must be on or after the start date.';

export function projectDatesAreOrdered(
  startDate: Date | string | null | undefined,
  endDate: Date | string | null | undefined
): boolean {
  if (startDate == null || endDate == null) return true;
  return new Date(endDate).getTime() >= new Date(startDate).getTime();
}
