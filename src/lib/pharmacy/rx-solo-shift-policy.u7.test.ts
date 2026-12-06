import { describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  readRxSoloShiftPolicies,
  readRxSoloShiftPolicy,
  readRxSoloShiftPolicyHistory,
  RxSoloShiftPolicyError,
  writeRxSoloShiftPolicy,
  type RxSoloShiftPolicyChange,
  type RxSoloShiftPolicyRefusal,
} from './rx-solo-shift-policy';
import { RX_SOLO_SHIFT_DISCLAIMER } from './rx-solo-shift';

const org = 'org-u7';
const branch = 'branch-u7';
const actor = 'actor-u7';
const maxVersion = Number.MAX_SAFE_INTEGER;
const defaultOff = { enabled: false, version: 0, source: 'DEFAULT' };
const failClosed = { enabled: false, version: 0, source: 'FAIL_CLOSED' };
const stored = (enabled: boolean, version: number) => ({ enabled, version, source: 'STORED' });

function fixture() {
  const query = vi
    .fn<(sql: Prisma.Sql) => Promise<unknown>>()
    .mockRejectedValue(new Error('Unexpected query'));
  const findFirst = vi.fn().mockResolvedValue({ id: branch });
  const db = Object.freeze({
    $queryRaw: query,
    pharmacyBranch: Object.freeze({ findFirst }),
  }) as unknown as ScopedDb;
  return { db, query, findFirst };
}

describe('readRxSoloShiftPolicy', () => {
  it.each([
    ['empty organization', '', branch],
    ['null organization', null, branch],
    ['undefined organization', undefined, branch],
    ['empty branch', org, ''],
    ['null branch', org, null],
    ['undefined branch', org, undefined],
  ])('refuses %s without issuing a query', async (_label, organizationId, branchId) => {
    const { db, query } = fixture();
    await expect(readRxSoloShiftPolicy(db, organizationId, branchId)).resolves.toEqual(failClosed);
    expect(query).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'no row', rows: [], expected: defaultOff },
    { label: 'stored OFF', rows: [{ enabled: false, version: 1 }], expected: stored(false, 1) },
    {
      label: 'largest safe version',
      rows: [{ enabled: true, version: maxVersion }],
      expected: stored(true, maxVersion),
    },
    { label: 'zero version', rows: [{ enabled: true, version: 0 }], expected: failClosed },
    { label: 'fractional version', rows: [{ enabled: true, version: 1.5 }], expected: failClosed },
    {
      label: 'unsafe version',
      rows: [{ enabled: true, version: maxVersion + 1 }],
      expected: failClosed,
    },
    { label: 'string version', rows: [{ enabled: true, version: '1' }], expected: failClosed },
    { label: 'non-boolean state', rows: [{ enabled: 1, version: 1 }], expected: failClosed },
    {
      label: 'multiple rows where only one is expected',
      rows: [
        { enabled: true, version: 2 },
        { enabled: false, version: 1 },
      ],
      expected: failClosed,
    },
    { label: 'null result instead of rows', rows: null, expected: failClosed },
    { label: 'undefined result instead of rows', rows: undefined, expected: failClosed },
  ])('normalizes $label without mutating the query result', async ({ rows, expected }) => {
    const { db, query } = fixture();
    const snapshot = structuredClone(rows);
    rows?.forEach(Object.freeze);
    Object.freeze(rows);
    query.mockResolvedValueOnce(rows);

    await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(expected);

    expect(rows).toEqual(snapshot);
    expect(query).toHaveBeenCalledTimes(1);
    const [select] = query.mock.calls[0]!;
    expect(select.values).toEqual([org, branch]);
    expect(select.sql).toMatch(/WHERE "organizationId" = \?\s+AND "branchId" = \?/);
    expect(select.sql).toMatch(/ORDER BY "version" DESC\s+LIMIT 1/);
  });

  it.each([
    ['share', 'pg_advisory_xact_lock_shared('],
    ['exclusive', 'pg_advisory_xact_lock('],
  ] as const)('takes the %s lock before selecting without mutating options', async (lock, sql) => {
    const { db, query } = fixture();
    const options = Object.freeze({ lock });
    query
      .mockResolvedValueOnce([{ locked: '' }])
      .mockResolvedValueOnce([{ enabled: true, version: 1 }]);

    await expect(readRxSoloShiftPolicy(db, org, branch, options)).resolves.toEqual(stored(true, 1));

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![0].text).toContain(sql);
    expect(query.mock.calls[0]![0].values).toEqual([org, branch]);
    expect(query.mock.calls[1]![0].text).toContain('FROM "pharmacy_rx_solo_shift_policy_changes"');
    expect(options).toEqual({ lock });
  });

  it.each([
    { label: 'lock', lock: 'share' as const },
    { label: 'read', lock: undefined },
  ])('fails closed when the $label query rejects', async ({ lock }) => {
    const { db, query } = fixture();
    query.mockRejectedValueOnce(new Error('Policy is unavailable'));
    await expect(readRxSoloShiftPolicy(db, org, branch, { lock })).resolves.toEqual(failClosed);
    expect(query).toHaveBeenCalledTimes(1);
  });
});

const auditMetadata = () => ({
  changedAt: new Date('2026-11-18T10:00:00.000Z'),
  actorUserId: actor,
});

describe('readRxSoloShiftPolicies', () => {
  const other = 'branch-u7-other';

  it.each([
    { label: 'no branches with a stored row', rows: [], entries: [] },
    {
      label: 'valid and malformed branch rows',
      rows: [
        { branchId: branch, ...auditMetadata(), enabled: true, version: maxVersion - 1 },
        { branchId: other, ...auditMetadata(), enabled: true, version: null },
      ],
      entries: [
        [branch, { ...auditMetadata(), ...stored(true, maxVersion - 1) }],
        [other, { ...auditMetadata(), ...failClosed }],
      ] as const,
    },
  ])('maps $label without mutating the rows', async ({ rows, entries }) => {
    const { db, query } = fixture();
    const snapshot = structuredClone(rows);
    rows.forEach(Object.freeze);
    query.mockResolvedValueOnce(Object.freeze(rows));

    await expect(readRxSoloShiftPolicies(db, org)).resolves.toEqual(new Map(entries));

    expect(rows).toEqual(snapshot);
    expect(query).toHaveBeenCalledTimes(1);
    const [select] = query.mock.calls[0]!;
    expect(select.values).toEqual([org]);
    expect(select.sql).toContain('SELECT DISTINCT ON ("branchId")');
    expect(select.sql).toContain('ORDER BY "branchId", "version" DESC');
  });
});

describe('writeRxSoloShiftPolicy', () => {
  const scope = Object.freeze({ organizationId: org, actorId: actor });
  const disclaimer = Object.freeze({ accepted: true, version: RX_SOLO_SHIFT_DISCLAIMER.version });

  it.each([
    {
      label: 'writes the last safe version exactly',
      current: { enabled: true, version: maxVersion - 1 },
      written: [{ enabled: false, version: maxVersion }],
      succeeds: true,
    },
    {
      label: 'refuses a returned unsafe version',
      current: { enabled: true, version: maxVersion },
      written: [{ enabled: false, version: maxVersion + 1 }],
    },
    {
      label: 'refuses a returned version that did not advance',
      current: { enabled: true, version: maxVersion - 1 },
      written: [{ enabled: false, version: maxVersion - 1 }],
    },
    {
      label: 'refuses a returned state other than the requested state',
      current: { enabled: true, version: maxVersion - 1 },
      written: [{ enabled: true, version: maxVersion }],
    },
    {
      label: 'refuses an empty insert result',
      current: { enabled: true, version: maxVersion - 1 },
      written: [],
    },
  ])('$label without mutating inputs', async ({ current, written, succeeds }) => {
    const { db, query, findFirst } = fixture();
    const input = Object.freeze({
      branchId: branch,
      enabled: false,
      expectedVersion: current.version,
      disclaimer,
    });
    const snapshot = structuredClone({ scope, input, current, written });
    written.forEach(Object.freeze);
    query
      .mockResolvedValueOnce([{ locked: '' }])
      .mockResolvedValueOnce([Object.freeze(current)])
      .mockResolvedValueOnce(Object.freeze(written));

    const result = writeRxSoloShiftPolicy(db, scope, input);
    if (succeeds) {
      await expect(result).resolves.toEqual({
        changed: true,
        previous: stored(true, maxVersion - 1),
        policy: stored(false, maxVersion),
        acceptedDisclaimer: null,
      });
    } else {
      await expect(result).rejects.toMatchObject({
        name: 'RxSoloShiftPolicyError',
        reason: 'VERSION_CONFLICT',
      });
    }

    expect({ scope, input, current, written }).toEqual(snapshot);
    expect(findFirst).toHaveBeenCalledWith({
      where: { id: branch, organizationId: org },
      select: { id: true },
    });
    expect(query).toHaveBeenCalledTimes(3);
    expect(query.mock.calls[2]![0].values).toEqual([org, branch, false, null, null, actor]);
  });

  it.each([
    { label: 'unreadable setting', rows: undefined },
    {
      label: 'malformed stored state that would otherwise appear OFF',
      rows: [{ enabled: 0, version: 1 }],
    },
  ])('refuses to treat an $label as an idempotent OFF request', async ({ rows }) => {
    const { db, query } = fixture();
    query.mockResolvedValueOnce([{ locked: '' }]);
    if (rows !== undefined) query.mockResolvedValueOnce(rows);
    const input = Object.freeze({
      branchId: branch,
      enabled: false,
      expectedVersion: 0,
      disclaimer: undefined,
    });
    const snapshot = structuredClone(input);

    await expect(writeRxSoloShiftPolicy(db, scope, input)).rejects.toMatchObject({
      reason: 'VERSION_CONFLICT',
    });

    expect(input).toEqual(snapshot);
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('readRxSoloShiftPolicyHistory', () => {
  const change: RxSoloShiftPolicyChange = {
    ...auditMetadata(),
    branchId: branch,
    id: 'change-u7',
    enabled: false,
    version: maxVersion,
    disclaimerVersion: null,
    acknowledgement: null,
  };

  it.each([
    { label: 'omitted options', options: undefined, values: [org, 20], rows: [] },
    {
      label: 'undefined fields',
      options: { branchId: undefined, limit: undefined },
      values: [org, 20],
      rows: [],
    },
    {
      label: 'empty branch and zero limit',
      options: { branchId: '', limit: 0 },
      values: [org, 1],
      rows: [change],
    },
    {
      label: 'branch and fractional limit',
      options: { branchId: branch, limit: 2.9 },
      values: [org, branch, 2],
      rows: [change],
    },
    {
      label: 'branch and very large limit',
      options: { branchId: branch, limit: maxVersion },
      values: [org, branch, 200],
      rows: [change],
    },
  ])('queries $label without mutating options or rows', async ({ options, values, rows }) => {
    const { db, query } = fixture();
    const snapshot = structuredClone({ options, rows });
    Object.freeze(options);
    rows.forEach(Object.freeze);
    query.mockResolvedValueOnce(Object.freeze(rows));

    await expect(readRxSoloShiftPolicyHistory(db, org, options)).resolves.toEqual(snapshot.rows);

    expect({ options, rows }).toEqual(snapshot);
    expect(query).toHaveBeenCalledTimes(1);
    const [select] = query.mock.calls[0]!;
    expect(select.values).toEqual(values);
    if (options?.branchId) expect(select.sql).toContain('AND "branchId" = ?');
    else expect(select.sql).not.toContain('AND "branchId"');
    expect(select.sql).toMatch(/ORDER BY "changedAt" DESC, "version" DESC\s+LIMIT \?/);
  });
});

describe('RxSoloShiftPolicyError', () => {
  it.each<RxSoloShiftPolicyRefusal>(['BRANCH_NOT_FOUND', 'VERSION_CONFLICT', 'STALE_DISCLAIMER'])(
    'exposes %s as a typed refusal and as the error message',
    (reason) => {
      const error = new RxSoloShiftPolicyError(reason);
      expect(error).toBeInstanceOf(Error);
      expect(error).toMatchObject({ name: 'RxSoloShiftPolicyError', reason, message: reason });
    }
  );
});
