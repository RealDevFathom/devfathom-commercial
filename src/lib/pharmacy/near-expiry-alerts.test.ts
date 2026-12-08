import { describe, expect, it } from 'vitest';

import { daysUntilExpiry, isNearExpiry } from './near-expiry-alerts';
import { expiryInstant } from './stock-ledger';
import { hasKnownExpiryPassed } from './unrecorded-batch';

const at = (iso: string) => new Date(iso);

/** What production stores for a pack printed to expire on `printed` (a calendar date). */
const stored = (printed: string) => expiryInstant(at(`${printed}T00:00:00.000Z`), 'DAY');

// A positive whole-hour zone (the one the printed dates are written in), a negative-offset zone
// and a half-hour zone.
const ZONES = ['Asia/Karachi', 'America/Los_Angeles', 'Asia/Kolkata'] as const;

describe('daysUntilExpiry counts from the last sellable instant of the stored boundary', () => {
  it('Karachi: a lot printed to expire today is 0 days, at any time of the shop day', () => {
    const expiry = stored('2026-09-02'); // 2026-09-02T19:00Z, midnight at the end of 2 Sep in Karachi
    for (const now of [
      '2026-09-01T19:00:00.000Z', // 00:00 on 2 Sep in Karachi
      '2026-09-02T07:00:00.000Z',
      '2026-09-02T18:59:59.999Z', // the last millisecond it may be sold
    ]) {
      expect(hasKnownExpiryPassed(expiry, at(now)), now).toBe(false);
      expect(daysUntilExpiry(expiry, at(now), 'Asia/Karachi'), now).toBe(0);
      expect(isNearExpiry(expiry, at(now), 'Asia/Karachi', 90), now).toBe(true);
    }
  });

  it('Karachi: from the boundary on it is expired and never near expiry', () => {
    const expiry = stored('2026-09-02');
    for (const now of ['2026-09-02T19:00:00.000Z', '2026-09-03T05:00:00.000Z']) {
      expect(hasKnownExpiryPassed(expiry, at(now)), now).toBe(true);
      expect(isNearExpiry(expiry, at(now), 'Asia/Karachi', 90), now).toBe(false);
    }
  });

  it('Karachi: a lot printed to expire yesterday is expired all day and is never near expiry', () => {
    const expiry = stored('2026-09-01');
    for (const now of [
      '2026-09-01T19:00:00.000Z',
      '2026-09-02T07:00:00.000Z',
      '2026-09-02T18:59:00.000Z',
    ]) {
      expect(hasKnownExpiryPassed(expiry, at(now)), now).toBe(true);
      expect(daysUntilExpiry(expiry, at(now), 'Asia/Karachi'), now).toBe(-1);
      expect(isNearExpiry(expiry, at(now), 'Asia/Karachi', 90), now).toBe(false);
    }
  });

  it('Karachi: the day count steps at local midnight and the window edge is a calendar day', () => {
    const expiry = stored('2026-12-01');
    expect(daysUntilExpiry(expiry, at('2026-09-02T00:00:00.000Z'), 'Asia/Karachi')).toBe(90);
    expect(isNearExpiry(expiry, at('2026-09-02T00:00:00.000Z'), 'Asia/Karachi', 90)).toBe(true);
    // 19:00Z on 2 Sep is 00:00 on 3 Sep in Karachi: one day closer, one day inside.
    expect(daysUntilExpiry(expiry, at('2026-09-02T19:00:00.000Z'), 'Asia/Karachi')).toBe(89);
    const dayAfter = stored('2026-12-02');
    expect(isNearExpiry(dayAfter, at('2026-09-02T00:00:00.000Z'), 'Asia/Karachi', 90)).toBe(false);
    expect(isNearExpiry(dayAfter, at('2026-09-02T19:00:00.000Z'), 'Asia/Karachi', 90)).toBe(true);
  });

  it('Los Angeles (negative offset): near expiry exactly while the lot can still be sold', () => {
    const expiry = stored('2026-09-02'); // 2026-09-02T19:00Z = 12:00 noon on 2 Sep in Los Angeles
    const before = at('2026-09-02T18:59:59.999Z'); // 11:59 on 2 Sep
    const after = at('2026-09-02T19:00:00.000Z');
    expect(hasKnownExpiryPassed(expiry, before)).toBe(false);
    expect(daysUntilExpiry(expiry, before, 'America/Los_Angeles')).toBe(0);
    expect(isNearExpiry(expiry, before, 'America/Los_Angeles', 90)).toBe(true);
    expect(hasKnownExpiryPassed(expiry, after)).toBe(true);
    expect(isNearExpiry(expiry, after, 'America/Los_Angeles', 90)).toBe(false);
    // Early on 2 Sep in Los Angeles it is the same shop day as the last sellable instant.
    expect(daysUntilExpiry(expiry, at('2026-09-02T07:01:00.000Z'), 'America/Los_Angeles')).toBe(0);
    // The evening of 1 Sep in Los Angeles is a day before it.
    expect(daysUntilExpiry(expiry, at('2026-09-02T06:59:00.000Z'), 'America/Los_Angeles')).toBe(1);
  });

  it('Kolkata (half-hour offset): the same sale-block rule, and no overlap or gap with it', () => {
    const expiry = stored('2026-09-02'); // 2026-09-02T19:00Z = 00:30 on 3 Sep in Kolkata
    // 18:29Z on 2 Sep is 23:59 in Kolkata: last sellable instant is 00:29:59 on 3 Sep, 1 day on.
    expect(daysUntilExpiry(expiry, at('2026-09-02T18:29:00.000Z'), 'Asia/Kolkata')).toBe(1);
    expect(daysUntilExpiry(expiry, at('2026-09-02T18:30:00.000Z'), 'Asia/Kolkata')).toBe(0);
    expect(isNearExpiry(expiry, at('2026-09-02T18:59:59.999Z'), 'Asia/Kolkata', 90)).toBe(true);
    expect(isNearExpiry(expiry, at('2026-09-02T19:00:00.000Z'), 'Asia/Kolkata', 90)).toBe(false);
  });

  it('every zone: near expiry exactly when the lot is not yet sale-blocked and inside the window', () => {
    for (const zone of ZONES) {
      for (const printed of [
        '2026-08-31',
        '2026-09-01',
        '2026-09-02',
        '2026-09-03',
        '2026-12-01',
        '2026-12-02',
      ]) {
        const expiry = stored(printed);
        for (let hour = 0; hour < 48; hour += 1) {
          const now = new Date(at('2026-09-01T12:00:00.000Z').getTime() + hour * 3_600_000);
          const days = daysUntilExpiry(expiry, now, zone);
          const sellable = !hasKnownExpiryPassed(expiry, now);
          expect(
            isNearExpiry(expiry, now, zone, 90),
            `${printed} ${zone} ${now.toISOString()}`
          ).toBe(sellable && days >= 0 && days <= 90);
          if (!sellable) expect(isNearExpiry(expiry, now, zone, 90)).toBe(false);
        }
      }
    }
  });

  it('counts across a clock change by calendar date', () => {
    // Europe/London leaves summer time on 25 Oct 2026; that day is 25 hours long.
    expect(
      daysUntilExpiry(
        at('2026-10-26T23:00:00.000Z'), // 23:00 on 26 Oct, so the last sellable day is 26 Oct
        at('2026-10-24T12:00:00.000Z'),
        'Europe/London'
      )
    ).toBe(2);
  });

  it('reads a missing or invalid zone as UTC and an invalid date as NaN', () => {
    const now = at('2026-09-02T12:00:00.000Z');
    const expiry = at('2026-09-06T00:00:00.000Z'); // last sellable day is 5 Sep
    expect(daysUntilExpiry(expiry, now, null)).toBe(3);
    expect(daysUntilExpiry(expiry, now, undefined)).toBe(3);
    expect(daysUntilExpiry(expiry, now, 'Not/AZone')).toBe(3);
    expect(daysUntilExpiry(new Date('nope'), now, 'UTC')).toBeNaN();
  });
});

describe('isNearExpiry honours a configured window', () => {
  const now = at('2026-09-02T07:00:00.000Z'); // midday in Karachi

  it('includes the last day of the window and excludes the next', () => {
    expect(isNearExpiry(stored('2026-09-12'), now, 'Asia/Karachi', 10)).toBe(true);
    expect(isNearExpiry(stored('2026-09-13'), now, 'Asia/Karachi', 10)).toBe(false);
  });

  it('uses the default 90 day window when none is given', () => {
    expect(isNearExpiry(stored('2026-12-01'), now, 'Asia/Karachi')).toBe(true);
    expect(isNearExpiry(stored('2026-12-02'), now, 'Asia/Karachi')).toBe(false);
  });
});
