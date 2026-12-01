// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { dashboardPeriods, readTradeWindows } from './owner-trading';
import { readImportedTrade } from './imported-trade';
import { readDashboardTrade } from './dashboard-trade';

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
    expect(result.total.salesMinor).toBe(1000);
    const windows = vi.mocked(readTradeWindows).mock.calls[0]![3];
    expect(windows).toHaveLength(1);
    expect(windows[0]!.from.toISOString()).toBe('2026-12-01T00:00:00.000Z');
    expect(windows[0]!.to.toISOString()).toBe('2026-12-02T00:00:00.000Z');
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
    expect(vi.mocked(readTradeWindows).mock.calls[1]![3].map((w) => w.date)).toEqual([
      '2026-11-29',
      '2026-11-30',
      '2026-12-01',
    ]);
    expect(result.total).toMatchObject({
      salesMinor: 14000,
      refundsMinor: 1200,
      marginMinor: null,
      cashVarianceMinor: null,
    });
    expect(result.points).toHaveLength(3);
    expect(result.rows[0]).toMatchObject({ salesMinor: 11000, refundsMinor: 1050 });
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
  it('fills omitted archive days with zero trade but unknown margin and cash', async () => {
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
      marginMinor: null,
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
  it('does not invent unknown margin or cash as zero', async () => {
    vi.mocked(readTradeWindows).mockResolvedValue([
      { ...point, marginMinor: null, cashVarianceMinor: null },
    ]);
    const result = await readDashboardTrade(db, 'synthetic-org', [branches[0]!], {});
    expect(result.total.marginMinor).toBeNull();
    expect(result.total.cashVarianceMinor).toBeNull();
  });
});
