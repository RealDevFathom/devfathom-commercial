import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { receivedAgainstOrder } from './received-against-order';

const scope = { organizationId: 'synthetic-business' };
const order = 'synthetic-order';

function line(
  purchaseOrderLineId: string,
  receivedCanonicalUnits: number,
  bonusCanonicalUnits: number,
  acceptedCanonicalUnits: number,
  rejectedCanonicalUnits: number
) {
  return {
    purchaseOrderLineId,
    receivedCanonicalUnits,
    bonusCanonicalUnits,
    acceptedCanonicalUnits,
    rejectedCanonicalUnits,
  };
}

function stub(rows: ReturnType<typeof line>[] = []) {
  const findMany = vi.fn().mockResolvedValue(rows);
  const db = { pharmacyGoodsReceiptLine: { findMany } } as unknown as ScopedDb;
  return { db, findMany };
}

describe('receivedAgainstOrder', () => {
  it('asks for only posted, linked lines of the requested order and business', async () => {
    const { db, findMany } = stub();
    await receivedAgainstOrder(db, scope, order);
    expect(findMany).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        goodsReceipt: {
          organizationId: scope.organizationId,
          purchaseOrderId: order,
          status: 'POSTED',
        },
        purchaseOrderLineId: { not: null },
      },
      select: {
        purchaseOrderLineId: true,
        receivedCanonicalUnits: true,
        bonusCanonicalUnits: true,
        acceptedCanonicalUnits: true,
        rejectedCanonicalUnits: true,
      },
    });
  });

  it('returns an empty map when no qualifying lines exist', async () => {
    const { db } = stub();
    expect(await receivedAgainstOrder(db, scope, order)).toEqual(new Map());
  });

  it('sums split receipts by order line, counts bonus units once and keeps dispositions separate', async () => {
    const { db } = stub([
      line('first', 10, 2, 9, 3),
      line('second', 4, 0, 0, 4),
      line('first', 6, 1, 7, 0),
      line('third', 0, 3, 3, 0),
    ]);
    expect(await receivedAgainstOrder(db, scope, order)).toEqual(
      new Map([
        ['first', { receivedUnits: 19, acceptedUnits: 16, rejectedUnits: 3 }],
        ['second', { receivedUnits: 4, acceptedUnits: 0, rejectedUnits: 4 }],
        ['third', { receivedUnits: 3, acceptedUnits: 3, rejectedUnits: 0 }],
      ])
    );
  });

  it('keeps exact integer totals above the PostgreSQL Int maximum across multiple receipts', async () => {
    const maxInt = 2_147_483_647;
    const { db } = stub([line('large', maxInt, 0, maxInt, 0), line('large', maxInt, 0, maxInt, 0)]);
    expect((await receivedAgainstOrder(db, scope, order)).get('large')).toEqual({
      receivedUnits: 4_294_967_294,
      acceptedUnits: 4_294_967_294,
      rejectedUnits: 0,
    });
  });

  it('propagates database failures instead of reporting the order as unreceived', async () => {
    const { db, findMany } = stub();
    const error = new Error('Synthetic query failure');
    findMany.mockRejectedValueOnce(error);
    await expect(receivedAgainstOrder(db, scope, order)).rejects.toBe(error);
  });
});
