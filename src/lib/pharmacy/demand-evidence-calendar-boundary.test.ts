import { expect, it } from 'vitest';

import { forecastDemandEvidence } from './forecasting';

it.each(['RECENT_MEAN', 'WEEKLY_SEASONAL_NAIVE'] as const)(
  'uses the available history for %s when the weekly lag predates the calendar',
  (method) => {
    const forecast = forecastDemandEvidence({
      scope: { organizationId: 'business', branchId: 'branch', medicineId: 'medicine' },
      source: {
        kind: 'SYNTHETIC_FIXTURE',
        reference: 'First supported forecast week',
        asOf: '0000-01-02T00:00:00Z',
      },
      historyStartDate: '0000-01-01',
      originDate: '0000-01-02',
      horizonDays: 1,
      method,
      days: [{ date: '0000-01-01', knownAt: '0000-01-01T20:00:00Z', state: 'OBSERVED', units: 2 }],
    });

    expect(forecast.days).toEqual([
      { date: '0000-01-02', units: 2, method: 'RECENT_MEAN', evidenceDates: ['0000-01-01'] },
    ]);
  }
);
