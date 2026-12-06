import { describe, expect, it } from 'vitest';
import {
  PHARMACY_DEVICE_SECRET_LIFETIME_DAYS,
  PHARMACY_DEVICE_SECRET_RENEW_WITHIN_DAYS,
  pharmacyDeviceSecretDueForRenewal,
  pharmacyDeviceSecretExpired,
  pharmacyDeviceSecretExpiry,
} from './device-secret-expiry';

const dayMs = 86_400_000;
const now = new Date('2024-03-09T20:15:20.123-05:00');
const deviceWithRemaining = (ms: number) => ({ secretExpiresAt: new Date(now.getTime() + ms) });

describe('pharmacy device secret expiry', () => {
  it('sets the lifetime to 30 elapsed days, preserving milliseconds across DST', () => {
    expect(PHARMACY_DEVICE_SECRET_LIFETIME_DAYS).toBe(30);
    expect(PHARMACY_DEVICE_SECRET_RENEW_WITHIN_DAYS).toBe(7);
    const expiresAt = pharmacyDeviceSecretExpiry(now);
    expect(expiresAt.toISOString()).toBe('2024-04-09T01:15:20.123Z');
    expect(expiresAt.getTime() - now.getTime()).toBe(30 * dayMs);
    expect(now.toISOString()).toBe('2024-03-10T01:15:20.123Z');
    expect(pharmacyDeviceSecretExpiry(new Date(0)).getTime()).toBe(30 * dayMs);
    expect(pharmacyDeviceSecretExpiry(new Date(-1)).getTime()).toBe(30 * dayMs - 1);
  });

  it('preserves the last representable expiry, with no wraparound after the Date limit', () => {
    const maxDateMs = 8_640_000_000_000_000;
    const latestIssueMs = maxDateMs - 30 * dayMs;
    expect(pharmacyDeviceSecretExpiry(new Date(latestIssueMs)).getTime()).toBe(maxDateMs);
    expect(pharmacyDeviceSecretExpiry(new Date(latestIssueMs + 1)).getTime()).toBeNaN();
    expect(pharmacyDeviceSecretExpiry(new Date(NaN)).getTime()).toBeNaN();
  });

  it.each([
    [-1, true, false],
    [0, true, false],
    [1, false, true],
    [7 * dayMs - 1, false, true],
    [7 * dayMs, false, true],
    [7 * dayMs + 1, false, false],
    [30 * dayMs, false, false],
  ])(
    'classifies %i ms remaining without a rounded day or grace period',
    (remaining, expired, due) => {
      const device = deviceWithRemaining(remaining);
      expect(pharmacyDeviceSecretExpired(device, now)).toBe(expired);
      expect(pharmacyDeviceSecretDueForRenewal(device, now)).toBe(due);
    }
  );
});
