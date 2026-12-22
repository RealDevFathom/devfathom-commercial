import { formatWorkspaceDateTime } from '@/lib/timezone';
import { pharmacyCalendarDay } from '@/lib/pharmacy/business-day';

/** Keep bill times and payment labels available without loading the reporting catalogue. */
const PHARMACY_COPY = {
  unavailable: 'Unavailable',
  tender: {
    balance: 'Balance due',
    payments: 'Recorded payments',
    /** DEV-977 phase 3 (Counter v2 A2): the sum of the payments already recorded on a bill. */
    paidSoFar: 'Paid so far',
    nextPayment: 'Payment',
    remaining: 'Remaining after this payment',
    cashShort: 'Cash received is less than the payment amount.',
    locked: 'Payment locked',
  },
} as const;

export { PHARMACY_COPY as COUNTER_COPY };

/** Format an instant for display without changing its filtering or business-day meaning. */
export function formatShopTime(
  value: string | Date | null | undefined,
  timeZone = 'Asia/Karachi',
  now = new Date()
): string {
  if (!value || !Number.isFinite(new Date(value).getTime())) return PHARMACY_COPY.unavailable;
  const formatted = formatWorkspaceDateTime(value, timeZone);
  if (pharmacyCalendarDay(timeZone, new Date(value)) !== pharmacyCalendarDay(timeZone, now))
    return formatted;
  return `Today ${formatted.split(', ')[1]}`;
}
