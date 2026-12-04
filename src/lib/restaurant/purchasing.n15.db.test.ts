// @vitest-environment node
import { randomBytes, randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';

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

  it('replays a keyless console retry and accepts separately identified identical deliveries', async () => {
    const f = await fixture();
    const receive = (key?: string) =>
      f.tenant((tx) =>
        purchasing.receivePurchaseOrder(tx, {
          purchaseOrderId: f.order.id,
          deduplicateByPayload: true,
          actor: { idempotencyKey: key },
          lines: [{ purchaseOrderLineId: f.order.lines[0]!.id, receivedQuantity: 1 }],
        })
      );
    const first = await receive();
    expect(await receive()).toMatchObject({ receiptId: first.receiptId, replayed: true });
    expect((await receive('next-delivery')).receiptId).not.toBe(first.receiptId);
    const postReturn = () =>
      f.tenant((tx) =>
        purchasing.createSupplierReturn(tx, {
          locationId: f.location.id,
          deduplicateByPayload: true,
          lines: [{ stockItemId: f.item.id, quantity: 1 }],
        })
      );
    const returned = await postReturn();
    expect(await postReturn()).toMatchObject({ movements: returned.movements, replayed: true });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(3);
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

  it('distinguishes different deliveries and returns under the same client key', async () => {
    const f = await fixture();
    const first = await f.receive({}, 'post');
    const second = await f.receive({ receivedQuantity: 2 }, 'post');
    expect(second.receiptId).not.toBe(first.receiptId);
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
    expect((await postReturn('2')).movements[0]!.id).not.toBe(returned.movements[0]!.id);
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

  it('rejects consumption that would persist as zero', async () => {
    const f = await fixture();
    await expect(
      f.tenant((tx) =>
        ledger.postStockMovements(tx, {
          movements: [
            {
              stockItemId: f.item.id,
              locationId: f.location.id,
              quantity: '-0.000001',
              unitId: f.scoop.id,
              reason: 'RECIPE_CONSUMPTION',
            },
          ],
        })
      )
    ).rejects.toMatchObject({ reason: 'INVALID' });
    expect(await f.tenant((tx) => tx.restaurantStockMovement.count())).toBe(0);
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
