// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import type { ReceiveLineInput } from './purchasing';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
process.env.PLATFORM_ENCRYPTION_KEY ??= randomBytes(32).toString('base64');
let scope: typeof import('@/lib/tenancy/scoped-db');
let purchasing: typeof import('./purchasing');
let ledger: typeof import('./inventory-ledger');

beforeAll(async () => {
  if (!url) return;
  [scope, purchasing, ledger] = await Promise.all([
    import('@/lib/tenancy/scoped-db'),
    import('./purchasing'),
    import('./inventory-ledger'),
  ]);
  await assertRlsEnforcingRole(scope.withPlatformDb);
  const owner = await scope.withPlatformDb(
    (tx) =>
      tx.$queryRaw<{ rolsuper: boolean; rolbypassrls: boolean }[]>`
      SELECT role.rolsuper, role.rolbypassrls
      FROM pg_database db JOIN pg_roles role ON role.oid = db.datdba
      WHERE db.datname = current_database()`
  );
  expect(owner).toEqual([{ rolsuper: false, rolbypassrls: false }]);
});

async function fixture(cartonCost = '48') {
  const id = randomUUID();
  await scope.withPlatformDb((tx) =>
    tx.organization.create({
      data: {
        id,
        slug: id,
        legalName: 'Fixture Kitchen',
        displayName: 'Fixture Kitchen',
        status: 'ACTIVE',
      },
    })
  );
  const tenant = <T>(fn: (tx: ScopedDb) => Promise<T>) => scope.withTenantDb(id, fn);
  const stock = await tenant(async (tx) => {
    const branch = await tx.restaurantBranch.create({ data: { name: 'Fixture Branch' } });
    const location = await tx.restaurantStockLocation.create({
      data: { name: 'Store', branchId: branch.id },
    });
    const other = await tx.restaurantStockLocation.create({
      data: { name: 'Kitchen', branchId: branch.id },
    });
    const supplier = await tx.restaurantSupplier.create({ data: { name: 'Fixture Supplier' } });
    const each = await tx.restaurantUnit.create({ data: { name: 'Each' } });
    const carton = await tx.restaurantUnit.create({ data: { name: 'Carton' } });
    const scoop = await tx.restaurantUnit.create({ data: { name: 'Scoop' } });
    for (const [fromUnitId, factor] of [
      [carton.id, '24'],
      [scoop.id, '0.15'],
    ] as const) {
      await tx.restaurantUnitConversion.create({ data: { fromUnitId, toUnitId: each.id, factor } });
    }
    const ingredient = await tx.restaurantIngredient.create({
      data: { name: 'Beans', baseUnitId: each.id },
    });
    const item = await tx.restaurantStockItem.create({
      data: { ingredientId: ingredient.id, canonicalUnitId: each.id },
    });
    const order = await purchasing.createPurchaseOrder(tx, {
      branchId: branch.id,
      supplierId: supplier.id,
      locationId: location.id,
      lines: [
        { stockItemId: item.id, orderedQuantity: 10, unitId: carton.id, unitCost: cartonCost },
      ],
    });
    await purchasing.submitPurchaseOrder(tx, order.id);
    await purchasing.approvePurchaseOrder(tx, order.id);
    return { branch, location, other, supplier, each, scoop, item, order };
  });
  function receive(
    line: Partial<ReceiveLineInput> = {},
    key?: string,
    locationId = stock.location.id
  ) {
    return tenant((tx) =>
      purchasing.receivePurchaseOrder(tx, {
        purchaseOrderId: stock.order.id,
        locationId,
        actor: { idempotencyKey: key },
        lines: [
          {
            purchaseOrderLineId: stock.order.lines[0]!.id,
            receivedQuantity: 1,
            unitId: stock.each.id,
            ...line,
          },
        ],
      })
    );
  }
  return { ...stock, tenant, receive };
}

describe.skipIf(!url)('N15 purchasing stock postings', () => {
  it('prices the receiving unit and compares actual cost to that unit', async () => {
    const f = await fixture();
    const receipt = await f.receive({ receivedQuantity: 24 });
    const stored = await f.tenant((tx) => purchasing.getPurchaseReceipt(tx, receipt.receiptId));
    expect(stored.lines[0]!.unitCost.toString()).toBe('2');
    expect(receipt.movements[0]!.unitCost?.times(24).toString()).toBe('48');
    expect(receipt.discrepancyIds).toHaveLength(0);
    expect((await f.receive({ unitCost: 3 })).discrepancyIds).toHaveLength(1);
  });

  it('rounds inherited cost independently in the receipt and ledger units', async () => {
    const f = await fixture('1.23');
    const received = await f.receive({ unitId: f.scoop.id });
    const receipt = await f.tenant((tx) => purchasing.getPurchaseReceipt(tx, received.receiptId));
    expect(receipt.lines[0]!.unitCost.toString()).toBe('0.007688');
    expect(received.movements[0]!.unitCost?.toString()).toBe('0.05125');
  });

  it('posts two identical deliveries and returns with distinct keys', async () => {
    const f = await fixture();
    const first = await f.receive({}, 'first-delivery');
    expect((await f.receive({}, 'next-delivery')).receiptId).not.toBe(first.receiptId);
    const postReturn = (idempotencyKey: string) =>
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          actor: { idempotencyKey },
          lines: [{ stockItemId: f.item.id, quantity: 1 }],
        })
      );
    const returned = await postReturn('first-return');
    expect((await postReturn('next-return')).movements[0]?.id).not.toBe(returned.movements[0]?.id);
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(4);
  });

  it('isolates the same operation key across organizations', async () => {
    const first = await fixture();
    const second = await fixture();
    const a = await first.receive({}, 'delivery');
    const b = await second.receive({}, 'delivery');
    expect(a.replayed).toBe(false);
    expect(b.replayed).toBe(false);
    expect(b.receiptId).not.toBe(a.receiptId);
    expect(await first.receive({}, 'delivery')).toMatchObject({
      receiptId: a.receiptId,
      replayed: true,
    });
    expect(await second.receive({}, 'delivery')).toMatchObject({
      receiptId: b.receiptId,
      replayed: true,
    });
    expect(await first.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
    expect(await second.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('commits only one payload when different receipts compete for one key', async () => {
    const f = await fixture();
    const attempts = await Promise.allSettled([
      f.receive({ receivedQuantity: 1 }, 'delivery'),
      f.receive({ receivedQuantity: 2 }, 'delivery'),
    ]);
    expect(attempts.filter((attempt) => attempt.status === 'fulfilled')).toHaveLength(1);
    expect(attempts.find((attempt) => attempt.status === 'rejected')).toMatchObject({
      reason: { reason: 'IDEMPOTENCY_CONFLICT' },
    });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('refuses to apply a pre-upgrade key with an unverifiable payload a second time', async () => {
    const f = await fixture();
    const first = await f.receive();
    await f.tenant((tx) =>
      tx.restaurantInventoryIdempotencyKey.create({
        data: { key: 'legacy', commandType: 'purchasing.receive', resultRef: first.receiptId },
      })
    );
    await expect(f.receive({}, 'legacy')).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('serializes parallel retries of one delivery', async () => {
    const f = await fixture();
    const results = await Promise.all([
      f.receive({ receivedQuantity: '1.0' }, 'delivery'),
      f.receive({ receivedQuantity: 1 }, 'delivery'),
    ]);
    expect(results[0].receiptId).toBe(results[1].receiptId);
    expect(results.map((r) => r.replayed).sort()).toEqual([false, true]);
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('rejects changed payloads and keeps operation claims separate', async () => {
    const f = await fixture();
    await f.receive({}, 'post');
    await expect(f.receive({ receivedQuantity: 2 }, 'post')).rejects.toMatchObject({
      reason: 'IDEMPOTENCY_CONFLICT',
    });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
    const postReturn = (quantity: string) =>
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          actor: { idempotencyKey: 'post' },
          lines: [{ stockItemId: f.item.id, quantity }],
        })
      );
    const returned = await postReturn('1');
    expect(returned.replayed).toBe(false);
    expect((await postReturn('1.00')).movements[0]!.id).toBe(returned.movements[0]!.id);
    await expect(postReturn('2')).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(2);
  });

  it('returns only available units of the named lot at the named location', async () => {
    const f = await fixture();
    const batch = (await f.receive({ receivedQuantity: 2, batch: { code: 'A' } })).movements[0]!
      .batchId!;
    await f.receive({ receivedQuantity: 8, batch: { code: 'B' } });
    await f.receive({ receivedQuantity: 8, batch: { code: 'A' } }, undefined, f.other.id);
    const post = () =>
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          lines: [{ stockItemId: f.item.id, batchId: batch, quantity: 2 }],
        })
      );
    const attempts = await Promise.allSettled([post(), post()]);
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(1);
    expect(
      await f.tenant((tx) =>
        tx.restaurantStockMovement.count({
          where: { batchId: batch, locationId: f.location.id, reason: 'SUPPLIER_RETURN' },
        })
      )
    ).toBe(1);
  });

  it('rejects a return naming a lot belonging to another item', async () => {
    const f = await fixture();
    const first = await f.receive({ batch: { code: 'A' } });
    const otherItem = await f.tenant(async (tx) => {
      const ingredient = await tx.restaurantIngredient.create({
        data: { name: 'Peas', baseUnitId: f.each.id },
      });
      return tx.restaurantStockItem.create({
        data: { ingredientId: ingredient.id, canonicalUnitId: f.each.id },
      });
    });
    await expect(
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          lines: [{ stockItemId: otherItem.id, batchId: first.movements[0]!.batchId, quantity: 1 }],
        })
      )
    ).rejects.toThrow('does not belong');
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('rounds each converted line before adding it to the order total', async () => {
    const f = await fixture();
    for (let i = 0; i < 2; i++)
      await f.receive({ receivedQuantity: '0.00001', unitId: f.scoop.id });
    const order = await f.tenant((tx) => purchasing.getPurchaseOrder(tx, f.order.id));
    const balance = await f.tenant((tx) => ledger.deriveBalance(tx, f.item.id, f.location.id));
    expect(balance.toString()).toBe('0.000004');
    expect(order.lines[0]!.receivedQuantityCanonical.toString()).toBe(balance.toString());
  });

  it('skips sub-precision recipe leaves while writing other consumption', async () => {
    const f = await fixture();
    const tiny = {
      stockItemId: f.item.id,
      locationId: f.location.id,
      quantity: '-0.000001',
      unitId: f.scoop.id,
      reason: 'RECIPE_CONSUMPTION' as const,
    };
    const post = (extra: boolean) =>
      f.tenant((tx) =>
        ledger.postStockMovements(tx, {
          commandType: 'stock.recipe_consumption',
          movements: extra ? [tiny, { ...tiny, quantity: '-1', unitId: f.each.id }] : [tiny],
        })
      );
    expect((await post(false)).movements).toEqual([]);
    expect((await post(true)).movements.map((row) => row.quantity.toString())).toEqual(['-1']);
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('preserves the movement result for explicit wastage below ledger precision', async () => {
    const f = await fixture();
    const { postWastage } = await import('./inventory');
    const result = await f.tenant((tx) =>
      postWastage(tx, {
        stockItemId: f.item.id,
        locationId: f.location.id,
        reason: 'WASTAGE',
        quantity: '0.000001',
        unitId: f.scoop.id,
      })
    );
    expect(result.quantity.toString()).toBe('0');
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(1);
  });

  it('refuses receipts and returns below ledger precision', async () => {
    const f = await fixture();
    await expect(
      f.receive({ receivedQuantity: '0.000001', unitId: f.scoop.id })
    ).rejects.toMatchObject({ reason: 'INVALID' });
    await expect(
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          lines: [{ stockItemId: f.item.id, quantity: '0.000001', unitId: f.scoop.id }],
        })
      )
    ).rejects.toMatchObject({ reason: 'INVALID' });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(0);
  });

  it('allows stock out while refusing stock in at inactive locations and items', async () => {
    const f = await fixture();
    await f.receive({ receivedQuantity: 8 });
    await f.tenant(async (tx) => {
      await tx.restaurantStockLocation.update({
        where: { id: f.location.id },
        data: { isActive: false },
      });
      await tx.restaurantStockItem.update({ where: { id: f.item.id }, data: { isActive: false } });
    });
    const movement = { stockItemId: f.item.id, locationId: f.location.id };
    const posted = await f.tenant((tx) =>
      ledger.postStockMovements(tx, {
        movements: [
          { ...movement, quantity: -1, reason: 'WASTAGE' },
          { ...movement, quantity: -1, reason: 'TRANSFER' },
          { ...movement, quantity: -1, reason: 'PHYSICAL_COUNT_ADJUSTMENT' },
        ],
      })
    );
    expect(posted.movements.map((row) => row.quantity.toString())).toEqual(['-1', '-1', '-1']);
    await expect(
      f.tenant((tx) =>
        ledger.postStockMovements(tx, {
          movements: [{ ...movement, quantity: 1, reason: 'TRANSFER' }],
        })
      )
    ).rejects.toMatchObject({ reason: 'INVALID' });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(4);
  });

  it.each(['supplier', 'location', 'branch', 'item'])(
    'refuses receipt against inactive %s',
    async (kind) => {
      const f = await fixture();
      await f.tenant(async (tx) => {
        if (kind === 'supplier')
          await tx.restaurantSupplier.update({
            where: { id: f.supplier.id },
            data: { isActive: false },
          });
        if (kind === 'location')
          await tx.restaurantStockLocation.update({
            where: { id: f.location.id },
            data: { isActive: false },
          });
        if (kind === 'branch')
          await tx.restaurantBranch.update({ where: { id: f.branch.id }, data: { active: false } });
        if (kind === 'item')
          await tx.restaurantStockItem.update({
            where: { id: f.item.id },
            data: { isActive: false },
          });
      });
      await expect(f.receive()).rejects.toThrow();
      expect(await f.tenant((tx) => tx.restaurantPurchaseReceipt.count())).toBe(0);
      expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(0);
    }
  );

  it('preserves the expiry of a lot already held at another location', async () => {
    const f = await fixture();
    const expiryDate = new Date('2027-01-01T00:00:00Z');
    await f.receive({ batch: { code: 'A', expiryDate } });
    await expect(
      f.receive(
        { batch: { code: 'A', expiryDate: new Date('2028-01-01T00:00:00Z') } },
        undefined,
        f.other.id
      )
    ).rejects.toThrow();
    await f.receive({ batch: { code: 'A' } }, undefined, f.other.id);
    const lot = await f.tenant((tx) => tx.restaurantStockBatch.findFirstOrThrow());
    expect(lot.expiryDate).toEqual(expiryDate);
    expect(await f.tenant((tx) => tx.restaurantPurchaseReceipt.count())).toBe(2);
  });
});
