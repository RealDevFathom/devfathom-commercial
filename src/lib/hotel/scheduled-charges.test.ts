import { describe, it, expect } from 'vitest';
import { scheduledChargeDates } from './scheduled-charges';
describe('charges for an in-house service', () => {
  const dates = [
    '2026-01-30',
    '2026-01-31',
    '2026-02-01',
    '2026-02-02',
    '2026-02-02',
    '2026-02-03',
  ];
  const term = { startDate: new Date('2026-01-31'), stopDate: new Date('2026-02-03') };
  it('stops on the requested day, deduplicates extensions and charges once per stay or guest', () => {
    expect(scheduledChargeDates({ ...term, recurrence: 'PER_NIGHT' }, dates, 'WEEKLY')).toEqual(
      dates.slice(1, 4)
    );
    for (const recurrence of ['PER_STAY', 'PER_PERSON'] as const)
      expect(scheduledChargeDates({ ...term, recurrence }, dates, 'WEEKLY')).toEqual([dates[1]]);
  });
  it('uses calendar boundaries after activation', () => {
    const item = { ...term, recurrence: 'PER_PERIOD' as const };
    expect(scheduledChargeDates(item, dates, 'WEEKLY')).toEqual([dates[1], dates[3]]);
    expect(scheduledChargeDates(item, dates, 'MONTHLY')).toEqual([dates[1], dates[2]]);
  });
});
