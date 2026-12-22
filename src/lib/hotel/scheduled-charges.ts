import type { HotelExtraRecurrence } from '@/generated/prisma/client';

// A period follows the property's calendar (Monday or the first of the
// month), exactly like the allocation of period prices to accommodation days.
export function scheduledChargeDates(
  item: { startDate: Date; stopDate: Date | null; recurrence: HotelExtraRecurrence },
  nights: readonly string[],
  cycle: string
) {
  const start = item.startDate.toISOString().slice(0, 10);
  const stop = item.stopDate?.toISOString().slice(0, 10);
  return [...new Set(nights)].sort().filter((day) => {
    if (day < start || (stop && day >= stop) || item.recurrence === 'NONE') return false;
    if (day === start || item.recurrence === 'PER_NIGHT') return true;
    if (item.recurrence !== 'PER_PERIOD') return false;
    return cycle === 'WEEKLY'
      ? new Date(day).getUTCDay() === 1
      : cycle === 'MONTHLY' && day.endsWith('-01');
  });
}
