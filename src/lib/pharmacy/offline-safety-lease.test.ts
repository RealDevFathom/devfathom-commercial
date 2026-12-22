import { describe, expect, it } from 'vitest';

import {
  applyRecallBulletin,
  checkSafetyLease,
  validSafetyLeaseShape,
  type OfflineSafetyLease,
  type SafetyLeaseState,
} from './offline-safety-lease';

const issuedAt = '2026-10-01T04:00:00.123Z';
const expiresAt = '2026-10-01T04:00:01.123Z';
const issueMs = Date.parse(issuedAt);
const expiryMs = Date.parse(expiresAt);
const lease: OfflineSafetyLease = {
  issuedAt,
  expiresAt,
  recallVersion: 4,
  licenceVersion: 5,
  ruleVersion: 6,
  recalledBatchIds: ['test-lot-a'],
};
const state: SafetyLeaseState = {
  lease,
  appliedRecallVersion: lease.recallVersion,
  recalledBatchIds: lease.recalledBatchIds,
};

describe('validSafetyLeaseShape', () => {
  it('accepts an empty recall set, zero versions, and the largest safe versions', () => {
    for (const version of [0, Number.MAX_SAFE_INTEGER]) {
      expect(
        validSafetyLeaseShape({
          ...lease,
          recallVersion: version,
          licenceVersion: version,
          ruleVersion: version,
          recalledBatchIds: [],
        })
      ).toBe(true);
    }
    expect(validSafetyLeaseShape(lease)).toBe(true);
  });

  const invalidWindows: [string, Partial<OfflineSafetyLease>][] = [
    ['empty issue timestamp', { issuedAt: '' }],
    ['invalid expiry timestamp', { expiresAt: 'not-a-date' }],
    ['same instant in different offsets', { expiresAt: '2026-10-01T09:00:00.123+05:00' }],
    ['end one millisecond before issue', { expiresAt: '2026-10-01T04:00:00.122Z' }],
  ];
  it.each(invalidWindows)('refuses a window with %s', (_label, patch) => {
    expect(validSafetyLeaseShape({ ...lease, ...patch })).toBe(false);
  });

  describe.each(['recallVersion', 'licenceVersion', 'ruleVersion'] as const)('%s', (field) => {
    it.each([-1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
      'refuses an invalid version %s',
      (version) => {
        expect(validSafetyLeaseShape({ ...lease, [field]: version })).toBe(false);
      }
    );
  });

  const malformedRecallSets: [string, unknown][] = [
    ['missing array', undefined],
    ['non-array', 'test-lot-a'],
    ['non-string entry', [1]],
    ['empty entry', ['']],
    ['duplicate entries', ['test-lot-a', 'test-lot-a']],
  ];
  it.each(malformedRecallSets)('refuses a recall set with %s', (_label, recalledBatchIds) => {
    expect(
      validSafetyLeaseShape({
        ...lease,
        recalledBatchIds: recalledBatchIds as OfflineSafetyLease['recalledBatchIds'],
      })
    ).toBe(false);
  });
});

describe('checkSafetyLease', () => {
  it('distinguishes missing, malformed, and recall-stale leases', () => {
    expect(checkSafetyLease({ ...state, lease: null }, issueMs)).toEqual({
      ok: false,
      reason: 'MISSING',
    });
    expect(
      checkSafetyLease({ ...state, lease: { ...lease, expiresAt: issuedAt } }, issueMs)
    ).toEqual({
      ok: false,
      reason: 'MALFORMED',
    });
    expect(checkSafetyLease({ ...state, appliedRecallVersion: 3 }, issueMs)).toEqual({
      ok: false,
      reason: 'RECALL_STALE',
    });
    expect(checkSafetyLease({ ...state, appliedRecallVersion: 5 }, issueMs)).toEqual({ ok: true });
  });

  it('includes the issue instant but excludes the expiry instant without rounding milliseconds', () => {
    expect(checkSafetyLease(state, issueMs - 1)).toEqual({ ok: false, reason: 'NOT_YET_VALID' });
    expect(checkSafetyLease(state, issueMs)).toEqual({ ok: true });
    expect(checkSafetyLease(state, expiryMs - 1)).toEqual({ ok: true });
    expect(checkSafetyLease(state, expiryMs)).toEqual({ ok: false, reason: 'EXPIRED' });
    expect(checkSafetyLease(state, expiryMs + 1)).toEqual({ ok: false, reason: 'EXPIRED' });
  });
});

describe('applyRecallBulletin', () => {
  const bulletin = {
    issuedAt: '2026-10-01T04:00:00.124Z',
    recallVersion: 5,
    recalledBatchIds: ['test-lot-a', 'test-lot-b', 'test-lot-b'],
  };

  it('merges new recalls without duplicating them, unwinding existing recalls or changing the lease', () => {
    expect(applyRecallBulletin(state, bulletin)).toEqual({
      lease,
      appliedRecallVersion: 5,
      recalledBatchIds: ['test-lot-a', 'test-lot-b'],
    });
    expect(state.appliedRecallVersion).toBe(4);
    expect(state.recalledBatchIds).toEqual(['test-lot-a']);
  });

  it('accepts an equal-version empty bulletin and the maximum safe version', () => {
    expect(
      applyRecallBulletin(state, { ...bulletin, recallVersion: 4, recalledBatchIds: [] })
    ).toEqual(state);
    expect(
      applyRecallBulletin(state, { ...bulletin, recallVersion: Number.MAX_SAFE_INTEGER })
    ).toMatchObject({
      appliedRecallVersion: Number.MAX_SAFE_INTEGER,
    });
  });

  it('can advance a zero recall version to the signed version but never extends expiry', () => {
    const stale = { ...state, appliedRecallVersion: 0 };
    const updated = applyRecallBulletin(stale, { ...bulletin, recallVersion: lease.recallVersion });
    expect(updated).not.toBeNull();
    expect(checkSafetyLease(updated!, issueMs)).toEqual({ ok: true });
    expect(checkSafetyLease(updated!, expiryMs)).toEqual({ ok: false, reason: 'EXPIRED' });
  });

  it('refuses a bulletin with a malformed issue timestamp', () => {
    expect(applyRecallBulletin(state, { ...bulletin, issuedAt: '' })).toBeNull();
  });

  it.each([-1, 0, 3, 5.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'refuses stale or invalid bulletin version %s',
    (recallVersion) => {
      expect(applyRecallBulletin(state, { ...bulletin, recallVersion })).toBeNull();
    }
  );

  it('accepts version zero when no newer recalls are held', () => {
    const emptyState = { lease: null, appliedRecallVersion: 0, recalledBatchIds: [] };
    expect(
      applyRecallBulletin(emptyState, { ...bulletin, recallVersion: 0, recalledBatchIds: [] })
    ).toEqual(emptyState);
  });
});
