import { describe, expect, it, vi } from 'vitest';

import type { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { RX_SOLO_SHIFT_DISCLAIMER, rxSoloShiftDisclaimerRecord } from './rx-solo-shift';
import {
  readRxSoloShiftPolicies,
  readRxSoloShiftPolicy,
  readRxSoloShiftPolicyHistory,
  writeRxSoloShiftPolicy,
} from './rx-solo-shift-policy';

const org = 'test-workspace';
const branch = 'test-branch';
const scope = { organizationId: org, actorId: 'test-owner' };
const off = { enabled: false, version: 0, source: 'DEFAULT' };
const failed = { enabled: false, version: 0, source: 'FAIL_CLOSED' };
const stored = (enabled: boolean, version: number) => ({ enabled, version, source: 'STORED' });
const disclaimer = { accepted: true, version: RX_SOLO_SHIFT_DISCLAIMER.version };
const turnOn = { branchId: branch, enabled: true, expectedVersion: 0, disclaimer };

function setup() {
  const query = vi.fn<(sql: Prisma.Sql) => Promise<unknown>>().mockResolvedValue([]);
  const findFirst = vi.fn().mockResolvedValue({ id: branch });
  const db = { $queryRaw: query, pharmacyBranch: { findFirst } } as unknown as ScopedDb;
  const calls = () => query.mock.calls.map(([sql]) => ({ text: sql.text, values: sql.values }));
  return { db, query, findFirst, calls };
}

describe('one-branch policy read', () => {
  it.each([
    [undefined, branch],
    [null, branch],
    ['', branch],
    [org, undefined],
    [org, null],
    [org, ''],
  ])('fails closed without both scope keys (%j, %j)', async (organizationId, branchId) => {
    const { db, query } = setup();
    await expect(readRxSoloShiftPolicy(db, organizationId, branchId)).resolves.toEqual(failed);
    expect(query).not.toHaveBeenCalled();
  });

  it('defaults an absent row to OFF and selects only the latest version in scope', async () => {
    const { db, calls } = setup();
    await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(off);
    expect(calls()).toEqual([
      {
        text: expect.stringMatching(
          /"organizationId" = \$1\s+AND "branchId" = \$2\s+ORDER BY "version" DESC\s+LIMIT 1/
        ),
        values: [org, branch],
      },
    ]);
  });

  it.each([
    [true, 1],
    [false, 2],
    [true, Number.MAX_SAFE_INTEGER],
  ])('reads a valid stored value %s at version %s', async (enabled, version) => {
    const { db, query } = setup();
    query.mockResolvedValueOnce([{ enabled, version }]);
    await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(stored(enabled, version));
  });

  it.each([0, -1, 1.5, '1', NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'fails closed for invalid version %s',
    async (version) => {
      const { db, query } = setup();
      query.mockResolvedValueOnce([{ enabled: true, version }]);
      await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(failed);
    }
  );

  it.each([
    { rows: {} },
    { rows: [{ enabled: 'true', version: 1 }] },
    {
      rows: [
        { enabled: true, version: 1 },
        { enabled: false, version: 2 },
      ],
    },
  ])('fails closed on malformed query result $rows', async ({ rows }) => {
    const { db, query } = setup();
    query.mockResolvedValueOnce(rows);
    await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(failed);
  });

  it.each([
    ['share', 'pg_advisory_xact_lock_shared'],
    ['exclusive', 'pg_advisory_xact_lock'],
  ] as const)('takes the %s transaction lock before reading', async (lock, functionName) => {
    const { db, query, calls } = setup();
    query
      .mockResolvedValueOnce([{ locked: '' }])
      .mockResolvedValueOnce([{ enabled: true, version: 4 }]);
    await expect(readRxSoloShiftPolicy(db, org, branch, { lock })).resolves.toEqual(
      stored(true, 4)
    );
    expect(calls()).toEqual([
      {
        text: expect.stringContaining(functionName + '(pharmacy_rx_solo_shift_lock_key'),
        values: [org, branch],
      },
      { text: expect.stringContaining('ORDER BY "version" DESC'), values: [org, branch] },
    ]);
  });

  it('fails closed if the lock or query fails, stopping after a failed lock', async () => {
    const { db, query } = setup();
    query.mockRejectedValueOnce(new Error('lock unavailable'));
    await expect(readRxSoloShiftPolicy(db, org, branch, { lock: 'share' })).resolves.toEqual(
      failed
    );
    expect(query).toHaveBeenCalledTimes(1);
    query.mockRejectedValueOnce(new Error('read unavailable'));
    await expect(readRxSoloShiftPolicy(db, org, branch)).resolves.toEqual(failed);
    expect(query).toHaveBeenCalledTimes(2);
  });
});

describe('owner policy writer', () => {
  it.each(['', 'missing-branch', 'branch-in-another-workspace'])(
    'refuses branch %j absent from the scoped lookup',
    async (branchId) => {
      const { db, findFirst, query } = setup();
      findFirst.mockResolvedValueOnce(null);
      await expect(
        writeRxSoloShiftPolicy(db, scope, { ...turnOn, branchId })
      ).rejects.toMatchObject({
        name: 'RxSoloShiftPolicyError',
        reason: 'BRANCH_NOT_FOUND',
      });
      expect(findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id: branchId, organizationId: org },
        select: { id: true },
      });
      expect(query).not.toHaveBeenCalled();
    }
  );

  it.each([
    { input: { expectedVersion: -1 }, reason: 'VERSION_CONFLICT' },
    { input: { expectedVersion: 1 }, reason: 'VERSION_CONFLICT' },
    { input: { expectedVersion: 2_147_483_647 }, reason: 'VERSION_CONFLICT' },
    { input: { disclaimer: undefined }, reason: 'DISCLAIMER_REQUIRED' },
    { input: { disclaimer: { ...disclaimer, accepted: false } }, reason: 'DISCLAIMER_REQUIRED' },
    { input: { disclaimer: { ...disclaimer, version: '' } }, reason: 'STALE_DISCLAIMER' },
    {
      input: { disclaimer: { ...disclaimer, version: 'old-version' } },
      reason: 'STALE_DISCLAIMER',
    },
  ])('refuses $reason without inserting ($input)', async ({ input, reason }) => {
    const { db, query } = setup();
    await expect(writeRxSoloShiftPolicy(db, scope, { ...turnOn, ...input })).rejects.toMatchObject({
      reason,
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it('reports a version conflict even for an OFF request if current state could not be read', async () => {
    const { db, query } = setup();
    query.mockResolvedValueOnce([]).mockRejectedValueOnce(new Error('read unavailable'));
    await expect(
      writeRxSoloShiftPolicy(db, scope, { ...turnOn, enabled: false })
    ).rejects.toMatchObject({
      reason: 'VERSION_CONFLICT',
    });
    expect(query).toHaveBeenCalledTimes(2);
  });

  it.each([false, true])(
    'makes an idempotent %s request without inserting or re-accepting',
    async (enabled) => {
      const { db, query } = setup();
      const current = enabled ? stored(true, 4) : off;
      query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(enabled ? [{ enabled, version: 4 }] : []);
      await expect(
        writeRxSoloShiftPolicy(db, scope, {
          branchId: branch,
          enabled,
          expectedVersion: 99,
        })
      ).resolves.toEqual({
        changed: false,
        previous: current,
        policy: current,
        acceptedDisclaimer: null,
      });
      expect(query).toHaveBeenCalledTimes(2);
    }
  );

  it.each([true, false])(
    'writes %s with the next version and only records acceptance for ON',
    async (enabled) => {
      const { db, query, calls } = setup();
      const acknowledgement = enabled ? rxSoloShiftDisclaimerRecord() : null;
      query
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(enabled ? [] : [{ enabled: true, version: 1 }])
        .mockResolvedValueOnce([{ enabled, version: enabled ? 1 : 2 }]);
      await expect(
        writeRxSoloShiftPolicy(db, scope, {
          branchId: branch,
          enabled,
          expectedVersion: enabled ? 0 : 1,
          ...(enabled ? { disclaimer } : {}),
        })
      ).resolves.toEqual({
        changed: true,
        previous: enabled ? off : stored(true, 1),
        policy: stored(enabled, enabled ? 1 : 2),
        acceptedDisclaimer: acknowledgement,
      });
      expect(calls()).toEqual([
        { text: expect.stringContaining('pg_advisory_xact_lock('), values: [org, branch] },
        { text: expect.stringContaining('ORDER BY "version" DESC'), values: [org, branch] },
        {
          text: expect.stringContaining('INSERT INTO "pharmacy_rx_solo_shift_policy_changes"'),
          values: [
            org,
            branch,
            enabled,
            enabled ? disclaimer.version : null,
            acknowledgement,
            scope.actorId,
          ],
        },
      ]);
    }
  );

  it.each([
    { rows: [] },
    { rows: [{ enabled: false, version: 1 }] },
    { rows: [{ enabled: true, version: 2 }] },
    { rows: [{ enabled: true, version: 0 }] },
  ])(
    'rejects an INSERT result that cannot confirm the intended change ($rows)',
    async ({ rows }) => {
      const { db, query } = setup();
      query.mockResolvedValueOnce([]).mockResolvedValueOnce([]).mockResolvedValueOnce(rows);
      await expect(writeRxSoloShiftPolicy(db, scope, turnOn)).rejects.toMatchObject({
        reason: 'VERSION_CONFLICT',
      });
      expect(query).toHaveBeenCalledTimes(3);
    }
  );
});

describe('policy lists and history', () => {
  it('keys the latest scoped policies by branch, retaining actor and time', async () => {
    const { db, query, calls } = setup();
    const changedAt = new Date('2026-01-02T03:04:05.000Z');
    const metadata = { changedAt, actorUserId: scope.actorId };
    query.mockResolvedValueOnce([
      { branchId: branch, enabled: true, version: 2, ...metadata },
      { branchId: 'other', enabled: true, version: -1, ...metadata },
    ]);
    await expect(readRxSoloShiftPolicies(db, org)).resolves.toEqual(
      new Map([
        [branch, { ...stored(true, 2), ...metadata }],
        ['other', { ...failed, ...metadata }],
      ])
    );
    expect(calls()[0]).toEqual({
      text: expect.stringMatching(
        /DISTINCT ON \("branchId"\)[\s\S]+"organizationId" = \$1\s+ORDER BY "branchId", "version" DESC/
      ),
      values: [org],
    });
    await expect(readRxSoloShiftPolicies(db, org)).resolves.toEqual(new Map());
  });

  it.each([
    [undefined, undefined, 20],
    ['', 0, 1],
    [branch, -2, 1],
    [branch, 1, 1],
    [branch, 2.9, 2],
    [branch, 200, 200],
    [branch, 201, 200],
  ])('bounds history (%j, %j) to %s', async (branchId, limit, expectedLimit) => {
    const { db, calls } = setup();
    await expect(readRxSoloShiftPolicyHistory(db, org, { branchId, limit })).resolves.toEqual([]);
    const [call] = calls();
    expect(call.text).toContain('WHERE "organizationId" = $1');
    expect(call.text).toContain('ORDER BY "changedAt" DESC, "version" DESC');
    if (branchId) expect(call.text).toContain('AND "branchId" = $2');
    else expect(call.text).not.toContain('AND "branchId"');
    expect(call.values).toEqual(branchId ? [org, branchId, expectedLimit] : [org, expectedLimit]);
  });
});
