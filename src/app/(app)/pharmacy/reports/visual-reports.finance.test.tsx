import { render, screen } from '@testing-library/react';
import { it, vi, expect } from 'vitest';
const read = vi.hoisted(() => vi.fn());
vi.mock('@/lib/trpc', () => ({ trpc: { pharmacyReports: { visualChart: { useQuery: read } } } }));
import { VisualReports } from './visual-reports';

const period = { from: '2026-12-03', to: '2026-12-03' };
function panel(initialReport: 'Returns' | 'Cash and shifts' | 'Imported history') {
  return (
    <VisualReports
      initialReport={initialReport}
      branches={[{ id: 'north', name: 'North' }]}
      initialBranch="north"
      currency="PKR"
      initialPeriod={period}
      today={period.to}
      access={{ 'Cash and shifts': true, 'Imported history': true }}
    />
  );
}

it.each(['Returns', 'Cash and shifts'] as const)(
  'renders %s totals without requesting details or offering a workbook',
  (report) => {
    read.mockClear().mockImplementation(({ previous }) => ({
      data: { period, financeScope: 'scope-a', financeTotalMinor: previous ? 0 : 3456, rows: [] },
    }));
    render(panel(report));
    expect(screen.getByText('PKR 34.56')).toBeVisible();
    expect(screen.getByText('Up PKR 34.56')).toBeVisible();
    expect(
      screen.queryByText(/export to excel|print \/ save|figures to show|chart values and details/i)
    ).toBeNull();
    for (const [input] of read.mock.calls) {
      expect(input.chart).toBe(report === 'Returns' ? 'returnsDay' : 'cashDay');
      expect(input.bucket).toBeUndefined();
    }
  }
);

it('loads relative Finance comparisons without sending a restricted period anchor', () => {
  read.mockClear().mockImplementation(({ previous }) => ({
    data: {
      period,
      periodAnchor: '2026-12-03T10:00:00.000Z',
      financeScope: 'scope-a',
      financeTotalMinor: previous ? 200 : 300,
      rows: [],
    },
  }));
  render(
    <VisualReports
      initialReport="Returns"
      branches={[{ id: 'north', name: 'North' }]}
      initialBranch="north"
      currency="PKR"
      today={period.to}
    />
  );
  expect(read).toHaveBeenCalledWith(
    { chart: 'returnsDay', preset: 'month', branchId: 'north', previous: true },
    expect.objectContaining({ enabled: true })
  );
  expect(screen.getByText('Up PKR 1.00')).toBeVisible();
  expect(screen.queryByRole('button', { name: 'Export to Excel' })).toBeNull();
});

it.each(['Returns', 'Cash and shifts'] as const)(
  'compares monthly %s without an anchor',
  (report) => {
    const cash = report === 'Cash and shifts';
    const chart = cash ? 'cashDay' : 'returnsDay';
    const total = cash ? null : 3456;
    read.mockClear().mockImplementation(({ previous }) => ({
      data: {
        period: previous
          ? { from: '2026-11-28', to: '2026-11-30' }
          : { from: '2026-12-01', to: period.to },
        periodAnchor: '2026-12-03T12:00:00.000Z',
        financeScope: 'scope-a',
        financeTotalMinor: previous ? 0 : total,
        rows: [],
      },
    }));
    render(
      <VisualReports
        initialReport={report}
        branches={[{ id: 'north', name: 'North' }]}
        initialBranch="north"
        currency="PKR"
        today={period.to}
        access={{ 'Cash and shifts': true }}
      />
    );
    const requests = read.mock.calls.filter(([q, opts]) => q.previous && opts.enabled);
    expect(requests.length).toBeGreaterThan(0);
    for (const [input] of requests) {
      expect(input).toStrictEqual({ chart, preset: 'month', previous: true, branchId: 'north' });
    }
    expect(screen.getByText(cash ? 'Comparison unavailable' : 'Up PKR 34.56')).toBeVisible();
    if (cash) expect(screen.getByText(/No final close/i)).toBeVisible();
  }
);

it.each(['scope-b', undefined])(
  'withholds a comparison with a different or unknown assignment (%s)',
  (scope) => {
    read.mockImplementation(({ previous }) => ({
      data: {
        period,
        financeScope: previous ? scope : 'scope-a',
        financeTotalMinor: previous ? 0 : 3456,
        rows: [],
      },
    }));
    render(panel('Returns'));
    expect(screen.getByText('PKR 34.56')).toBeVisible();
    expect(screen.getByText(/Assigned branches only/)).toBeVisible();
    expect(screen.getByText('Comparison unavailable')).toBeVisible();
    expect(screen.queryByText('Up PKR 34.56')).toBeNull();
  }
);

it('distinguishes missing final closes from a balanced close', () => {
  read.mockReturnValue({ data: { period, financeTotalMinor: null, rows: [] } });
  const page = render(panel('Cash and shifts'));
  expect(screen.getByText(/No final close/i)).toBeVisible();
  read.mockReturnValue({ data: { period, financeTotalMinor: 0, rows: [] } });
  page.rerender(panel('Cash and shifts'));
  expect(screen.getByText('PKR 0.00')).toBeVisible();
});

it.each(['isError', 'isFetching', 'isPlaceholderData', 'isPaused'] as const)(
  'withholds cached figures and export on %s',
  (state) => {
    read.mockReturnValue({
      [state]: true,
      data: {
        period,
        rows: [
          {
            key: period.to,
            label: 'Cached detail',
            amount: 99900,
            value: 99900,
            base: 0,
            excluded: 0,
          },
        ],
      },
    });
    render(panel('Returns'));
    expect(
      screen.queryAllByText(/cached detail|999\.00|export to excel|print \/ save/i)
    ).toHaveLength(0);
  }
);

it('rechecks the imported daily summaries before allowing cached refunds to be exported', () => {
  read.mockReturnValue({
    isFetching: true,
    data: {
      period,
      rows: [{ key: period.to, label: 'Cached history', amount: 22400, base: 99900, excluded: 0 }],
    },
  });
  render(panel('Imported history'));
  expect(
    screen.queryAllByText(/cached history|999\.00|export to excel|print \/ save|figures to show/i)
  ).toHaveLength(0);
});

it('presents imported Finance refunds as a currency total and preserves the sales figures', () => {
  read.mockImplementation(({ chart }) => ({
    data:
      chart === 'importedRate'
        ? { period, rows: [], financeTotalMinor: 12345 }
        : {
            period,
            financeSalesOnly: true,
            rows: [
              {
                key: period.from,
                label: period.from,
                amount: 45100,
                value: 45100,
                base: 0,
                excluded: 0,
              },
            ],
          },
  }));
  render(panel('Imported history'));
  expect(screen.getByText('PKR 123.45')).toBeVisible();
  expect(screen.getAllByText('PKR 451.00').length).toBeGreaterThan(0);
  expect(screen.queryByText(/imported refund rate|123\.45%|sales and refunds/i)).toBeNull();
  expect(screen.getByRole('heading', { name: 'Imported sales by weekday' })).toBeInTheDocument();
});
