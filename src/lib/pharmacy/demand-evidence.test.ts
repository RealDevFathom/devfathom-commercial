import { describe, expect, it } from 'vitest';

import {
  backtestDemandEvidence,
  demandDateAfter,
  demandDateMs,
  demandInstantMs,
  forecastDemandEvidence,
  safeDemandTotal,
  type DemandBacktestInput,
  type DemandEvidenceDay,
  type DemandEvidenceInput,
} from './demand-evidence';

const dayMs = 86_400_000;
const observed = (
  date: string,
  units: number,
  knownAt = `${date}T20:00:00Z`
): DemandEvidenceDay => ({ date, knownAt, units, state: 'OBSERVED' });
const input: DemandEvidenceInput = {
  scope: { organizationId: 'business', branchId: 'branch', medicineId: 'medicine' },
  source: {
    kind: 'SYNTHETIC_FIXTURE',
    reference: 'Synthetic day ledger',
    asOf: '2024-03-12T00:00:00Z',
  },
  originDate: '2024-03-08',
  historyStartDate: '2024-03-01',
  horizonDays: 3,
  method: 'RECENT_MEAN',
  days: [],
};
const forecast = (patch: Partial<DemandEvidenceInput> = {}) =>
  forecastDemandEvidence({ ...input, ...patch });
const backtest = (patch: Partial<DemandBacktestInput> = {}) =>
  backtestDemandEvidence({ ...input, origins: [input.originDate], ...patch });

describe('demand date and integer helpers', () => {
  it('uses UTC labels through leap day, zero offset, negative offset, and a DST weekend', () => {
    expect(demandDateMs('2024-03-10') - demandDateMs('2024-03-09')).toBe(dayMs);
    expect(demandDateAfter('2024-02-28', 1)).toBe('2024-02-29');
    expect(demandDateAfter('2024-03-01', -1)).toBe('2024-02-29');
    expect(demandDateAfter('2024-02-29', 0)).toBe('2024-02-29');
    expect(demandDateAfter('0000-01-01', 0)).toBe('0000-01-01');
    expect(demandDateAfter('9999-12-30', 1)).toBe('9999-12-31');
    expect(() => demandDateAfter('9999-12-31', 1)).toThrow(RangeError);
    expect(() => demandDateAfter('0000-01-01', -1)).toThrow(RangeError);
    expect(() => demandDateAfter('2024-03-01', Number.POSITIVE_INFINITY)).toThrow(RangeError);
  });

  it.each(['', '2023-02-29', '2024-04-31', '2024-3-01', '2024-03-01T00:00:00Z'])(
    'rejects non-calendar label %j',
    (date) => expect(() => demandDateMs(date)).toThrow('valid YYYY-MM-DD')
  );

  it('normalizes explicit offsets and retains milliseconds', () => {
    expect(demandInstantMs('2024-03-01T05:30:00.125+05:30')).toBe(demandDateMs('2024-03-01') + 125);
    expect(demandInstantMs('2024-02-29T21:00:00-03:00')).toBe(demandDateMs('2024-03-01'));
  });

  it.each([
    '',
    '2024-03-01',
    '2024-03-01T00:00:00',
    '2024-03-01T00:00:00+24:00',
    '2024-02-30T00:00:00Z',
  ])('rejects invalid or timezone-free instant %j', (instant) =>
    expect(() => demandInstantMs(instant)).toThrow(RangeError)
  );

  it('sums empty, zero, and maximum safe totals and refuses invalid units or overflow', () => {
    expect(safeDemandTotal([])).toBe(0);
    expect(safeDemandTotal([0, Number.MAX_SAFE_INTEGER - 1, 1])).toBe(Number.MAX_SAFE_INTEGER);
    for (const values of [
      [-1],
      [0.5],
      [NaN],
      [Infinity],
      [Number.MAX_SAFE_INTEGER + 1],
      [Number.MAX_SAFE_INTEGER, 1],
    ]) {
      expect(() => safeDemandTotal(values)).toThrow('non-negative safe integers');
    }
  });
});

describe('forecastDemandEvidence', () => {
  it('uses exactly the observed pre-origin days available by cutoff and rounds the mean up', () => {
    const result = forecast({
      days: [
        observed('2024-02-29', 80),
        observed('2024-03-01', 0),
        observed('2024-03-02', 5, '2024-03-08T00:00:00Z'),
        observed('2024-03-03', 99, '2024-03-08T00:00:00.001Z'),
        { date: '2024-03-04', knownAt: '2024-03-04T22:00:00Z', state: 'UNKNOWN' },
        { date: '2024-03-05', knownAt: '2024-03-05T22:00:00Z', state: 'CLOSED' },
        {
          date: '2024-03-06',
          knownAt: '2024-03-06T22:00:00Z',
          state: 'STOCKOUT_CENSORED',
          units: 88,
        },
        observed('2024-03-08', 99),
      ],
      closures: [
        { date: '2024-03-08', knownAt: '2024-03-08T00:00:00.001Z' },
        { date: '2024-03-09', knownAt: '2024-03-08T00:00:00Z' },
      ],
    });
    expect(result).toMatchObject({
      label: 'CONDITIONAL_SCENARIO',
      scope: input.scope,
      source: input.source,
      timeBasis: 'UTC_DAY_START',
      period: { startDate: '2024-03-08', endDateExclusive: '2024-03-11' },
      coverage: {
        observedDays: 2,
        unknownDays: 3,
        closedDays: 1,
        censoredDays: 1,
        excludedFutureOrUnavailableRows: 2,
      },
    });
    expect(result.days).toEqual([
      {
        date: '2024-03-08',
        units: 3,
        method: 'RECENT_MEAN',
        evidenceDates: ['2024-03-01', '2024-03-02'],
      },
      { date: '2024-03-09', units: 0, method: 'KNOWN_CLOSED', evidenceDates: [] },
      {
        date: '2024-03-10',
        units: 3,
        method: 'RECENT_MEAN',
        evidenceDates: ['2024-03-01', '2024-03-02'],
      },
    ]);
  });

  it('uses an earlier source cutoff and distinguishes no evidence from observed zero', () => {
    const source = { ...input.source, asOf: '2024-03-04T00:00:00Z' };
    const rows = [observed('2024-03-03', 0, source.asOf), observed('2024-03-04', 80)];
    expect(forecast({ source, days: rows }).days[0]).toMatchObject({
      units: 0,
      method: 'RECENT_MEAN',
    });
    expect(forecast({ source, days: rows.slice(1) }).days[0]).toMatchObject({
      units: null,
      method: 'UNAVAILABLE',
    });
    expect(forecast().days.map((day) => day.units)).toEqual([null, null, null]);
  });

  it('uses the same pre-origin weekdays in subsequent forecast weeks and falls back on missing lags', () => {
    const result = forecast({
      method: 'WEEKLY_SEASONAL_NAIVE',
      horizonDays: 9,
      days: [observed('2024-03-01', 0), observed('2024-03-03', 5), observed('2024-03-08', 99)],
    });
    for (const index of [0, 7]) {
      expect(result.days[index]).toMatchObject({
        units: 0,
        method: 'WEEKLY_SEASONAL_NAIVE',
        evidenceDates: ['2024-03-01'],
      });
    }
    for (const index of [1, 8]) {
      expect(result.days[index]).toMatchObject({
        units: 3,
        method: 'RECENT_MEAN',
        evidenceDates: ['2024-03-01', '2024-03-03'],
      });
    }
    expect(result.days[2]).toMatchObject({
      units: 5,
      method: 'WEEKLY_SEASONAL_NAIVE',
      evidenceDates: ['2024-03-03'],
    });
  });

  it('uses learned uplift only within its matching window, rounding up and respecting closures first', () => {
    const result = forecast({
      days: [observed('2024-03-01', 3), observed('2024-03-02', 4)],
      closures: [{ date: '2024-03-09', knownAt: '2024-03-07T00:00:00Z' }],
      seasonalCalendar: {
        config: { minBaselineDays: 1, minWindowDays: 1 },
        windows: [
          {
            kind: 'FLU',
            label: 'Past flu',
            startDate: '2024-03-02',
            endDateExclusive: '2024-03-03',
          },
          {
            kind: 'FLU',
            label: 'Future flu',
            startDate: '2024-03-08',
            endDateExclusive: '2024-03-10',
          },
          {
            kind: 'DENGUE',
            label: 'Future dengue',
            startDate: '2024-03-10',
            endDateExclusive: '2024-03-11',
          },
        ],
      },
    });
    expect(result.seasonalCalendar).toMatchObject({ baselineDays: 1, baselineMeanUnits: 3 });
    expect(result.days[0]).toMatchObject({
      units: 4,
      method: 'SEASONAL_CALENDAR',
      evidenceDates: ['2024-03-02'],
      seasonal: { key: 'FLU', baselineMeanUnits: 3 },
    });
    expect(result.days[1]).toMatchObject({ units: 0, method: 'KNOWN_CLOSED' });
    expect(result.days[2]).toMatchObject({ units: 4, method: 'RECENT_MEAN' });
  });

  it('accepts the exact history, horizon, row, and closure maxima', () => {
    const start = '2014-03-01';
    const base = Date.parse(`${start}T00:00:00Z`);
    const days = Array.from({ length: 10_000 }, (_, i) =>
      observed(
        new Date(base + i * dayMs).toISOString().slice(0, 10),
        i === 0 ? Number.MAX_SAFE_INTEGER : 0
      )
    );
    const result = forecast({
      historyStartDate: start,
      originDate: '2024-03-08',
      horizonDays: 366,
      days,
      closures: days.map(({ date, knownAt }) => ({ date, knownAt })),
    });
    expect(result.coverage.observedDays).toBe(3660);
    expect(result.coverage.excludedFutureOrUnavailableRows).toBe(6340);
    expect(result.days).toHaveLength(366);
    expect(result.days[0]?.units).toBe(2_460_983_402_935);
    expect(forecast({ historyStartDate: '2024-03-07', horizonDays: 1 }).coverage.unknownDays).toBe(
      1
    );
  });

  it.each<[Partial<DemandEvidenceInput>, string]>([
    [{ scope: { ...input.scope, organizationId: '' } }, 'Demand scope'],
    [{ scope: { ...input.scope, branchId: ' ' } }, 'Demand scope'],
    [{ scope: { ...input.scope, medicineId: '' } }, 'Demand scope'],
    [{ source: { ...input.source, reference: ' ' } }, 'Demand provenance'],
    [
      { source: { ...input.source, kind: 'OTHER' as DemandEvidenceInput['source']['kind'] } },
      'Demand provenance',
    ],
    [{ source: { ...input.source, asOf: '' } }, 'explicit timezone'],
    [{ method: 'OTHER' as DemandEvidenceInput['method'] }, 'Unsupported demand method'],
    [{ originDate: '' }, 'valid YYYY-MM-DD'],
    [{ historyStartDate: '2024-02-30' }, 'valid YYYY-MM-DD'],
    [{ historyStartDate: '2024-03-08' }, 'Demand history'],
    [{ historyStartDate: '2024-03-09' }, 'Demand history'],
    [{ historyStartDate: '2014-02-28' }, 'Demand history'],
    [{ horizonDays: -1 }, 'horizon'],
    [{ horizonDays: 0 }, 'horizon'],
    [{ horizonDays: 1.5 }, 'horizon'],
    [{ horizonDays: 367 }, 'horizon'],
    [{ originDate: '9999-12-31', historyStartDate: '9999-12-30' }, 'valid YYYY-MM-DD'],
    [{ days: Array(10_001).fill(observed('2024-03-01', 1)) }, 'Demand history'],
    [{ days: [observed('2024-03-01', 1), observed('2024-03-01', 2)] }, 'Duplicate demand date'],
    [{ days: [observed('', 1)] }, 'valid YYYY-MM-DD'],
    [{ days: [observed('2024-03-01', 1, '')] }, 'explicit timezone'],
    [{ days: [observed('2024-03-01', -1)] }, 'non-negative safe integers'],
    [
      {
        days: [
          { date: '2024-03-01', knownAt: input.source.asOf, state: 'STOCKOUT_CENSORED', units: -1 },
        ],
      },
      'non-negative safe integers',
    ],
    [
      { days: [{ ...observed('2024-03-01', 1), state: 'CLOSED' } as DemandEvidenceDay] },
      'Invalid demand state',
    ],
    [
      { days: [{ ...observed('2024-03-01', 1), state: 'OTHER' } as unknown as DemandEvidenceDay] },
      'Invalid demand state',
    ],
    [
      { days: [observed('2024-03-01', Number.MAX_SAFE_INTEGER), observed('2024-03-02', 1)] },
      'non-negative safe integers',
    ],
    [
      { closures: Array(10_001).fill({ date: '2024-03-08', knownAt: input.source.asOf }) },
      'Too many closure dates',
    ],
    [
      {
        closures: [
          { date: '2024-03-08', knownAt: input.source.asOf },
          { date: '2024-03-08', knownAt: input.source.asOf },
        ],
      },
      'Duplicate closure date',
    ],
    [{ closures: [{ date: '', knownAt: input.source.asOf }] }, 'valid YYYY-MM-DD'],
    [{ closures: [{ date: '2024-03-08', knownAt: '' }] }, 'explicit timezone'],
  ])('rejects invalid scenario input at boundary %#', (patch, error) => {
    expect(() => forecast(patch)).toThrow(error);
  });

  // Recent mean does not need a weekly lag, but the forecast computes one unconditionally.
  it.fails('can forecast within the first supported calendar week using recent mean', () => {
    expect(
      forecast({
        historyStartDate: '0000-01-01',
        originDate: '0000-01-02',
        horizonDays: 1,
        days: [observed('0000-01-01', 2)],
      }).days[0]
    ).toMatchObject({ date: '0000-01-02', units: 2, method: 'RECENT_MEAN' });
  });
});

describe('backtestDemandEvidence', () => {
  it('scores the same pairs for both methods with signed bias and weighted error', () => {
    const result = backtest({
      horizonDays: 5,
      days: [
        observed('2024-03-01', 2),
        observed('2024-03-03', 6),
        observed('2024-03-08', 3),
        observed('2024-03-09', 0),
        {
          date: '2024-03-10',
          knownAt: '2024-03-11T00:00:00Z',
          state: 'STOCKOUT_CENSORED',
          units: 30,
        },
        observed('2024-03-11', 50, '2024-03-12T00:00:00.001Z'),
        observed('2024-03-12', 5, '2024-03-12T00:00:00Z'),
      ],
    });
    expect(result.folds[0]?.days).toEqual([
      {
        date: '2024-03-08',
        actualUnits: 3,
        recentMeanUnits: 4,
        seasonalNaiveUnits: 2,
        scored: true,
      },
      {
        date: '2024-03-09',
        actualUnits: 0,
        recentMeanUnits: 4,
        seasonalNaiveUnits: 4,
        scored: true,
      },
      {
        date: '2024-03-10',
        actualUnits: null,
        recentMeanUnits: 4,
        seasonalNaiveUnits: 6,
        scored: false,
      },
      {
        date: '2024-03-11',
        actualUnits: null,
        recentMeanUnits: 4,
        seasonalNaiveUnits: 4,
        scored: false,
      },
      {
        date: '2024-03-12',
        actualUnits: 5,
        recentMeanUnits: 4,
        seasonalNaiveUnits: 4,
        scored: true,
      },
    ]);
    expect(result.excludedPairs).toBe(2);
    expect(result.metrics.RECENT_MEAN).toEqual({
      sampleCount: 3,
      maeUnits: 2,
      biasUnits: 4 / 3,
      wapePercent: 75,
    });
    expect(result.metrics.WEEKLY_SEASONAL_NAIVE).toEqual({
      sampleCount: 3,
      maeUnits: 2,
      biasUnits: 2 / 3,
      wapePercent: 75,
    });
  });

  it('does not score unavailable predictions and leaves WAPE null when actuals total zero', () => {
    const zero = observed('2024-03-08', 0);
    const unavailable = backtest({ horizonDays: 1, days: [zero] });
    expect(unavailable.folds[0]?.days[0]).toMatchObject({ actualUnits: 0, scored: false });
    expect(unavailable.excludedPairs).toBe(1);
    expect(unavailable.metrics.RECENT_MEAN).toEqual({
      sampleCount: 0,
      maeUnits: null,
      biasUnits: null,
      wapePercent: null,
    });
    expect(
      backtest({ horizonDays: 1, days: [observed('2024-03-01', 2), zero] }).metrics.RECENT_MEAN
    ).toEqual({ sampleCount: 1, maeUnits: 2, biasUnits: 2, wapePercent: null });
  });

  it('counts overlapping forecasts as separate decisions, learning only what is available at each origin', () => {
    const result = backtest({
      origins: ['2024-03-08', '2024-03-09'],
      horizonDays: 2,
      days: [observed('2024-03-01', 2), observed('2024-03-08', 8), observed('2024-03-09', 5)],
    });
    expect(
      result.folds.map((fold) =>
        fold.days.map(({ recentMeanUnits, scored }) => [recentMeanUnits, scored])
      )
    ).toEqual([
      [
        [2, true],
        [2, true],
      ],
      [
        [5, true],
        [5, false],
      ],
    ]);
    expect(result.metrics.RECENT_MEAN.sampleCount).toBe(3);
    expect(result.period).toEqual({ startDate: '2024-03-08', endDateExclusive: '2024-03-11' });
  });

  it('accepts 100 ordered origins but rejects empty, overlong, duplicate, descending and invalid origins', () => {
    const origins = Array.from({ length: 100 }, (_, i) => demandDateAfter(input.originDate, i));
    expect(backtest({ origins, horizonDays: 1 }).folds).toHaveLength(100);
    for (const invalid of [[], [...origins, '2025-01-01']]) {
      expect(() => backtest({ origins: invalid })).toThrow('requires 1..100 origins');
    }
    for (const invalid of [
      ['2024-03-08', '2024-03-08'],
      ['2024-03-09', '2024-03-08'],
    ]) {
      expect(() => backtest({ origins: invalid })).toThrow('origins must increase');
    }
    expect(() => backtest({ origins: ['2024-02-30'] })).toThrow('valid YYYY-MM-DD');
  });

  it('refuses overflow in cumulative absolute errors and observed totals', () => {
    const max = Number.MAX_SAFE_INTEGER;
    expect(() =>
      backtest({
        days: [observed('2024-03-01', max), observed('2024-03-08', 0), observed('2024-03-09', 0)],
      })
    ).toThrow('non-negative safe integers');
    expect(() =>
      backtest({
        days: [observed('2024-03-01', max), observed('2024-03-08', max), observed('2024-03-09', 1)],
      })
    ).toThrow('non-negative safe integers');
  });
});
