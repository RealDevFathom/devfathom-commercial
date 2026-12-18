import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { demandAggregate } from '@/lib/pharmacy/sales';
import { ObservedDemand } from './observed-demand';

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
