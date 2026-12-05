import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  counterSetAsidesInForce,
  OFFLINE_CASH_SELLING_AVAILABLE,
  OfflineCashSellingError,
  readOfflineCashSelling,
  signedRulesAllowOfflineSelling,
  writeOfflineCashSelling,
} from './offline-cash-selling';

describe('offline cash selling phase gate', () => {
  const off = { enabled: false, available: false };

  it('does not advertise selling support', () => {
    expect(OFFLINE_CASH_SELLING_AVAILABLE).toBe(false);
  });

  it.each(['synthetic-pharmacy-a', 'synthetic-pharmacy-b', ''])(
    'keeps org %j off without accessing storage',
    async (organizationId) => {
      const access = vi.fn(() => {
        throw new Error('This phase must not touch storage');
      });
      const db = new Proxy({} as ScopedDb, { get: access, set: access });

      await expect(readOfflineCashSelling(db, organizationId)).resolves.toEqual(off);
      await expect(
        writeOfflineCashSelling(db, organizationId, { enabled: false })
      ).resolves.toEqual({ changed: false, setting: off });
      await expect(writeOfflineCashSelling(db, organizationId, { enabled: true })).rejects.toEqual(
        expect.objectContaining({ reason: 'NOT_AVAILABLE' })
      );
      await expect(
        writeOfflineCashSelling(db, organizationId, { enabled: true })
      ).rejects.toBeInstanceOf(OfflineCashSellingError);
      await expect(counterSetAsidesInForce(db, organizationId)).resolves.toBe(false);
      expect(access).not.toHaveBeenCalled();
    }
  );
});

describe('signedRulesAllowOfflineSelling', () => {
  it('allows only an explicit boolean true in the already verified payload', () => {
    expect(signedRulesAllowOfflineSelling({ offlineCashSelling: true, revision: 1 })).toBe(true);
  });

  it.each([
    ['null', null],
    ['absent', undefined],
    ['an empty payload', {}],
    ['a missing switch', { controlledMedicinesPermittedOffline: true }],
    ['off', { offlineCashSelling: false }],
    ['a null switch', { offlineCashSelling: null }],
    ['a truthy text switch', { offlineCashSelling: 'true' }],
    ['a truthy numeric switch', { offlineCashSelling: 1 }],
    ['a zero switch', { offlineCashSelling: 0 }],
    ['a negative switch', { offlineCashSelling: -1 }],
    ['a bare boolean', true],
    ['a bare string', 'true'],
    ['an empty array', []],
    ['an array with the switch', [{ offlineCashSelling: true }]],
  ])('refuses %s', (_label, rules) => {
    expect(signedRulesAllowOfflineSelling(rules)).toBe(false);
  });
});
