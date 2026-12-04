import { describe, expect, it } from 'vitest';
import {
  dashboardPeriodInput,
  formatDashboardPeriod,
  resolveDashboardPeriod,
} from './dashboard-period';
import { pharmacyBusinessDay } from './business-day';

describe('dashboard business periods', () => {
  const today = pharmacyBusinessDay(
    { timeZone: 'Asia/Karachi', dayEnd: 5 },
    new Date('2026-12-01T23:59:59Z')
  );
  it('defaults to live and the current branch business day', () => {
    expect(today).toBe('2026-12-01');
    expect(resolveDashboardPeriod({}, today, '2020-01-01')).toEqual({
      view: 'live',
      preset: 'today',
      from: today,
      to: today,
    });
  });
  it('uses lifetime only in all-time mode and preserves explicit shared dates', () => {
    expect(resolveDashboardPeriod({ view: 'all-time' }, today, '2020-01-01').from).toBe(
      '2020-01-01'
    );
    const period = resolveDashboardPeriod(
      { view: 'all-time', preset: 'custom', from: '2026-01-01', to: '2026-01-31' },
      today,
      '2020-01-01'
    );
    expect(
      resolveDashboardPeriod(
        Object.fromEntries(new URLSearchParams(period)),
        '2027-01-01',
        '2010-01-01'
      )
    ).toEqual(period);
  });
  it.each([
    ['yesterday', '2026-11-30', '2026-11-30'],
    ['week', '2026-11-30', today],
    ['month', '2026-12-01', today],
    ['last-month', '2026-11-01', '2026-11-30'],
    ['year', '2026-01-01', today],
  ] as const)('resolves %s', (preset, from, to) => {
    expect(resolveDashboardPeriod({ preset }, today, today)).toMatchObject({ from, to });
  });
  it('rejects invalid, incomplete and reversed dates', () => {
    for (const input of [
      { from: '2026-02-30', to: today },
      { from: today },
      { from: today, to: '2020-01-01' },
      { from: '2026-99-99', to: today },
    ])
      expect(dashboardPeriodInput.safeParse(input).success).toBe(false);
  });
  it('recomputes relative presets from today and keeps only custom ranges pinned', () => {
    const shared = {
      view: 'live' as const,
      preset: 'month' as const,
      from: '2026-11-01',
      to: '2026-11-15',
    };
    expect(resolveDashboardPeriod(shared, today, today)).toEqual({
      view: 'live',
      preset: 'month',
      from: '2026-12-01',
      to: '2026-12-01',
    });
    expect(
      resolveDashboardPeriod({ ...shared, preset: 'custom' }, '2027-03-01', today)
    ).toMatchObject({ from: '2026-11-01', to: '2026-11-15' });
    expect(dashboardPeriodInput.safeParse({ preset: 'custom' }).success).toBe(false);
  });
  it('accepts 366 inclusive custom days and refuses 367, including links without a preset', () => {
    const from = '2024-01-01';
    for (const preset of [undefined, 'custom'] as const) {
      expect(dashboardPeriodInput.safeParse({ preset, from, to: '2024-12-31' }).success).toBe(true);
      expect(() =>
        resolveDashboardPeriod({ preset, from, to: '2025-01-01' }, today, today)
      ).toThrow('Choose a custom range of 366 days or fewer.');
    }
    expect(
      dashboardPeriodInput.safeParse({ view: 'all-time', preset: 'all', from, to: '2026-12-01' })
        .success
    ).toBe(true);
  });
  it('formats periods in plain dates', () => {
    expect(formatDashboardPeriod({ from: today, to: today })).toBe('1 Dec 2026');
    expect(formatDashboardPeriod({ from: '2026-11-01', to: '2026-11-30' })).toBe(
      '1 Nov – 30 Nov 2026'
    );
    expect(formatDashboardPeriod({ from: '2025-12-29', to: '2026-01-04' })).toBe(
      '29 Dec 2025 – 4 Jan 2026'
    );
  });
});
