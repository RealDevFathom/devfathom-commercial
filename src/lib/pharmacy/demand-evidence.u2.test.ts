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

const max = Number.MAX_SAFE_INTEGER;
const originDate = '2026-01-08';
const midnight = '2026-01-08T00:00:00.000Z';
const historyStartDate = '2026-01-01';

function observed(date: string, units: number, knownAt = `${date}T23:00:00Z`): DemandEvidenceDay {
  return { date, units, knownAt, state: 'OBSERVED' };
}

function stockoutWithoutSale(date: string): DemandEvidenceDay {
  return { date, units: 0, knownAt: `${date}T23:00:00Z`, state: 'STOCKOUT_CENSORED' };
}

function backtestInput(overrides: Partial<DemandBacktestInput> = {}): DemandBacktestInput {
  return {
    scope: { organizationId: 'u2-org', branchId: 'u2-branch', medicineId: 'u2-medicine' },
    source: { kind: 'SYNTHETIC_FIXTURE', reference: 'u2', asOf: '2026-01-10T00:00:00Z' },
    origins: [originDate],
    historyStartDate,
    horizonDays: 1,
    days: [],
    ...overrides,
  };
}

function forecastInput(overrides: Partial<DemandEvidenceInput> = {}): DemandEvidenceInput {
  const {
    origins: [origin],
    ...input
  } = backtestInput();
  return { ...input, originDate: origin!, method: 'RECENT_MEAN', ...overrides };
}

function freezeTree<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const child of Object.values(value)) freezeTree(child);
    Object.freeze(value);
  }
  return value;
}

describe('demandDateMs', () => {
  it.each([
    ['2024-02-29', Date.UTC(2024, 1, 29)],
    ['2026-01-01', Date.UTC(2026, 0, 1)],
  ])('treats %s as a UTC midnight label', (date, expected) => {
    expect(demandDateMs(date)).toBe(expected);
  });

  it.each(['', '2025-02-29', '2026-01-01T00:00:00Z'])('rejects date label %j', (date) => {
    expect(() => demandDateMs(date)).toThrow(RangeError);
  });
});

describe('demandInstantMs', () => {
  it.each([
    ['2026-01-07T23:59:59.999Z', -1],
    ['2026-01-08T00:00:00Z', 0],
    ['2026-01-08T00:00:00.001Z', 1],
    ['2026-01-07T19:00:00-05:00', 0],
    ['2026-01-08T05:00:00+05:00', 0],
  ])('maps %s to UTC midnight plus %i ms', (value, offset) => {
    expect(demandInstantMs(value)).toBe(Date.UTC(2026, 0, 8) + offset);
  });

  it.each(['', '2026-01-08T00:00:00', '2025-02-29T00:00:00Z'])('rejects instant %j', (value) => {
    expect(() => demandInstantMs(value)).toThrow(RangeError);
  });
});

describe('demandDateAfter', () => {
  it.each([
    ['2025-12-31', 1, '2026-01-01'],
    ['2024-03-01', -1, '2024-02-29'],
    ['2026-01-08', 0, '2026-01-08'],
  ])('shifts %s by %i days', (date, days, expected) => {
    expect(demandDateAfter(date, days)).toBe(expected);
  });

  it.each([
    ['', 1],
    ['9999-12-31', 1],
  ])('rejects shifts from %j by %i when a date is invalid', (date, days) => {
    expect(() => demandDateAfter(date, days)).toThrow(RangeError);
  });
});

describe('safeDemandTotal', () => {
  it.each([
    { label: 'empty input', values: [], total: 0 },
    { label: 'zero quantity', values: [0, 0], total: 0 },
    { label: 'integer precision at the safe limit', values: [max - 2, 1, 1], total: max },
  ])('sums $label without mutating the array', ({ values, total }) => {
    const input = Object.freeze([...values]);
    expect(safeDemandTotal(input)).toBe(total);
    expect(input).toStrictEqual(values);
  });

  it.each([
    { label: 'negative quantity', values: [9, -1] },
    { label: 'fractional quantity', values: [0.5] },
    { label: 'non-finite quantity', values: [Infinity] },
    { label: 'unsafe single quantity', values: [max + 1] },
    { label: 'unsafe aggregate', values: [max, 1] },
  ])('rejects $label', ({ values }) => {
    expect(() => safeDemandTotal(Object.freeze([...values]))).toThrow(
      'Demand units and totals must be non-negative safe integers'
    );
  });
});

describe('forecastDemandEvidence', () => {
  it.each([
    { label: 'empty history', days: [], coverage: [0, 7, 0], units: null, dates: [] },
    {
      label: 'stockout ask with no sale',
      days: [stockoutWithoutSale(historyStartDate)],
      coverage: [0, 6, 1],
      units: null,
      dates: [],
    },
    {
      label: 'observed zero alongside a stockout ask',
      days: [stockoutWithoutSale('2026-01-02'), observed(historyStartDate, 0)],
      coverage: [1, 5, 1],
      units: 0,
      dates: [historyStartDate],
    },
    {
      label: 'upward rounding at the safe limit',
      days: [
        observed('2026-01-03', 0),
        observed(historyStartDate, max - 1),
        observed('2026-01-02', 1),
      ],
      coverage: [3, 4, 0],
      units: 3_002_399_751_580_331,
      dates: [historyStartDate, '2026-01-02', '2026-01-03'],
    },
  ])('forecasts $label without mutating evidence', ({ days, coverage, units, dates }) => {
    const input = freezeTree(
      forecastInput({ days, closures: undefined, seasonalCalendar: undefined })
    );
    const before = structuredClone(input);
    const result = forecastDemandEvidence(input);
    expect(result.coverage).toStrictEqual({
      observedDays: coverage[0],
      unknownDays: coverage[1],
      censoredDays: coverage[2],
      closedDays: 0,
      excludedFutureOrUnavailableRows: 0,
    });
    expect(result.days).toStrictEqual([
      {
        date: originDate,
        units,
        method: units === null ? 'UNAVAILABLE' : 'RECENT_MEAN',
        evidenceDates: dates,
      },
    ]);
    expect(input).toStrictEqual(before);
  });

  it.each([
    {
      label: 'duplicate stockout ask evidence for one day',
      days: [stockoutWithoutSale(historyStartDate), stockoutWithoutSale(historyStartDate)],
      error: 'Duplicate demand date',
    },
    {
      label: 'negative observed quantity',
      days: [observed(historyStartDate, -1)],
      error: 'Demand units and totals must be non-negative safe integers',
    },
  ])('rejects $label', ({ days, error }) => {
    expect(() => forecastDemandEvidence(freezeTree(forecastInput({ days })))).toThrow(error);
  });

  it.each([
    ['2026-01-07T23:59:59.999Z', true],
    ['2026-01-07T19:00:00-05:00', true],
    ['2026-01-08T00:00:00.001Z', false],
  ])('uses history and closure known at %s only if known by UTC midnight', (knownAt, included) => {
    const input = freezeTree(
      forecastInput({
        horizonDays: 2,
        days: [
          observed('2026-01-07', 9, knownAt),
          { date: '2026-01-06', knownAt, state: 'UNKNOWN', units: undefined },
        ],
        closures: [{ date: originDate, knownAt }],
        seasonalCalendar: { windows: [], config: undefined },
      })
    );
    const before = structuredClone(input);
    const result = forecastDemandEvidence(input);
    expect(result.timeBasis).toBe('UTC_DAY_START');
    expect(result.period).toStrictEqual({ startDate: originDate, endDateExclusive: '2026-01-10' });
    expect(result.days).toStrictEqual([
      {
        date: originDate,
        units: included ? 0 : null,
        method: included ? 'KNOWN_CLOSED' : 'UNAVAILABLE',
        evidenceDates: [],
      },
      {
        date: '2026-01-09',
        units: included ? 9 : null,
        method: included ? 'RECENT_MEAN' : 'UNAVAILABLE',
        evidenceDates: included ? ['2026-01-07'] : [],
      },
    ]);
    expect(input).toStrictEqual(before);
  });
});

describe('backtestDemandEvidence', () => {
  const unscored = { sampleCount: 0, maeUnits: null, biasUnits: null, wapePercent: null };

  it.each([
    {
      label: 'no evidence',
      days: [],
      actual: null,
      mean: null,
      seasonal: null,
      scored: false,
      recentMetrics: unscored,
      seasonalMetrics: unscored,
    },
    {
      label: 'a held-out stockout ask with no sale',
      days: [stockoutWithoutSale(originDate), observed(historyStartDate, 4)],
      actual: null,
      mean: 4,
      seasonal: 4,
      scored: false,
      recentMetrics: unscored,
      seasonalMetrics: unscored,
    },
    {
      label: 'zero actual known exactly at the snapshot cutoff',
      days: [
        observed(originDate, 0, '2026-01-10T00:00:00Z'),
        observed('2026-01-07', 4, midnight),
        observed(historyStartDate, 0),
      ],
      actual: 0,
      mean: 2,
      seasonal: 0,
      scored: true,
      recentMetrics: { sampleCount: 1, maeUnits: 2, biasUnits: 2, wapePercent: null },
      seasonalMetrics: { sampleCount: 1, maeUnits: 0, biasUnits: 0, wapePercent: null },
    },
    {
      label: 'positive actual with opposite signed errors',
      days: [
        observed(originDate, 4),
        observed('2026-01-07', 12, midnight),
        observed(historyStartDate, 0),
      ],
      actual: 4,
      mean: 6,
      seasonal: 0,
      scored: true,
      recentMetrics: { sampleCount: 1, maeUnits: 2, biasUnits: 2, wapePercent: 50 },
      seasonalMetrics: { sampleCount: 1, maeUnits: 4, biasUnits: -4, wapePercent: 100 },
    },
    {
      label: 'actual first known one millisecond after the snapshot cutoff',
      days: [observed(originDate, 3, '2026-01-10T00:00:00.001Z'), observed(historyStartDate, 4)],
      actual: null,
      mean: 4,
      seasonal: 4,
      scored: false,
      recentMetrics: unscored,
      seasonalMetrics: unscored,
    },
  ])(
    'reports $label without mutating evidence',
    ({ days, actual, mean, seasonal, scored, recentMetrics, seasonalMetrics }) => {
      const input = freezeTree(backtestInput({ days }));
      const before = structuredClone(input);
      const result = backtestDemandEvidence(input);
      expect(result.folds).toStrictEqual([
        {
          originDate,
          days: [
            {
              date: originDate,
              actualUnits: actual,
              recentMeanUnits: mean,
              seasonalNaiveUnits: seasonal,
              scored,
            },
          ],
        },
      ]);
      expect(result.excludedPairs).toBe(scored ? 0 : 1);
      expect(result.metrics).toStrictEqual({
        RECENT_MEAN: recentMetrics,
        WEEKLY_SEASONAL_NAIVE: seasonalMetrics,
      });
      expect(input).toStrictEqual(before);
    }
  );

  it.each([
    { label: 'empty origins', origins: [], error: 'Backtest requires 1..100 origins' },
    {
      label: 'duplicate origins',
      origins: [originDate, originDate],
      error: 'Backtest origins must increase',
    },
    {
      label: 'descending origins',
      origins: ['2026-01-09', originDate],
      error: 'Backtest origins must increase',
    },
  ])('rejects $label instead of reordering them', ({ origins, error }) => {
    expect(() => backtestDemandEvidence(freezeTree(backtestInput({ origins })))).toThrow(error);
  });
});
