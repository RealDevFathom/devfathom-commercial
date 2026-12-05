// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import {
  assertNotHeldForCounter,
  counterHoldsOn,
  counterStockReservationReader,
  heldForCounterMessage,
  releaseCounterQuotasAffectedBy,
  releaseCounterQuotasForSafety,
} from './counter-stock-holds';
import { counterSetAsidesInForce } from './offline-cash-selling';

vi.mock('./offline-cash-selling', () => ({ counterSetAsidesInForce: vi.fn() }));

const scope = {
  organizationId: 'synthetic-business',
  branchId: 'synthetic-branch',
  actorId: 'synthetic-actor',
};
const bucket = { inventoryLotId: 'synthetic-lot', stockLocationId: 'synthetic-location' };
const hold = { deviceId: 'front', counterName: 'Front', heldUnits: 5 };
const open = {
  id: 'quota-1',
  branchId: scope.branchId,
  deviceId: hold.deviceId,
  ...bucket,
  quotaUnits: 8,
  consumedUnits: 3,
};
const result = {
  quotaId: open.id,
  branchId: open.branchId,
  deviceId: open.deviceId,
  ...bucket,
  releasedUnits: 5,
};
const now = new Date('2026-11-19T08:00:00.123Z');

function doubles() {
  const query = vi.fn();
  const updateMany = vi.fn().mockResolvedValue({ count: 1 });
  const audit = vi.fn().mockResolvedValue({});
  const db = {
    $queryRaw: query,
    pharmacyDeviceLotQuota: { updateMany },
    auditLog: { create: audit },
  } as unknown as ScopedDb;
  return { db, query, updateMany, audit };
}

beforeEach(() => {
  vi.mocked(counterSetAsidesInForce).mockReset().mockResolvedValue(true);
});

describe('branch context for counter stock reservations', () => {
  it.each([undefined, '', '   '])('refuses missing branch %j before querying', async (branch) => {
    const { db, query } = doubles();
    await expect(counterStockReservationReader(db, branch as string)).rejects.toThrow(
      'A branch ID is required to read counter stock reservations.'
    );
    expect(query).not.toHaveBeenCalled();
  });

  it('binds the supplied branch and clears it when the settings lookup returns no row', async () => {
    const { db, query } = doubles();
    const stock = Prisma.sql`SELECT 5 AS "freeUnits"`;
    query
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([{ freeUnits: 5 }])
      .mockResolvedValueOnce([]);

    const read = await counterStockReservationReader(db, scope.branchId);
    await expect(read(stock)).resolves.toEqual([{ freeUnits: 5 }]);
    expect(query).toHaveBeenCalledTimes(4);
    expect(query.mock.calls[0]![0].sql).toContain("current_setting('app.current_branch_id'");
    expect(query.mock.calls[1]![0]).toMatchObject({
      sql: "SELECT set_config('app.current_branch_id', ?, true)",
      values: [scope.branchId],
    });
    expect(query.mock.calls[2]![0]).toBe(stock);
    expect(query.mock.calls[3]![0]).toMatchObject({
      sql: "SELECT set_config('app.current_branch_id', ?, true)",
      values: [''],
    });
  });
});

describe('counter hold reads and ordinary removals', () => {
  it('does not read quotas when offline selling is off for the business', async () => {
    vi.mocked(counterSetAsidesInForce).mockResolvedValue(false);
    const { db, query } = doubles();
    await expect(counterHoldsOn(db, scope, bucket)).resolves.toEqual([]);
    expect(counterSetAsidesInForce).toHaveBeenCalledExactlyOnceWith(db, scope.organizationId);
    expect(query).not.toHaveBeenCalled();
  });

  it('normalizes integer database results and binds the location only when supplied', async () => {
    const { db, query } = doubles();
    query
      .mockResolvedValueOnce([{ ...hold, heldUnits: BigInt(2147483647) }])
      .mockResolvedValueOnce([]);
    await expect(counterHoldsOn(db, scope, bucket)).resolves.toEqual([
      { ...hold, heldUnits: 2147483647 },
    ]);
    await expect(
      counterHoldsOn(db, scope, { inventoryLotId: bucket.inventoryLotId })
    ).resolves.toEqual([]);
    expect(query.mock.calls.map(([sql]) => sql.values)).toEqual([
      [scope.organizationId, scope.branchId, bucket.inventoryLotId, bucket.stockLocationId],
      [scope.organizationId, scope.branchId, bucket.inventoryLotId],
    ]);
  });

  it.each([
    { freeUnits: 0, units: 1 },
    { freeUnits: -1, units: 0 },
  ])(
    'leaves the caller to refuse insufficient total stock ($freeUnits < $units)',
    async (input) => {
      const { db, query } = doubles();
      await expect(
        assertNotHeldForCounter(db, scope, bucket, { ...input, action: 'removed' })
      ).resolves.toBeUndefined();
      expect(counterSetAsidesInForce).not.toHaveBeenCalled();
      expect(query).not.toHaveBeenCalled();
    }
  );

  it.each([
    { freeUnits: 7, units: 1, held: [hold] },
    { freeUnits: 7, units: 2, held: [hold] },
    { freeUnits: 5, units: 0, held: [hold] },
    { freeUnits: 0, units: 0, held: [] },
    { freeUnits: 2147483647, units: 2147483647, held: [] },
  ])(
    'allows $units of $freeUnits when the free amount after holds is sufficient',
    async ({ freeUnits, units, held }) => {
      const { db, query } = doubles();
      query.mockResolvedValue(held);
      await expect(
        assertNotHeldForCounter(db, scope, bucket, { freeUnits, units, action: 'removed' })
      ).resolves.toBeUndefined();
    }
  );

  it('refuses an ordinary removal one unit over the amount left, naming the counter', async () => {
    const { db, query, updateMany, audit } = doubles();
    query.mockResolvedValue([hold]);
    await expect(
      assertNotHeldForCounter(db, scope, bucket, { freeUnits: 7, units: 3, action: 'dispatched' })
    ).rejects.toMatchObject({
      reason: 'HELD_FOR_COUNTER',
      userMessage: expect.stringContaining('counter Front, so only 2 can be dispatched now.'),
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([
    {
      holds: [{ ...hold, heldUnits: 1 }],
      freeUnits: 1,
      text: '1 of these units is set aside for offline selling at counter Front, so only 0',
    },
    {
      holds: [hold, { deviceId: 'rear', counterName: 'Rear', heldUnits: 2 }],
      freeUnits: -1,
      text: '7 of these units are set aside for offline selling at counters Front and Rear, so only 0',
    },
    {
      holds: [
        hold,
        { deviceId: 'rear', counterName: 'Rear', heldUnits: 2 },
        { deviceId: 'side', counterName: 'Side', heldUnits: 1 },
      ],
      freeUnits: 12,
      text: '8 of these units are set aside for offline selling at counters Front, Rear and Side, so only 4',
    },
  ])('formats a count and counter list with a zero floor', ({ holds, freeUnits, text }) => {
    expect(heldForCounterMessage({ holds, freeUnits, action: 'removed' })).toBe(
      `${text} can be removed now. Take fewer, or hand them back by revoking that counter on Settings > Counter computers.`
    );
  });
});

describe('safety releases', () => {
  it('does not query for an empty batch list', async () => {
    const { db, query, updateMany, audit } = doubles();
    await expect(
      releaseCounterQuotasForSafety(db, scope, { batchIds: [] }, 'RECALL')
    ).resolves.toEqual([]);
    expect(query).not.toHaveBeenCalled();
    expect(updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('does not write or audit when the target has no open quotas', async () => {
    const { db, query, updateMany, audit } = doubles();
    query.mockResolvedValue([]);
    await expect(
      releaseCounterQuotasForSafety(db, scope, { batchIds: ['synthetic-batch'] }, 'RECALL')
    ).resolves.toEqual([]);
    expect(query.mock.calls[0]?.[0].values).toEqual([
      scope.organizationId,
      scope.organizationId,
      'synthetic-batch',
    ]);
    expect(updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('releases and audits each open quota, including one already fully consumed, at the supplied time', async () => {
    const { db, query, updateMany, audit } = doubles();
    query.mockResolvedValue([open, { ...open, id: 'quota-2', consumedUnits: 8 }]);
    const released = [result, { ...result, quotaId: 'quota-2', releasedUnits: 0 }];
    await expect(
      releaseCounterQuotasForSafety(
        db,
        { ...scope, actorId: null },
        { branchId: scope.branchId, ...bucket },
        'EXPIRY',
        now
      )
    ).resolves.toEqual(released);
    expect(query.mock.calls[0]?.[0].values).toEqual([
      scope.organizationId,
      scope.branchId,
      bucket.inventoryLotId,
      bucket.stockLocationId,
    ]);
    expect(updateMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        id: { in: ['quota-1', 'quota-2'] },
        releasedAt: null,
      },
      data: { releasedAt: now },
    });
    expect(audit).toHaveBeenCalledTimes(2);
    for (const { quotaId, ...metadata } of released) {
      expect(audit).toHaveBeenCalledWith({
        data: {
          organizationId: scope.organizationId,
          actorId: null,
          actorType: 'USER',
          source: 'TRPC',
          category: 'PHARMACY',
          operation: 'UPDATE',
          action: 'pharmacyOffline.releaseOfflineQuotaForSafety',
          targetType: 'PharmacyDeviceLotQuota',
          targetId: quotaId,
          metadata: { ...metadata, cause: 'EXPIRY' },
        },
      });
    }
  });

  it('does not read free stock if no counter has an outstanding hold', async () => {
    const { db, query, updateMany, audit } = doubles();
    query.mockResolvedValueOnce([{ branchId: null }]).mockResolvedValueOnce([]);
    await expect(releaseCounterQuotasAffectedBy(db, scope, bucket, 'QUARANTINE')).resolves.toEqual(
      []
    );
    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[0]![0].sql).toContain("current_setting('app.current_branch_id'");
    expect(query.mock.calls[1]![0].sql).toContain('SUM(quota.');
    expect(updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('refuses a different bound branch before reading holds or changing the setting', async () => {
    const { db, query } = doubles();
    query.mockResolvedValueOnce([{ branchId: 'other-branch' }]);
    await expect(
      releaseCounterQuotasAffectedBy(db, scope, bucket, 'QUARANTINE')
    ).rejects.toMatchObject({
      reason: 'CROSS_BRANCH_REFERENCE',
    });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0]![0].sql).toContain("current_setting('app.current_branch_id'");
  });

  it('restores the caller branch after a free-units read rejects', async () => {
    const { db, query, updateMany, audit } = doubles();
    const failure = new Error('Free units read failed');
    query
      .mockResolvedValueOnce([{ branchId: null }])
      .mockResolvedValueOnce([hold])
      .mockResolvedValueOnce([])
      .mockRejectedValueOnce(failure)
      .mockResolvedValueOnce([]);
    await expect(releaseCounterQuotasAffectedBy(db, scope, bucket, 'QUARANTINE')).rejects.toBe(
      failure
    );
    expect(query.mock.calls[4]![0]).toMatchObject({
      sql: "SELECT set_config('app.current_branch_id', ?, true)",
      values: [''],
    });
    expect(updateMany).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it.each([BigInt(5), BigInt(6)])(
    'preserves holds when %s free units still cover the 5 held',
    async (freeUnits) => {
      const { db, query, updateMany, audit } = doubles();
      query
        .mockResolvedValueOnce([{ branchId: null }])
        .mockResolvedValueOnce([hold])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([{ freeUnits }])
        .mockResolvedValueOnce([]);
      await expect(
        releaseCounterQuotasAffectedBy(db, scope, bucket, 'QUARANTINE')
      ).resolves.toEqual([]);
      expect(query).toHaveBeenCalledTimes(5);
      expect(query.mock.calls[0]![0].sql).toContain("current_setting('app.current_branch_id'");
      expect(query.mock.calls[2]![0]).toMatchObject({
        sql: "SELECT set_config('app.current_branch_id', ?, true)",
        values: [scope.branchId],
      });
      expect(query.mock.calls[3]![0].sql).toContain('FROM "pharmacy_restock_reservations"');
      expect(query.mock.calls[4]![0]).toMatchObject({
        sql: "SELECT set_config('app.current_branch_id', ?, true)",
        values: [''],
      });
      expect(updateMany).not.toHaveBeenCalled();
      expect(audit).not.toHaveBeenCalled();
    }
  );

  it.each(
    [[{ freeUnits: BigInt(4) }], [{ freeUnits: BigInt(0) }], [{ freeUnits: BigInt(-1) }], []].map(
      (rows) => ({ rows })
    )
  )(
    'releases a hold when the remaining available balance is insufficient ($rows)',
    async ({ rows }) => {
      const { db, query, updateMany, audit } = doubles();
      query
        .mockResolvedValueOnce([{ branchId: null }])
        .mockResolvedValueOnce([hold])
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce(rows)
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([open]);
      vi.useFakeTimers();
      vi.setSystemTime(now);
      try {
        await expect(
          releaseCounterQuotasAffectedBy(db, scope, bucket, 'QUARANTINE')
        ).resolves.toEqual([result]);
        expect(query).toHaveBeenCalledTimes(6);
        expect(query.mock.calls[4]![0]).toMatchObject({
          sql: "SELECT set_config('app.current_branch_id', ?, true)",
          values: [''],
        });
        expect(query.mock.calls[5]![0].sql).toContain('FOR UPDATE');
        expect(updateMany).toHaveBeenCalledWith(
          expect.objectContaining({ data: { releasedAt: now } })
        );
        expect(audit).toHaveBeenCalledWith({
          data: expect.objectContaining({
            actorId: scope.actorId,
            metadata: expect.objectContaining({ cause: 'QUARANTINE', releasedUnits: 5 }),
          }),
        });
      } finally {
        vi.useRealTimers();
      }
    }
  );
});
