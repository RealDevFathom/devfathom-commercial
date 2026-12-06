import { describe, expect, it } from 'vitest';
import { z } from 'zod';

import { restaurantPurchasingRouter } from './restaurant-purchasing';

describe('purchasing posting input', () => {
  it.each([
    [
      'receivePurchaseOrder',
      {
        purchaseOrderId: 'order',
        lines: [{ purchaseOrderLineId: 'line', receivedQuantity: '1' }],
      },
    ],
    [
      'createSupplierReturn',
      {
        locationId: 'store',
        lines: [{ stockItemId: 'stock', quantity: '1' }],
      },
    ],
  ] as const)('requires an explicit idempotency key for %s', (operation, input) => {
    const schema = restaurantPurchasingRouter._def.procedures[operation]._def.inputs[0];
    expect(schema).toBeInstanceOf(z.ZodObject);
    const parser = schema as z.ZodObject;
    expect(parser.safeParse(input).success).toBe(false);
    expect(parser.safeParse({ ...input, idempotencyKey: 'delivery' }).success).toBe(true);
  });
});
