import { describe, expect, it } from 'vitest';

import { daysUntilExpiry, isNearExpiry } from './near-expiry-alerts';

const at = (iso: string) => new Date(iso);

describe('daysUntilExpiry counts calendar days on the organisation clock', () => {
  it('a batch expiring today has 0 days left, at any time of day', () => {
    const expiry = at('2026-09-02T00:00:00.000Z');
    for (const now of [
      '2026-09-02T00:00:00.000Z',
      '2026-09-02T12:00:00.000Z',
      '2026-09-02T23:59:59.999Z',
    ]) {
      expect(daysUntilExpiry(expiry, at(now), 'UTC')).toBe(0);
    }
  });

  it('flips at local midnight, not after 24 elapsed hours', () => {
    const expiry = at('2026-09-10T00:00:00.000Z');
    expect(daysUntilExpiry(expiry, at('2026-09-09T23:59:59.999Z'), 'UTC')).toBe(1);
    expect(daysUntilExpiry(expiry, at('2026-09-10T00:00:00.000Z'), 'UTC')).toBe(0);
    expect(daysUntilExpiry(expiry, at('2026-09-10T00:00:00.001Z'), 'UTC')).toBe(0);
    expect(daysUntilExpiry(expiry, at('2026-09-11T00:00:00.000Z'), 'UTC')).toBe(-1);
  });

  it('gives the same answer in the morning and the evening of one day', () => {
    const expiry = at('2026-10-02T00:00:00.000Z');
    const morning = daysUntilExpiry(expiry, at('2026-09-02T00:05:00.000Z'), 'UTC');
    const evening = daysUntilExpiry(expiry, at('2026-09-02T23:55:00.000Z'), 'UTC');
    expect(morning).toBe(30);
    expect(evening).toBe(30);
  });

  it('uses the organisation zone: the same two instants are different days in Karachi', () => {
    // 2026-09-02T20:00Z is 01:00 on 3 Sep in Karachi (UTC+5).
    const now = at('2026-09-02T20:00:00.000Z');
    const expiry = at('2026-09-02T00:00:00.000Z'); // 05:00 on 2 Sep in Karachi
    expect(daysUntilExpiry(expiry, now, 'UTC')).toBe(0);
    expect(daysUntilExpiry(expiry, now, 'Asia/Karachi')).toBe(-1);
  });

  it('works across a zone ahead of and behind UTC', () => {
    const now = at('2026-09-02T03:00:00.000Z'); // 2 Sep in UTC, 1 Sep 20:00 in Los Angeles
    const expiry = at('2026-09-02T12:00:00.000Z');
    expect(daysUntilExpiry(expiry, now, 'UTC')).toBe(0);
    expect(daysUntilExpiry(expiry, now, 'America/Los_Angeles')).toBe(1);
    expect(daysUntilExpiry(at('2026-09-02T02:00:00.000Z'), now, 'America/Los_Angeles')).toBe(0);
  });

  it('counts across a clock change by calendar date', () => {
    // Europe/London leaves summer time on 25 Oct 2026; that day is 25 hours long.
    expect(
      daysUntilExpiry(
        at('2026-10-26T12:00:00.000Z'),
        at('2026-10-24T12:00:00.000Z'),
        'Europe/London'
      )
    ).toBe(2);
  });

  it('reads a missing or invalid zone as UTC and an invalid date as NaN', () => {
    const now = at('2026-09-02T12:00:00.000Z');
    const expiry = at('2026-09-05T00:00:00.000Z');
    expect(daysUntilExpiry(expiry, now, null)).toBe(3);
    expect(daysUntilExpiry(expiry, now, undefined)).toBe(3);
    expect(daysUntilExpiry(expiry, now, 'Not/AZone')).toBe(3);
    expect(daysUntilExpiry(new Date('nope'), now, 'UTC')).toBeNaN();
  });
});

describe('isNearExpiry', () => {
  const now = at('2026-09-02T15:00:00.000Z');

  it('counts a batch expiring today as near expiry, not expired', () => {
    expect(isNearExpiry(at('2026-09-02T00:00:00.000Z'), now, 'UTC', 90)).toBe(true);
  });

  it('refuses a batch that expired on an earlier date', () => {
    expect(isNearExpiry(at('2026-09-01T23:59:59.000Z'), now, 'UTC', 90)).toBe(false);
  });

  it('includes the last day of the window and excludes the next', () => {
    expect(isNearExpiry(at('2026-12-01T00:00:00.000Z'), now, 'UTC', 90)).toBe(true);
    expect(isNearExpiry(at('2026-12-02T00:00:00.000Z'), now, 'UTC', 90)).toBe(false);
  });

  it('honours a configured window other than 90', () => {
    expect(isNearExpiry(at('2026-09-12T00:00:00.000Z'), now, 'UTC', 10)).toBe(true);
    expect(isNearExpiry(at('2026-09-13T00:00:00.000Z'), now, 'UTC', 10)).toBe(false);
  });
});
