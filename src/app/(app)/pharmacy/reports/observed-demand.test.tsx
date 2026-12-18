import { fireEvent, render, screen, within } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { demandAggregate } from '@/lib/pharmacy/sales';
import { BusinessChart } from '@/components/dashboard/business-chart';
import { DemandReasons } from './demand-reasons';
import { ObservedDemand } from './observed-demand';

vi.mock('./demand-reasons', { spy: true });
vi.mock('@/components/dashboard/business-chart', { spy: true });

const report: Awaited<ReturnType<typeof demandAggregate>> = {
  label: 'Estimate',
  method: 'Explicit POS-10 events grouped by requested item and cause',
  window: { from: new Date('2026-09-01Z'), to: new Date('2026-09-02Z') },
  exclusions: ['searches without an explicit event', 'abandoned carts'],
  confidence: 'observed-events-only',
  rows: [
    {
      requestedMedicineId: 'item-a',
      medicineName: 'Synthetic medicine A',
      requestedText: 'never render free text',
      reason: 'STOCKOUT',
      _count: { _all: 2 },
      _sum: { quantity: 3, estimatedValueMinor: 500, estimatedMarginMinor: 50 },
    },
    {
      requestedMedicineId: null,
      medicineName: null,
      requestedText: 'never render free text',
      reason: 'PRICE_REJECTED',
      _count: { _all: 1 },
      _sum: { quantity: 1, estimatedValueMinor: null, estimatedMarginMinor: null },
    },
  ],
};

describe('observed demand evidence', () => {
  it('distinguishes observations, units, null estimates and exclusions', () => {
    const html = renderToStaticMarkup(
      <ObservedDemand timeZone="UTC" report={report} failed={false} selected financial />
    );
    for (const value of [
      'Requests recorded',
      'Times out of stock',
      'Synthetic medicine A',
      'Unidentified item',
      '3 requested units',
      '5.00 (currency unknown)',
      'estimated value unavailable',
      'not unique customers',
      'abandoned carts',
      'coverage is unknown',
      'not added across items',
    ]) {
      expect(html).toContain(value);
    }
    expect(html).not.toContain('never render free text');
  });
  it('explains how older automatic records affect demand and purchasing advice', () => {
    const html = renderToStaticMarkup(
      <ObservedDemand timeZone="UTC" report={report} failed={false} selected financial={false} />
    );
    expect(html).not.toContain('Explicit recorded requests');
    expect(html).not.toContain('all requests staff recorded');
    expect(html).toContain('Older searches with no match may have been recorded automatically');
    expect(html).toContain('can make demand look higher');
    expect(html).toContain(
      'Purchasing advice skips records marked as automatic searches with an unknown outcome'
    );
    expect(html).toContain(
      'up to 10 groups with the most records by item and reason, including unidentified items'
    );
    expect(html).toContain('Totals count records across all groups');
  });
  it('counts the omitted stockout in both totals while showing only ten groups', () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, index) => ({
        ...report.rows[1],
        requestedMedicineId: `item-${index}`,
        medicineName: `Medicine ${index}`,
        _count: { _all: 2 },
      })),
      { ...report.rows[0], medicineName: 'Omitted medicine', _count: { _all: 1 } },
    ];
    const panel = document.createElement('div');
    panel.innerHTML = renderToStaticMarkup(
      <ObservedDemand
        timeZone="UTC"
        report={{ ...report, rows }}
        failed={false}
        selected
        financial
      />
    );
    const stats = panel.querySelectorAll('[data-slot="stat"]');
    expect(stats[0].textContent).toBe('Requests recorded21');
    expect(stats[1].textContent).toBe('Times out of stock1');
    expect(panel.querySelectorAll('li')).toHaveLength(10);
    expect(panel.textContent).not.toContain('Omitted medicine');
    expect(panel.textContent).not.toContain('never render free text');
  });
  it('withholds financial estimates without financial permission', () => {
    const html = renderToStaticMarkup(
      <ObservedDemand timeZone="UTC" report={report} failed={false} selected financial={false} />
    );
    expect(html).not.toContain('5.00');
    expect(html).not.toContain('estimated value');
  });
  it('does not turn missing reads into zero observations', () => {
    const html = renderToStaticMarkup(
      <ObservedDemand timeZone="UTC" report={null} failed selected financial />
    );
    expect(html).toContain('role="alert"');
    expect(html).not.toContain('Requests recorded');
  });
  it('names the workspace dates the demand window covers, not the UTC dates', () => {
    const karachi = {
      ...report,
      // 9–15 November on the Karachi clock: 19:00 UTC on the 8th to 19:00 UTC on the 15th.
      window: {
        from: new Date('2026-11-08T19:00:00.000Z'),
        to: new Date('2026-11-15T19:00:00.000Z'),
      },
    };
    const html = renderToStaticMarkup(
      <ObservedDemand report={karachi} failed={false} selected financial timeZone="Asia/Karachi" />
    );
    expect(html).toContain('event dates 2026-11-09 to 2026-11-15 in PKT');
    expect(html).not.toContain('UTC event dates');
  });
});

describe('requests by reason', () => {
  const name = 'Requests by reason';

  it('ranks counts from all groups, including a reason outside the ten displayed items', () => {
    const demand: typeof report = {
      ...report,
      window: {
        from: new Date('2026-11-08T19:00:00Z'),
        to: new Date('2026-11-15T19:00:00Z'),
      },
      rows: [
        ...Array.from({ length: 9 }, (_, i) => ({
          ...report.rows[1],
          requestedMedicineId: `item-${i}`,
          medicineName: `Medicine ${i}`,
          _count: { _all: 3 },
        })),
        { ...report.rows[1], reason: 'SERVICE_FAILURE' },
        { ...report.rows[0], _count: { _all: 1 } },
      ],
    };
    const { container } = render(
      <ObservedDemand report={demand} failed={false} selected financial timeZone="Asia/Karachi" />
    );
    expect(screen.getAllByRole('listitem')).toHaveLength(10);
    expect(screen.queryByText(/Synthetic medicine A/)).not.toBeInTheDocument();
    expect(screen.getByText(/one order or refill can add several service records/)).toBeVisible();
    const stats = container.querySelectorAll('[data-slot="stat"]');
    expect(stats[0]).toHaveTextContent('Requests recorded29');
    expect(stats[1]).toHaveTextContent('Times out of stock1');

    // Only the period and bounded aggregates may cross the client boundary, even with financial access.
    expect(vi.mocked(DemandReasons).mock.lastCall?.[0]).toStrictEqual({
      period: '2026-11-09 to 2026-11-15 in PKT',
      reasons: [
        { reason: 'PRICE_REJECTED', count: 27, groups: 9 },
        { reason: 'STOCKOUT', count: 1, groups: 1 },
        { reason: 'SERVICE_FAILURE', count: 1, groups: 1 },
      ],
    });
    expect(vi.mocked(BusinessChart).mock.lastCall?.[0].unitScale).toBe(1);
    const figure = within(screen.getByRole('figure', { name }));
    fireEvent.click(figure.getByText('Chart values and details'));
    const table = within(figure.getByRole('table', { name }));
    expect(table.getAllByRole('button').map((button) => button.textContent)).toEqual([
      'Price',
      'Out of stock',
      'Service record',
    ]);
    expect(table.getAllByRole('cell').map((cell) => cell.textContent)).toEqual([
      '27 requests',
      '1 request',
      '1 request',
    ]);
    expect(screen.getByRole('status')).toHaveTextContent('27 of 29 requests (93.1%)');
    expect(screen.getByRole('status')).toHaveTextContent('9 groups');

    const stock = table.getByRole('button', { name: 'Out of stock' });
    expect(stock.tabIndex).toBe(0);
    stock.focus();
    expect(stock).toHaveFocus();
    fireEvent.click(stock);
    const detail = screen.getByRole('status');
    expect(detail).toHaveTextContent('Out of stock');
    expect(detail).toHaveTextContent('1 of 29 requests (3.4%)');
    expect(detail).toHaveTextContent('1 group');
    expect(detail).toHaveTextContent('2026-11-09 to 2026-11-15 in PKT');

    fireEvent.click(table.getByRole('button', { name: 'Service record' }));
    expect(screen.getByRole('status')).toHaveTextContent('order and refill reservations');
    expect(screen.getByRole('status')).toHaveTextContent('do not always mean a request failed');
  });

  it('updates the selected count and falls back to a current reason when it disappears', () => {
    const panel = (rows: typeof report.rows) => (
      <ObservedDemand
        report={{ ...report, rows }}
        failed={false}
        selected
        financial={false}
        timeZone="UTC"
      />
    );
    const { rerender } = render(panel(report.rows));
    const figure = within(screen.getByRole('figure', { name }));
    fireEvent.click(figure.getByText('Chart values and details'));
    fireEvent.click(figure.getByRole('button', { name: 'Price' }));
    expect(screen.getByRole('status')).toHaveTextContent('1 of 3 requests (33.3%)');

    rerender(
      panel([
        { ...report.rows[0], _count: { _all: 1997 } },
        { ...report.rows[1], _count: { _all: 3 } },
      ])
    );
    expect(screen.getByRole('status')).toHaveTextContent('Price');
    // 3/2000 is exactly 0.15%, halfway between two displayed values.
    expect(screen.getByRole('status')).toHaveTextContent('3 of 2000 requests (0.2%)');

    rerender(panel([report.rows[0]]));
    expect(screen.getByRole('status')).toHaveTextContent('Out of stock');
    expect(screen.getByRole('status')).toHaveTextContent('2 of 2 requests');
    expect(screen.getByRole('status')).not.toHaveTextContent('Price');
  });

  it('starts a new period on the leading reason and identifies ties', () => {
    const panel = (window: typeof report.window) => (
      <ObservedDemand
        report={{
          ...report,
          window,
          rows: [report.rows[1], { ...report.rows[0], _count: { _all: 1 } }],
        }}
        failed={false}
        selected
        financial={false}
        timeZone="UTC"
      />
    );
    const { rerender } = render(panel(report.window));
    expect(screen.getByRole('status')).toHaveTextContent('Tied for most requests');
    fireEvent.click(screen.getByText('Chart values and details'));
    fireEvent.click(screen.getByRole('button', { name: 'Price' }));
    expect(screen.getByRole('status')).toHaveTextContent('Price');

    rerender(panel({ from: new Date('2026-10-01Z'), to: new Date('2026-10-08Z') }));
    expect(screen.getByRole('status')).toHaveTextContent('Out of stock');
    expect(screen.getByRole('status')).toHaveTextContent('2026-10-01 to 2026-10-07 in UTC');
  });

  it.each([
    { report: { ...report, rows: [] }, failed: false, selected: true },
    { report: null, failed: true, selected: true },
    { report: null, failed: false, selected: true },
    { report: null, failed: false, selected: false },
  ])('omits the chart for empty or unavailable demand ($#)', (props) => {
    render(<ObservedDemand {...props} financial timeZone="UTC" />);
    expect(screen.queryByRole('figure', { name })).not.toBeInTheDocument();
    expect(screen.queryByRole('heading', { name })).not.toBeInTheDocument();
  });
});
