// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { dashboardPeriods, readTradeWindows } from './owner-trading';
import { readImportedTrade } from './imported-trade';
import { devFathomSalesStartDay, readDashboardTrade } from './dashboard-trade';

vi.mock('./imported-trade', () => ({ readImportedTrade: vi.fn() }));
vi.mock('./owner-trading', async (load) => ({
  ...(await load<typeof import('./owner-trading')>()),
  readTradeWindows: vi.fn(),
}));
const point = {
  date: '2026-12-01',
  salesMinor: 1000,
  refundsMinor: 50,
  marginMinor: 250,
  cashVarianceMinor: 0,
  closedBranches: 1,
  shortBranches: [],
  overBranches: [],
};
const branches = dashboardPeriods(
  [
    { id: 'synthetic-main', name: 'Main', businessDayEndsAtHistory: 5 },
    { id: 'synthetic-east', name: 'East' },
  ],
  'Asia/Karachi',
  new Date('2026-12-01T10:00:00Z')
);
const db = {
  $queryRaw: vi.fn().mockResolvedValue([{ date: '2026-11-29' }]),
} as unknown as ScopedDb;
beforeEach(() => {
  vi.mocked(readImportedTrade).mockResolvedValue(null);
  vi.mocked(readTradeWindows)
    .mockReset()
    .mockImplementation(async (_db, _org, _branches, windows) =>
      windows.map((w) => ({ ...point, date: w.date }))
    );
});
describe('dashboard combined trade', () => {
  it('live does not read the private adapter and uses branch day-end windows', async () => {
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], { view: 'live' });
    expect(readImportedTrade).not.toHaveBeenCalled();
    // Today alone is totalled; the chart gets the 14 days ending today for context.
    expect(result.total.salesMinor).toBe(1000);
    const windows = vi.mocked(readTradeWindows).mock.calls[0]![3];
    expect(windows).toHaveLength(14);
    expect(windows[0]!.date).toBe('2026-11-18');
    expect(windows.at(-1)!.from.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(windows.at(-1)!.to.toISOString()).toBe('2026-12-02T00:00:00.000Z');
    expect(result.points).toHaveLength(14);
  });
  it('combines sales and returns, excludes inclusive cutover only for the imported branch', async () => {
    vi.mocked(readImportedTrade).mockResolvedValue({
      version: 1,
      organizationId: 'synthetic-org',
      branchId: 'synthetic-main',
      lastImportedDay: '2026-11-30',
      days: [
        { date: '2026-11-29', salesMinor: 4000, refundsMinor: 300 },
        { date: '2026-11-30', salesMinor: 6000, refundsMinor: 700 },
      ],
    });
    const result = await readDashboardTrade(db, 'synthetic-org', branches, { view: 'all-time' });
    expect(vi.mocked(readTradeWindows).mock.calls[0]![3].map((w) => w.date)).toEqual([
      '2026-12-01',
    ]);
    // East has no import: its chart context starts 14 days back, its total at the period.
    const east = vi.mocked(readTradeWindows).mock.calls[1]![3].map((w) => w.date);
    expect(east).toHaveLength(14);
    expect(east.at(-1)).toBe('2026-12-01');
    expect(result.total).toMatchObject({
      salesMinor: 14000,
      refundsMinor: 1200,
      marginMinor: null,
      cashVarianceMinor: 0,
    });
    expect(result.points).toHaveLength(14);
    expect(result.rows[0]).toMatchObject({ salesMinor: 11000, refundsMinor: 1050 });
  });
  it('keeps imported sales and native margin independent of the Finance assignment scope', async () => {
    vi.mocked(readImportedTrade).mockResolvedValue({
      version: 1,
      organizationId: 'synthetic-org',
      branchId: 'synthetic-main',
      lastImportedDay: '2026-11-30',
      days: [
        { date: '2026-11-29', salesMinor: 4000, refundsMinor: 300 },
        { date: '2026-11-30', salesMinor: 6000, refundsMinor: 700 },
      ],
    });
    const input = { view: 'all-time' as const };
    const full = await readDashboardTrade(db, 'synthetic-org', branches, input);
    const limited = await readDashboardTrade(db, 'synthetic-org', branches, input, [
      'synthetic-east',
    ]);
    expect(limited.total).toMatchObject({
      salesMinor: full.total.salesMinor,
      marginMinor: full.total.marginMinor,
      refundsMinor: 150,
      cashVarianceMinor: 0,
    });
    expect(limited.sources?.imported?.salesMinor).toBe(10000);
    expect(limited.sources?.devFathom?.salesMinor).toBe(4000);
    expect(JSON.stringify([limited.sources, limited.points, limited.rows])).not.toMatch(
      /refundsMinor|cashVarianceMinor|closedBranches|shortBranches|overBranches/
    );
    expect(full.sources?.imported?.refundsMinor).toBe(1000);
    const revoked = await readDashboardTrade(db, 'synthetic-org', branches, input, []);
    expect(revoked.total).toMatchObject({
      salesMinor: 14000,
      cashVarianceMinor: null,
      refundsMinor: null,
    });
  });

  it('sums a short and a balanced close while the third branch is open', async () => {
    vi.mocked(readTradeWindows)
      .mockResolvedValueOnce([
        { ...point, cashVarianceMinor: -50000, shortBranches: ['synthetic-main'] },
      ])
      .mockResolvedValueOnce([point])
      .mockResolvedValueOnce([{ ...point, cashVarianceMinor: null, closedBranches: 0 }]);
    const result = await readDashboardTrade(
      db,
      'synthetic-org',
      [...branches, { ...branches[0]!, id: 'synthetic-west' }],
      { view: 'live' }
    );
    expect(result.total).toMatchObject({
      cashVarianceMinor: -50000,
      closedBranches: 2,
      shortBranches: ['synthetic-main'],
    });
    expect(result.points.at(-1)?.cashVarianceMinor).toBe(-50000);
  });
  it('counts distinct close dates and keeps known margin across idle and open days', async () => {
    const selected = branches.map((branch) => ({ ...branch, today: '2026-12-03' }));
    vi.mocked(readTradeWindows).mockImplementation(async (_db, _org, _branches, windows) =>
      windows.map(({ date }) =>
        date === '2026-12-01'
          ? { ...point, date, cashVarianceMinor: -100 }
          : {
              ...point,
              date,
              salesMinor: 0,
              marginMinor: null,
              cashVarianceMinor: null,
              closedBranches: 0,
            }
      )
    );
    const result = await readDashboardTrade(db, 'synthetic-org', selected, {
      view: 'live',
      preset: 'month',
    });
    expect(result.total).toMatchObject({ marginMinor: 500, cashVarianceMinor: -200 });
    expect(result.closedDays).toBe(1);
    expect(result.points.at(-1)).toMatchObject({ marginMinor: 0, cashVarianceMinor: null });
  });
  it('applies explicit dates and marks historical current position unavailable', async () => {
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
      view: 'live',
      from: '2026-11-29',
      to: '2026-11-30',
    });
    expect(result.total.salesMinor).toBe(2000);
    expect(result.currentPositionAvailable).toBe(false);
  });
  it.each([
    ['2026-12-02', '2026-12-03', false],
    ['2026-11-30', '2026-12-01', true],
    ['2026-12-01', '2026-12-01', true],
    ['2026-12-01', '2026-12-02', true],
  ])('requires each branch today inside inclusive %s–%s', async (from, to, available) => {
    const result = await readDashboardTrade(db, 'synthetic-org', branches, {
      view: 'live',
      from,
      to,
    });
    expect(result.currentPositionAvailable).toBe(available);
    const mixedDates = await readDashboardTrade(
      db,
      'synthetic-org',
      [branches[0]!, { ...branches[1]!, today: '2026-11-29' }],
      { view: 'live', from, to }
    );
    expect(mixedDates.currentPositionAvailable).toBe(false);
  });
  it('fills omitted archive days with zero sales and margin and no cash close', async () => {
    vi.mocked(readImportedTrade).mockResolvedValue({
      version: 1,
      organizationId: 'synthetic-org',
      branchId: 'synthetic-main',
      lastImportedDay: '2026-11-30',
      days: [{ date: '2026-11-29', salesMinor: 4000, refundsMinor: 300 }],
    });
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
      view: 'all-time',
    });
    expect(result.points.find((point) => point.date === '2026-11-30')).toMatchObject({
      salesMinor: 0,
      refundsMinor: 0,
      marginMinor: 0,
      cashVarianceMinor: null,
    });
    expect(result.total.salesMinor).toBe(5000);
  });
  it('groups long periods by month without changing period totals', async () => {
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
      view: 'live',
      from: '2026-01-01',
      to: '2026-04-30',
    });
    expect(result.chartUnit).toBe('month');
    expect(result.points).toHaveLength(4);
    expect(result.total.salesMinor).toBe(120000);
    expect(result.points.reduce((sum, p) => sum + p.salesMinor, 0)).toBe(result.total.salesMinor);
  });
  it('keeps every business day contiguous across a native leap year', async () => {
    const selected = [{ ...branches[0]!, today: '2028-12-31' }];
    const result = await readDashboardTrade(db, 'synthetic-org', selected, {
      view: 'live',
      preset: 'year',
    });
    expect(readImportedTrade).not.toHaveBeenCalled();
    const windows = vi.mocked(readTradeWindows).mock.calls.flatMap((call) => call[3]);
    expect(windows).toHaveLength(366);
    expect(windows[59]).toMatchObject({ date: '2028-02-29', offset: 59 });
    // Karachi's 05:00 business boundary is midnight UTC throughout 2028.
    for (const [offset, window] of windows.entries()) {
      const from = new Date(Date.UTC(2028, 0, offset + 1));
      expect(window).toMatchObject({
        offset,
        date: from.toISOString().slice(0, 10),
        from,
        to: new Date(Date.UTC(2028, 0, offset + 2)),
      });
    }
    expect(result.chartUnit).toBe('month');
    expect(result.points).toHaveLength(12);
    expect(result.total).toMatchObject({ salesMinor: 366000, marginMinor: 91500 });
    expect(result.closedDays).toBe(366);
  });
  it('does not invent unknown margin or cash as zero', async () => {
    vi.mocked(readTradeWindows).mockResolvedValue([
      { ...point, marginMinor: null, cashVarianceMinor: null },
    ]);
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {});
    expect(result.total.marginMinor).toBeNull();
    expect(result.total.cashVarianceMinor).toBeNull();
  });
  describe('Abuzar cut-over rule', () => {
    const archive = {
      version: 1 as const,
      organizationId: 'synthetic-org',
      branchId: 'synthetic-main',
      lastImportedDay: '2026-11-30',
      days: [
        { date: '2026-11-29', salesMinor: 4000, refundsMinor: 300 },
        { date: '2026-11-30', salesMinor: 6000, refundsMinor: 700 },
      ],
    };
    it('extends the archive window for chart context without adding those days to custom totals', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      const selected = branches.map((branch) => ({ ...branch, today: '2026-12-05' }));
      const result = await readDashboardTrade(db, 'synthetic-org', selected, {
        view: 'all-time',
        preset: 'custom',
        from: '2026-11-30',
        to: '2026-12-01',
      });
      expect(readImportedTrade).toHaveBeenCalledTimes(1);
      expect(readImportedTrade).toHaveBeenCalledWith(
        'synthetic-org',
        ['synthetic-main', 'synthetic-east'],
        { first: '2026-11-18', last: '2026-12-01' }
      );
      expect(result.points.at(-3)).toMatchObject({ date: '2026-11-29', salesMinor: 5000 });
      expect(result.total).toMatchObject({ salesMinor: 9000, refundsMinor: 850 });
    });
    it('recomputes the archive window for a stale year link through day 366', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue({
        ...archive,
        lastImportedDay: '2028-12-31',
        days: [{ date: '2028-02-29', salesMinor: 4200, refundsMinor: 0 }],
      });
      const selected = [{ ...branches[0]!, today: '2028-12-31' }];
      const result = await readDashboardTrade(db, 'synthetic-org', selected, {
        view: 'all-time',
        preset: 'year',
        from: '2027-01-01',
        to: '2027-03-01',
      });
      expect(readImportedTrade).toHaveBeenCalledTimes(1);
      expect(readImportedTrade).toHaveBeenCalledWith('synthetic-org', ['synthetic-main'], {
        first: '2028-01-01',
        last: '2028-12-31',
      });
      expect(result.total.salesMinor).toBe(4200);
    });
    it('leaves the archive window unbounded for lifetime sales spanning multiple years', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue({
        ...archive,
        days: [{ date: '2024-02-29', salesMinor: 2000, refundsMinor: 0 }, ...archive.days],
      });
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'all-time',
        preset: 'all',
        from: '2026-11-29',
        to: '2026-12-01',
      });
      expect(readImportedTrade).toHaveBeenCalledTimes(1);
      expect(vi.mocked(readImportedTrade).mock.calls[0]!.at(2)).toBeUndefined();
      expect(result.period.from).toBe('2024-02-29');
      expect(result.total.salesMinor).toBe(13000);
    });
    it('hands over to DevFathom the business day after the last imported day', () => {
      expect(devFathomSalesStartDay('2026-11-30')).toBe('2026-12-01');
      expect(devFathomSalesStartDay('2026-12-31')).toBe('2027-01-01');
      expect(devFathomSalesStartDay('2028-02-28')).toBe('2028-02-29');
    });
    it('counts the cut-over day once, from Abuzar, even when DevFathom also has sales that day', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      // DevFathom would report 1000 for every day it is asked about, cut-over day included.
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'all-time',
        preset: 'custom',
        from: '2026-11-30',
        to: '2026-12-01',
      });
      const asked = vi.mocked(readTradeWindows).mock.calls.flatMap((call) => call[3]);
      expect(asked.map((w) => w.date)).toEqual(['2026-12-01']);
      expect(result.total.salesMinor).toBe(6000 + 1000);
      expect(result.total.refundsMinor).toBe(700 + 50);
      expect(result.sources).toEqual({
        imported: { from: '2026-11-30', to: '2026-11-30', salesMinor: 6000, refundsMinor: 700 },
        devFathom: { from: '2026-12-01', to: '2026-12-01', salesMinor: 1000, refundsMinor: 50 },
      });
      expect(result.sources!.imported!.salesMinor + result.sources!.devFathom!.salesMinor).toBe(
        result.total.salesMinor
      );
    });
    it('uses DevFathom only for a period that starts after the cut-over', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'all-time',
        preset: 'today',
      });
      expect(result.sources).toEqual({
        imported: null,
        devFathom: { from: '2026-12-01', to: '2026-12-01', salesMinor: 1000, refundsMinor: 50 },
      });
      expect(result.total.marginMinor).toBe(250);
    });
    it('uses Abuzar only for a period that ends on or before the cut-over', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'all-time',
        preset: 'custom',
        from: '2026-11-29',
        to: '2026-11-30',
      });
      expect(readTradeWindows).toHaveBeenCalledWith(db, 'synthetic-org', [branches[0]], []);
      expect(result.total.salesMinor).toBe(10000);
      expect(result.sources?.devFathom).toBeNull();
    });
    it('looks up the first sale day for an All time link that carries canonical dates', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'all-time',
        preset: 'all',
        from: '2026-12-01',
        to: '2026-12-01',
      });
      expect(result.period).toMatchObject({ preset: 'all', from: '2026-11-29', to: '2026-12-01' });
    });
    it('never mixes Abuzar into Live', async () => {
      vi.mocked(readImportedTrade).mockResolvedValue(archive);
      const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {
        view: 'live',
        preset: 'custom',
        from: '2026-11-29',
        to: '2026-12-01',
      });
      expect(readImportedTrade).not.toHaveBeenCalled();
      expect(result.total.salesMinor).toBe(3000);
      expect(result.sources).toBeNull();
    });
  });
});
