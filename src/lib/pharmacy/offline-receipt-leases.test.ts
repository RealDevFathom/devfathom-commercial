import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  issueLeasedReceiptNumber,
  listReceiptLeases,
  MAX_RECEIPT_LEASE_SIZE,
  nextLeasedNumber,
  PharmacyReceiptLeaseError,
  remainingLeasedNumbers,
  reserveReceiptNumberBlock,
  type ReceiptLease,
} from './offline-receipt-leases';

const scope = {
  organizationId: 'test-business',
  branchId: 'test-branch',
  actorId: 'test-actor',
};
const deviceId = 'test-counter';

function lease(blockStart: number, blockEnd: number, nextNumber: number): ReceiptLease {
  return { id: `test-lease-${blockStart}`, deviceId, blockStart, blockEnd, nextNumber };
}

function dbDouble() {
  const query = vi.fn();
  const create = vi.fn();
  const findMany = vi.fn();
  const update = vi.fn();
  const db = {
    $queryRaw: query,
    pharmacyReceiptNumberLease: { create, findMany, update },
  } as unknown as ScopedDb;
  return { db, query, create, findMany, update };
}

describe('receipt lease runway', () => {
  it('returns no runway or next number for an empty list or exhausted blocks', () => {
    for (const leases of [[], [lease(1, 1, 2), lease(2, 3, 4)]]) {
      expect(remainingLeasedNumbers(leases)).toBe(0);
      expect(nextLeasedNumber(leases)).toBeNull();
    }
  });

  it('includes the last usable number and picks the lowest open cursor regardless of input order', () => {
    const leases = [lease(10, 12, 10), lease(1, 4, 5), lease(5, 9, 9)];
    expect(remainingLeasedNumbers(leases)).toBe(4);
    expect(nextLeasedNumber(leases)).toBe(9);
  });
});

describe('reserveReceiptNumberBlock', () => {
  it.each([0, -1, 1.5, NaN, Infinity, 1_001, Number.MAX_SAFE_INTEGER + 1])(
    'refuses size %s before doing any database work',
    async (size) => {
      const { db, query, create } = dbDouble();
      await expect(reserveReceiptNumberBlock(db, scope, { deviceId, size })).rejects.toMatchObject({
        name: PharmacyReceiptLeaseError.name,
        reason: 'INVALID_SIZE',
      });
      expect(query).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('does not allocate a block when no usable counter row matches', async () => {
    const { db, query, create } = dbDouble();
    query.mockResolvedValueOnce([]);
    await expect(reserveReceiptNumberBlock(db, scope, { deviceId, size: 1 })).rejects.toMatchObject(
      { reason: 'DEVICE_NOT_USABLE' }
    );
    expect(query).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([1, 1_000])(
    'reserves exactly %i inclusive numbers and starts at the first',
    async (size) => {
      const { db, query, create } = dbDouble();
      const expected = lease(40, 40 + size - 1, 40);
      query
        .mockResolvedValueOnce([{ id: deviceId }])
        .mockResolvedValueOnce([{ receipt_number: 40 }]);
      create.mockResolvedValueOnce(expected);

      expect(MAX_RECEIPT_LEASE_SIZE).toBe(1_000);
      await expect(reserveReceiptNumberBlock(db, scope, { deviceId, size })).resolves.toEqual(
        expected
      );
      expect(query).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ values: [deviceId, scope.organizationId, scope.branchId] })
      );
      expect(query).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ values: [scope.organizationId, scope.branchId, size] })
      );
      expect(create).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({
          data: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            issuedToActorId: scope.actorId,
            deviceId,
            blockStart: expected.blockStart,
            blockEnd: expected.blockEnd,
            nextNumber: expected.nextNumber,
          },
        })
      );
    }
  );
});

describe('receipt lease storage', () => {
  it('lists even exhausted leases in block order for the requested business, branch and counter', async () => {
    const { db, findMany } = dbDouble();
    const leases = [lease(1, 2, 3), lease(4, 6, 4)];
    findMany.mockResolvedValueOnce(leases);
    await expect(listReceiptLeases(db, scope, deviceId)).resolves.toEqual(leases);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: scope.organizationId, branchId: scope.branchId, deviceId },
      orderBy: { blockStart: 'asc' },
      select: { id: true, deviceId: true, blockStart: true, blockEnd: true, nextNumber: true },
    });
  });

  it('refuses issuance when no open row matches and never advances a cursor', async () => {
    const { db, query, update } = dbDouble();
    query.mockResolvedValueOnce([]);
    await expect(issueLeasedReceiptNumber(db, scope, deviceId)).rejects.toMatchObject({
      reason: 'LEASE_EXHAUSTED',
    });
    expect(update).not.toHaveBeenCalled();
  });

  it('returns the locked cursor before incrementing it on the tenant-owned row', async () => {
    const { db, query, update } = dbDouble();
    query.mockResolvedValueOnce([{ id: 'test-lease', nextNumber: 41 }]);
    await expect(issueLeasedReceiptNumber(db, scope, deviceId)).resolves.toEqual({
      leaseId: 'test-lease',
      receiptNumber: 41,
    });
    expect(query).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ values: [scope.organizationId, scope.branchId, deviceId] })
    );
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId_id: { organizationId: scope.organizationId, id: 'test-lease' } },
      data: { nextNumber: 42 },
    });
  });
});
