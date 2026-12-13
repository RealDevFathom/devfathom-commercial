import { describe, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  consumeDeviceLotQuota,
  grantDeviceLotQuota,
  openDeviceLotQuota,
  outstandingQuotaUnits,
  releaseDeviceLotQuota,
} from './offline-quotas';

const scope = { organizationId: 'org-test', branchId: 'branch-test', actorId: 'actor-test' };
const bucket = { inventoryLotId: 'lot-test', stockLocationId: 'location-test' };
const input = { ...bucket, deviceId: 'device-test' };
const id = 'quota-test';
const now = new Date('2026-11-30T12:34:56.789Z');
const key = { organizationId_id: { organizationId: scope.organizationId, id } };
const openWhere = {
  ...input,
  organizationId: scope.organizationId,
  branchId: scope.branchId,
  releasedAt: null,
};

function mockDb() {
  const quotas = { create: vi.fn(), findFirst: vi.fn(), findMany: vi.fn(), update: vi.fn() };
  const query = vi.fn();
  // T3g: a grant reads the lot to see whether it is sold sealed-only; none here, so no such rule.
  const lots = { findFirst: vi.fn().mockResolvedValue(null) };
  const db = {
    pharmacyDeviceLotQuota: quotas,
    pharmacyInventoryLot: lots,
    $queryRaw: query,
  } as unknown as ScopedDb;
  return { db, quotas, query };
}

function grantReads(onHandUnits: number, reservedUnits: bigint) {
  const mock = mockDb();
  mock.query
    .mockResolvedValueOnce([{ id: input.deviceId }])
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ onHandUnits, reservedUnits }]);
  return mock;
}

describe('quota unit validation', () => {
  it.each([0, -1, 0.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects %s for grants and consumption before querying or writing',
    async (units) => {
      const { db, query, quotas } = mockDb();
      for (const change of [grantDeviceLotQuota, consumeDeviceLotQuota]) {
        await expect(change(db, scope, { ...input, units })).rejects.toMatchObject({
          name: 'PharmacyQuotaError',
          reason: 'INVALID_UNITS',
        });
      }
      expect(query).not.toHaveBeenCalled();
      expect(quotas.create).not.toHaveBeenCalled();
      expect(quotas.update).not.toHaveBeenCalled();
    }
  );
});

describe('grantDeviceLotQuota', () => {
  it('fits exactly at capacity after commitments and locks the balance before reading them', async () => {
    const { db, query, quotas } = grantReads(13, BigInt(12));
    const row = { id, quotaUnits: 1 };
    quotas.create.mockResolvedValue(row);

    expect(await grantDeviceLotQuota(db, scope, { ...input, units: 1 })).toBe(row);
    const [device, lock, balance] = query.mock.calls.map(([sql]) => sql);
    expect(device.values).toEqual([input.deviceId, scope.organizationId, scope.branchId]);
    expect(device.sql).toContain('FOR SHARE');
    expect(lock.values).toEqual([
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
      'AVAILABLE',
    ]);
    expect(lock.sql).toContain('FOR UPDATE');
    expect(balance.values).toEqual([
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
    ]);
    expect(quotas.create).toHaveBeenCalledExactlyOnceWith({
      data: {
        ...input,
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        quotaUnits: 1,
        grantedByActorId: scope.actorId,
      },
    });
    expect(query.mock.invocationCallOrder[2]!).toBeLessThan(
      quotas.create.mock.invocationCallOrder[0]!
    );
  });

  it('refuses an unusable or missing device without looking up stock or writing', async () => {
    const { db, query, quotas } = mockDb();
    query.mockResolvedValueOnce([]);
    await expect(grantDeviceLotQuota(db, scope, { ...input, units: 1 })).rejects.toMatchObject({
      reason: 'DEVICE_NOT_USABLE',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(quotas.create).not.toHaveBeenCalled();
  });

  it.each([
    [13, BigInt(12), 2],
    [0, BigInt(0), 1],
    [2_147_483_647, BigInt(0), Number.MAX_SAFE_INTEGER],
  ])('refuses capacity %i with %s reserved for a grant of %i', async (onHand, reserved, units) => {
    const { db, quotas } = grantReads(onHand, reserved);
    await expect(grantDeviceLotQuota(db, scope, { ...input, units })).rejects.toMatchObject({
      reason: 'QUOTA_EXCEEDS_ON_HAND',
    });
    expect(quotas.create).not.toHaveBeenCalled();
  });

  it('translates the capacity guard even when there is no available balance row', async () => {
    const { db, query, quotas } = mockDb();
    query
      .mockResolvedValueOnce([{ id: input.deviceId }])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([]);
    quotas.create.mockRejectedValue(
      new Prisma.PrismaClientKnownRequestError('quota guard', {
        clientVersion: Prisma.prismaVersion.client,
        code: 'P2039',
        meta: {
          driverAdapterError: {
            cause: { originalCode: '55000', originalMessage: 'QUOTA_EXCEEDS_ON_HAND' },
          },
        },
      })
    );
    await expect(grantDeviceLotQuota(db, scope, { ...input, units: 1 })).rejects.toMatchObject({
      reason: 'QUOTA_EXCEEDS_ON_HAND',
    });
    expect(quotas.create).toHaveBeenCalledTimes(1);
  });

  it('does not turn an unrelated write failure into a capacity refusal', async () => {
    const { db, quotas } = grantReads(13, BigInt(0));
    const failure = new Error('write failed while recording QUOTA_EXCEEDS_ON_HAND');
    quotas.create.mockRejectedValue(failure);
    await expect(grantDeviceLotQuota(db, scope, { ...input, units: 1 })).rejects.toBe(failure);
  });
});

describe('quota reads', () => {
  it.each([null, { id, quotaUnits: 3, consumedUnits: 1 }])(
    'returns the scoped open quota %j',
    async (row) => {
      const { db, quotas } = mockDb();
      quotas.findFirst.mockResolvedValue(row);
      expect(await openDeviceLotQuota(db, scope, input)).toBe(row);
      expect(quotas.findFirst).toHaveBeenCalledExactlyOnceWith({ where: openWhere });
    }
  );

  it.each([
    { rows: [], remaining: 0 },
    {
      rows: [
        { quotaUnits: 8, consumedUnits: 3 },
        { quotaUnits: 4, consumedUnits: 4 },
        { quotaUnits: 2_147_483_647, consumedUnits: 1 },
      ],
      remaining: 2_147_483_651,
    },
  ])(
    'sums only unconsumed units in the requested open bucket ($remaining)',
    async ({ rows, remaining }) => {
      const { db, quotas } = mockDb();
      quotas.findMany.mockResolvedValue(rows);
      expect(await outstandingQuotaUnits(db, scope, bucket)).toBe(remaining);
      expect(quotas.findMany).toHaveBeenCalledExactlyOnceWith({
        where: { ...bucket, organizationId: scope.organizationId, releasedAt: null },
        select: { quotaUnits: true, consumedUnits: true },
      });
    }
  );
});

describe('consumeDeviceLotQuota', () => {
  it('locks the tenant/branch/counter bucket and consumes the exact remainder', async () => {
    const { db, query, quotas } = mockDb();
    query.mockResolvedValue([{ id, quotaUnits: 5, consumedUnits: 2 }]);
    const row = { id, consumedUnits: 5 };
    quotas.update.mockResolvedValue(row);
    expect(await consumeDeviceLotQuota(db, scope, { ...input, units: 3 })).toBe(row);
    expect(query.mock.calls[0]?.slice(1)).toEqual([
      scope.organizationId,
      scope.branchId,
      input.deviceId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
    ]);
    expect(query.mock.calls[0]?.[0].join(' ')).toMatch(/"releasedAt" IS NULL\s+FOR UPDATE/);
    expect(quotas.update).toHaveBeenCalledExactlyOnceWith({
      where: key,
      data: { consumedUnits: 5 },
    });
  });

  it.each([
    { rows: [], units: 1, reason: 'NOT_FOUND' },
    { rows: [{ id, quotaUnits: 5, consumedUnits: 5 }], units: 1, reason: 'QUOTA_EXHAUSTED' },
    { rows: [{ id, quotaUnits: 5, consumedUnits: 2 }], units: 4, reason: 'QUOTA_EXHAUSTED' },
  ])('refuses $reason without updating the quota', async ({ rows, units, reason }) => {
    const { db, query, quotas } = mockDb();
    query.mockResolvedValue(rows);
    await expect(consumeDeviceLotQuota(db, scope, { ...input, units })).rejects.toMatchObject({
      reason,
    });
    expect(quotas.update).not.toHaveBeenCalled();
  });
});

describe('releaseDeviceLotQuota', () => {
  it('stamps the exact server time without modifying the grant or consumption', async () => {
    const { db, quotas, query } = mockDb();
    query.mockResolvedValue([{ id, releasedAt: null }]);
    const row = { id, releasedAt: now };
    quotas.update.mockResolvedValue(row);
    expect(await releaseDeviceLotQuota(db, scope, id, now)).toBe(row);
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.any(Array),
      id,
      scope.organizationId,
      scope.branchId
    );
    expect(query.mock.calls[0]?.[0].join('?')).toMatch(
      /SELECT id, "releasedAt" FROM pharmacy_device_lot_quotas\s+WHERE id = \? AND "organizationId" = \? AND "branchId" = \?\s+FOR UPDATE/
    );
    expect(quotas.update).toHaveBeenCalledExactlyOnceWith({
      where: key,
      data: { releasedAt: now },
    });
  });

  it.each([
    [null, 'NOT_FOUND'],
    [{ id, releasedAt: now }, 'ALREADY_RELEASED'],
  ])('refuses %j with %s and does not change the row', async (row, reason) => {
    const { db, quotas, query } = mockDb();
    query.mockResolvedValue(row ? [row] : []);
    await expect(releaseDeviceLotQuota(db, scope, id, now)).rejects.toMatchObject({ reason });
    expect(quotas.update).not.toHaveBeenCalled();
  });
});
