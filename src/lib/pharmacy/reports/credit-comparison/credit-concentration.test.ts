// @vitest-environment node
import { describe, expect, it } from 'vitest';
import { RANKED_FIGURE_LIMIT } from '../../visual-chart';
import { compareCreditConcentration, type CreditRanking } from './credit-concentration';

const current = { from: '2024-03-01', to: '2024-03-02' };
const previous = { from: '2024-02-28', to: '2024-02-29' };
const ten = (amount: number) => Array<number>(10).fill(amount);

function ranking(amounts: number[], period = current): CreditRanking {
  return {
    organizationId: 'org',
    branchId: 'branch',
    currency: 'PKR',
    timeZone: 'Asia/Karachi',
    dayEnd: [{ from: '2024-03-03', hour: 5 }],
    chart: 'creditCustomer',
    allRankedFigures: true,
    period,
    periodAnchor: '2024-03-03T00:00:00.000Z',
    coverage: null,
    comparisonDates: undefined,
    excludedLines: 0,
    more: false,
    rankingTruncated: false,
    postedCurrencies: [],
    rows: amounts.map((amount) => ({ amount, value: amount, base: 0, excluded: 0 })),
  };
}

describe('new credit concentration in the authorized account ranking', () => {
  const now = ranking([...ten(90), 50, 50]);
  const prior = ranking([...ten(50), ...ten(50)], previous);

  it('compares the top ten against every charged account in each period, including leap day', () => {
    expect(compareCreditConcentration(now, prior)).toStrictEqual({
      current: { period: current, accountCount: 12, topAccountCount: 10, topTenShareBps: 9000 },
      previous: { period: previous, accountCount: 20, topAccountCount: 10, topTenShareBps: 5000 },
      changeBps: 4000,
    });
  });

  it('does not inspect account identifiers or labels or forward report metadata', () => {
    const rows = now.rows.map((row) => ({
      ...row,
      get key(): string {
        throw new Error('identity read');
      },
      get label(): string {
        throw new Error('label read');
      },
    }));
    const period = { ...current, extra: 'private' };
    expect(compareCreditConcentration({ ...now, period, rows }, null)).toStrictEqual({
      current: { period: current, accountCount: 12, topAccountCount: 10, topTenShareBps: 9000 },
      previous: null,
      changeBps: null,
    });
  });

  it.each([0, 1, 10])(
    'shows the actual cohort of %i without a misleading top-ten share',
    (count) => {
      const emptyOrSmall = ranking(ten(10).slice(0, count));
      expect(compareCreditConcentration(emptyOrSmall, prior)).toMatchObject({
        current: { accountCount: count, topAccountCount: count, topTenShareBps: null },
        previous: { topTenShareBps: 5000 },
        changeBps: null,
      });
    }
  );

  it('distinguishes an empty previous period, an unavailable current read and no change', () => {
    expect(compareCreditConcentration(now, ranking([], previous))).toMatchObject({
      previous: { period: previous, accountCount: 0, topTenShareBps: null },
      changeBps: null,
    });
    expect(compareCreditConcentration(null, prior)).toBeNull();
    expect(compareCreditConcentration(now, { ...now, period: previous })?.changeBps).toBe(0);
  });

  it('counts ten even at a tie and keeps the sign of the change', () => {
    expect(
      compareCreditConcentration(ranking([...ten(1), 1]), { ...now, period: previous })
    ).toMatchObject({ current: { accountCount: 11, topTenShareBps: 9091 }, changeBps: 91 });
    expect(
      compareCreditConcentration({ ...prior, period: current }, { ...now, period: previous })
        ?.changeBps
    ).toBe(-4000);
  });

  it('rounds half up without losing a basis point to floating-point scaling', () => {
    // The first ratio is just below 90.005%. Scaling with Number rounds it up.
    const below = [
      ...Array<number>(9).fill(1_350_075_000_001),
      1_350_075_000_000,
      749_625_000_001,
      749_625_000_000,
    ];
    const half = [1801, ...Array<number>(9).fill(1800), 1000, 999];
    expect(compareCreditConcentration(ranking(below), ranking(half, previous))).toMatchObject({
      current: { topTenShareBps: 9000 },
      previous: { topTenShareBps: 9001 },
      changeBps: -1,
    });
  });

  it.each([
    { from: '2024-02-30', to: '2024-03-01' },
    { from: '2024-03-02', to: '2024-03-01' },
    { from: '2023-01-01', to: '2024-03-02' },
  ])('keeps the report date validation for %o', (period) => {
    expect(() => compareCreditConcentration({ ...now, period }, prior)).toThrow(RangeError);
  });

  it('uses the complete cohort at the figure limit and refuses incomplete rankings', () => {
    const rows = Array<number>(RANKED_FIGURE_LIMIT).fill(1);
    expect(compareCreditConcentration(ranking(rows), null)?.current).toMatchObject({
      accountCount: RANKED_FIGURE_LIMIT,
      topTenShareBps: 20,
    });
    expect(compareCreditConcentration(ranking([...rows, 1]), null)).toBeNull();
  });

  it.each([
    { organizationId: 'other' },
    { branchId: 'other' },
    { currency: 'USD' },
    { timeZone: 'UTC' },
    { dayEnd: 4 },
    { period: current },
    { period: { ...previous, from: '2024-02-27' } },
    { period: { from: '2024-02-26', to: '2024-02-27' } },
    { periodAnchor: '2024-02-28T12:00:00.000Z' },
    { rankingTruncated: true },
  ] satisfies Partial<CreditRanking>[])(
    'keeps current figures when the prior report is incompatible %o',
    (patch) => {
      expect(compareCreditConcentration(now, { ...prior, ...patch })).toMatchObject({
        current: { accountCount: 12 },
        previous: null,
        changeBps: null,
      });
    }
  );

  it.each([
    { chart: 'creditAge' },
    { chart: 'creditDay' },
    { chart: 'importedDay' },
    { coverage: current },
    { allRankedFigures: undefined },
    { bucket: 'detail' },
    { more: true },
    { rankingTruncated: true },
    { excludedLines: 1 },
    { comparisonDates: ['2024-03-01'] },
    { postedCurrencies: ['USD'] },
    { organizationId: '' },
    { branchId: '' },
    { currency: '' },
    { timeZone: 'invalid' },
    { periodAnchor: 'invalid' },
    // Midnight in Karachi has passed but the branch's new 05:00 cutoff has not.
    { periodAnchor: '2024-03-02T23:59:59.999Z' },
    { rows: [{ ...now.rows[0]!, value: null }] },
    { rows: [{ ...now.rows[0]!, base: 5 }] },
    { rows: [{ ...now.rows[0]!, excluded: 1 }] },
  ] satisfies Partial<CreditRanking>[])('declines incomplete or unrelated evidence %o', (patch) => {
    expect(compareCreditConcentration({ ...now, ...patch }, prior)).toBeNull();
  });

  it.each(
    [
      [0],
      [-1],
      [1.5],
      [NaN],
      [Number.MAX_SAFE_INTEGER + 1],
      [Number.MAX_SAFE_INTEGER, 1],
      [2, 3],
    ].map((amounts) => ({ amounts }))
  )('refuses invalid amounts or ordering $amounts', ({ amounts }) => {
    expect(compareCreditConcentration(ranking(amounts), prior)).toBeNull();
  });
});
