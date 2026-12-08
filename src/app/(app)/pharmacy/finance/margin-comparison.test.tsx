import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { explainGrossMargin, marginComparisonPeriods } from '@/lib/pharmacy/finance-reports';
import { MarginComparisonLedger, MarginComparisonSection } from './margin-comparison';

const reportFor = (side?: object) => ({
  branchId: 'branch_1',
  timezone: 'UTC' as const,
  periods: marginComparisonPeriods(new Date('2026-09-01Z'), new Date('2026-09-03Z')),
  ...explainGrossMargin(side as never, side as never),
});

describe('gross-margin comparison UI', () => {
  it('writes money with commas, two decimals and PKR, and never "currency not confirmed" in brackets', () => {
    const side = {
      key: 'branch_1',
      revenueMinor: 123456750,
      discountMinor: 0,
      cogsMinor: 100000000,
      grossMarginMinor: 23456750,
    };
    const html = renderToStaticMarkup(<MarginComparisonLedger report={reportFor(side)} />);
    expect(html).toContain('PKR 1,234,567.50');
    expect(html).not.toContain('(currency not confirmed)');
  });
  it('never writes a negative zero', () => {
    const side = {
      key: 'branch_1',
      revenueMinor: 100,
      discountMinor: 0,
      cogsMinor: 0,
      grossMarginMinor: 100,
    };
    const html = renderToStaticMarkup(<MarginComparisonLedger report={reportFor(side)} />);
    expect(html).not.toContain('-0.00');
    expect(html).toContain('PKR 0.00');
  });
  it('says "No sales in either period" once, instead of a table of zeros', () => {
    const html = renderToStaticMarkup(<MarginComparisonLedger report={reportFor(undefined)} />);
    expect(html).toContain('No sales in either period');
    expect(html).not.toContain('<table');
    expect(html).not.toContain('PKR 0.00');
  });
  it('shows phone cards below sm and the table from sm up', () => {
    const side = {
      key: 'branch_1',
      revenueMinor: 12000,
      discountMinor: 1500,
      cogsMinor: 8000,
      grossMarginMinor: 2500,
    };
    const html = renderToStaticMarkup(<MarginComparisonLedger report={reportFor(side)} />);
    expect(html).toContain('divide-y divide-border-subtle sm:hidden');
    expect(html).toContain('hidden sm:block');
  });
  it('renders reconciled money, UTC boundaries and evidence limits', () => {
    const report = {
      branchId: 'branch_1',
      timezone: 'UTC' as const,
      periods: marginComparisonPeriods(new Date('2026-09-01Z'), new Date('2026-09-03Z')),
      ...explainGrossMargin(undefined, {
        key: 'branch_1',
        revenueMinor: 12000,
        discountMinor: 1500,
        cogsMinor: 8000,
        grossMarginMinor: 2500,
      }),
    };
    const html = renderToStaticMarkup(<MarginComparisonLedger report={report} />);
    for (const text of [
      'PKR 25.00',
      '30 Aug 2026, 12:00 AM UTC',
      'start inclusive, end exclusive',
      'the previous period',
      'not a causal price/volume/mix',
      'missing evidence is not zero',
      'not net profit or contribution',
      'Percentage change is omitted',
      'overflow-x-auto',
    ])
      expect(html).toContain(text);
    expect(html).not.toMatch(/NaN|Infinity/);
  });
  it.each(['FORBIDDEN', 'INTERNAL_SERVER_ERROR'])(
    'shows %s without fabricated totals and preserves filters',
    async (code) => {
      const marginComparison = vi.fn().mockRejectedValue({ code });
      const element = await MarginComparisonSection({
        caller: { marginComparison } as unknown as Parameters<
          typeof MarginComparisonSection
        >[0]['caller'],
        branch: { id: 'branch_1', name: 'Main' },
        from: '2026-09-01',
        to: '2026-09-03',
      });
      const html = renderToStaticMarkup(element);
      expect(html).toContain('role="alert"');
      expect(html).toContain(
        code === 'FORBIDDEN' ? 'Permission required' : 'Comparison unavailable'
      );
      expect(html).not.toContain('0.00 (currency not confirmed)');
      expect(html).toContain('name="marginFrom"');
      expect(html).toContain('value="2026-09-01"');
      expect(html).toContain('value="branch_1"');
      expect(marginComparison).toHaveBeenCalledWith({
        branchId: 'branch_1',
        from: '2026-09-01T00:00:00Z',
        to: '2026-09-03T00:00:00Z',
      });
    }
  );

  describe('on the workspace clock (DEV-902)', () => {
    afterEach(() => vi.useRealTimers());
    const section = (marginComparison: ReturnType<typeof vi.fn>, dates: object = {}) =>
      MarginComparisonSection({
        caller: { marginComparison } as unknown as Parameters<
          typeof MarginComparisonSection
        >[0]['caller'],
        branch: { id: 'branch_1', name: 'Main' },
        timeZone: 'Asia/Karachi',
        ...dates,
      });

    it('splits picked days at the workspace midnight, not UTC midnight', async () => {
      const marginComparison = vi.fn().mockRejectedValue({ code: 'FORBIDDEN' });
      const html = renderToStaticMarkup(
        await section(marginComparison, { from: '2026-09-01', to: '2026-09-03' })
      );
      expect(marginComparison).toHaveBeenCalledWith({
        branchId: 'branch_1',
        from: '2026-08-31T19:00:00Z',
        to: '2026-09-02T19:00:00Z',
      });
      expect(html).toContain('From (midnight, PKT)');
      expect(html).toContain('Until (midnight, PKT, not included)');
      expect(html).not.toContain('5:00 AM PKT');
      expect(html).not.toContain('UTC');
    });

    it('ends the default period on the workspace today, so a 00:30 local sale is current', async () => {
      vi.useFakeTimers();
      // 00:30 on 18 Nov in Karachi; UTC is still on 17 Nov.
      vi.setSystemTime(new Date('2026-11-17T19:30:00Z'));
      const marginComparison = vi.fn().mockRejectedValue({ code: 'FORBIDDEN' });
      const html = renderToStaticMarkup(await section(marginComparison));
      // The period ends at the end of today, so today's sales are in it.
      expect(html).toContain('value="2026-11-19"');
      expect(html).toContain('value="2026-10-19"');
      expect(marginComparison).toHaveBeenCalledWith({
        branchId: 'branch_1',
        from: '2026-10-18T19:00:00Z',
        to: '2026-11-18T19:00:00Z',
      });
    });

    it('shows period boundaries in the workspace zone', () => {
      const report = {
        branchId: 'branch_1',
        timezone: 'UTC' as const,
        periods: marginComparisonPeriods(
          new Date('2026-08-31T19:00:00Z'),
          new Date('2026-09-02T19:00:00Z')
        ),
        ...explainGrossMargin(undefined, undefined),
      };
      const html = renderToStaticMarkup(
        <MarginComparisonLedger report={report} timeZone="Asia/Karachi" />
      );
      expect(html).toContain('Previous: 30 Aug 2026, 12:00 AM PKT to 1 Sep 2026, 12:00 AM PKT');
      expect(html).toContain('Current: 1 Sep 2026, 12:00 AM PKT to 3 Sep 2026, 12:00 AM PKT');
    });
  });
});
