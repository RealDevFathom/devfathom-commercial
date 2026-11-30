import { describe, expect, it } from 'vitest';

import {
  canonicalJson,
  checkEnvelope,
  envelopeSigningInput,
  type OfflineSnapshotEnvelope,
} from './offline-snapshot-envelope';

const scope = { organizationId: 'business-a', branchId: 'branch-a', deviceId: 'counter-a' };
const issuedAt = '2026-11-01T10:00:00.000Z';
const expiresAt = '2026-11-01T11:00:00.000Z';
const issuedMs = Date.parse(issuedAt);
const expiresMs = Date.parse(expiresAt);
const payloadHash = 'a'.repeat(64);
const safetyLease = {
  issuedAt,
  expiresAt,
  recallVersion: 0,
  licenceVersion: 0,
  ruleVersion: 0,
  recalledBatchIds: [],
};
const envelope: OfflineSnapshotEnvelope = {
  ...scope,
  kind: 'RULES',
  version: 1,
  payloadHash,
  issuedAt,
  expiresAt,
  safetyLease,
  signingKeyId: 'key-a',
};
const check = (input: Partial<Parameters<typeof checkEnvelope>[0]> = {}) =>
  checkEnvelope({ envelope, scope, nowMs: issuedMs, heldVersion: null, payloadHash, ...input });

describe('canonical JSON', () => {
  it('orders nested keys, escapes strings, drops undefined object fields, and preserves array order', () => {
    const canonical = canonicalJson({
      z: [2, undefined, 1],
      a: { z: 'a"b', a: true, omitted: undefined },
    });
    expect(canonical).toBe('{"a":{"a":true,"z":"a\\"b"},"z":[2,null,1]}');
    expect(canonicalJson({ a: { a: true, z: 'a"b' }, z: [2, null, 1] })).toBe(canonical);
  });

  it.each([
    [null, 'null'],
    [undefined, 'null'],
    [[], '[]'],
    [{}, '{}'],
    ['', '""'],
    [-0, '0'],
    [-7, '-7'],
    [0.125, '0.125'],
    [Number.MAX_SAFE_INTEGER, '9007199254740991'],
  ])('serializes %j as %s without additional rounding', (value, expected) => {
    expect(canonicalJson(value)).toBe(expected);
  });

  it.each([NaN, Infinity, -Infinity])('rejects a nested non-finite value (%s)', (value) => {
    expect(() => canonicalJson({ items: [value] })).toThrow('non-finite number');
  });

  // Known bug in canonicalJson: Array.map skips holes and join emits invalid JSON.
  it.fails('serializes a sparse array as valid JSON while retaining its length', () => {
    const readings = [1];
    readings.length = 2;
    expect(canonicalJson(readings)).toBe('[1,null]');
  });
});

describe('envelope signing input', () => {
  it('includes the full defined envelope, including safety lease, but not transport metadata', () => {
    const { organizationId, ...remaining } = envelope;
    const decorated = { ...remaining, organizationId, transportLabel: 'synthetic label' };
    const bytes = envelopeSigningInput(decorated);
    expect(JSON.parse(bytes)).toEqual(envelope);
    expect(bytes).toBe(envelopeSigningInput(envelope));
    expect(bytes).not.toBe(
      envelopeSigningInput({
        ...envelope,
        safetyLease: { ...safetyLease, recallVersion: 1 },
      })
    );
  });
});

describe('envelope checks', () => {
  it.each([-1, 0, 1.25, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects malformed envelope version %s',
    (version) => {
      expect(check({ envelope: { ...envelope, version } })).toMatchObject({
        ok: false,
        reason: 'MALFORMED',
        message: 'The snapshot envelope is malformed.',
      });
    }
  );

  it.each(['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64)])(
    'rejects an invalid digest (%s) even if it matches the supplied value',
    (hash) => {
      expect(
        check({ envelope: { ...envelope, payloadHash: hash }, payloadHash: hash })
      ).toMatchObject({ ok: false, reason: 'MALFORMED' });
    }
  );

  it.each(['organizationId', 'branchId', 'deviceId'] as const)('refuses a different %s', (key) => {
    expect(check({ scope: { ...scope, [key]: 'elsewhere' } })).toMatchObject({
      ok: false,
      reason: 'SCOPE_MISMATCH',
    });
  });

  it.each(['', 'b'.repeat(64)])('refuses a different computed payload hash (%s)', (hash) => {
    expect(check({ payloadHash: hash })).toMatchObject({ ok: false, reason: 'PAYLOAD_MISMATCH' });
  });

  it.each([
    { issuedAt: '' },
    { expiresAt: 'invalid-date' },
    { expiresAt: issuedAt },
    { expiresAt: new Date(issuedMs - 1).toISOString() },
  ])('rejects an invalid validity window (%j)', (patch) => {
    expect(check({ envelope: { ...envelope, ...patch } })).toMatchObject({
      ok: false,
      reason: 'MALFORMED',
      message: 'The snapshot validity window is invalid.',
    });
  });

  it.each([
    { recallVersion: -1 },
    { licenceVersion: 0.5 },
    { ruleVersion: Number.MAX_SAFE_INTEGER + 1 },
    { recalledBatchIds: [''] },
    { recalledBatchIds: ['lot-a', 'lot-a'] },
    { issuedAt: '', expiresAt: '' },
    { expiresAt: issuedAt },
  ])('rejects malformed safety-lease fields (%j)', (patch) => {
    expect(
      check({ envelope: { ...envelope, safetyLease: { ...safetyLease, ...patch } } })
    ).toMatchObject({
      ok: false,
      reason: 'MALFORMED',
      message: 'The snapshot envelope is malformed.',
    });
  });

  it.each([
    { issuedAt: new Date(issuedMs + 1).toISOString() },
    { expiresAt: new Date(expiresMs + 1).toISOString() },
  ])('rejects a well-shaped safety lease outside the envelope window (%j)', (patch) => {
    expect(
      check({ envelope: { ...envelope, safetyLease: { ...safetyLease, ...patch } } })
    ).toMatchObject({
      ok: false,
      reason: 'MALFORMED',
      message: 'The safety lease is outside the snapshot window.',
    });
  });

  it('uses an inclusive issue instant and an exclusive expiration instant to the millisecond', () => {
    expect(check({ nowMs: issuedMs - 1 })).toMatchObject({ ok: false, reason: 'NOT_YET_VALID' });
    expect(check({ nowMs: issuedMs })).toEqual({ ok: true });
    expect(check({ nowMs: expiresMs - 1 })).toEqual({ ok: true });
    expect(check({ nowMs: expiresMs })).toMatchObject({ ok: false, reason: 'EXPIRED' });
    expect(check({ nowMs: expiresMs + 1 })).toMatchObject({ ok: false, reason: 'EXPIRED' });
  });

  it('accepts a shorter safety lease and maximum safe lease versions', () => {
    expect(
      check({
        envelope: {
          ...envelope,
          safetyLease: {
            ...safetyLease,
            expiresAt: new Date(issuedMs + 1).toISOString(),
            recallVersion: Number.MAX_SAFE_INTEGER,
            licenceVersion: Number.MAX_SAFE_INTEGER,
            ruleVersion: Number.MAX_SAFE_INTEGER,
            recalledBatchIds: ['lot-a'],
          },
        },
      })
    ).toEqual({ ok: true });
  });

  it('accepts new and equal versions, including the maximum, but never a downgrade', () => {
    expect(check({ heldVersion: null })).toEqual({ ok: true });
    expect(check({ heldVersion: 0 })).toEqual({ ok: true });
    expect(check({ heldVersion: 1 })).toEqual({ ok: true });
    expect(check({ heldVersion: 2 })).toMatchObject({ ok: false, reason: 'STALE_VERSION' });
    const max = Number.MAX_SAFE_INTEGER;
    expect(check({ envelope: { ...envelope, version: max }, heldVersion: max })).toEqual({
      ok: true,
    });
  });
});
