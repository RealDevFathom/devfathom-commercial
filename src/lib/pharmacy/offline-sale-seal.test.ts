import { describe, expect, it } from 'vitest';

import {
  chainRefusal,
  offlineSaleSealMessage,
  sealLineTotalsValid,
  sealOperatorOf,
  verifyLocalChain,
  type SealableSale,
} from './offline-sale-seal';

const scope = { organizationId: 'business-a', branchId: 'branch-a', deviceId: 'counter-a' };
const line = {
  medicineId: 'medicine-a',
  presentationId: 'presentation-a',
  packLevelId: 'pack-a',
  saleUnit: 'UNIT',
  quantity: 2,
  canonicalUnitsPerSaleUnit: 1,
  inventoryLotId: 'lot-a',
  stockLocationId: 'shelf-a',
};
const rules = { kind: 'RULES', version: 3, payloadHash: 'a'.repeat(64) };
const prices = { kind: 'PRICES', version: 4, payloadHash: 'b'.repeat(64) };
const receipt = {
  leaseId: 'lease-a',
  receiptNumber: 7,
  originalSaleAt: '2026-11-01T09:10:11.123Z',
};
const sale: SealableSale = {
  sequence: 1,
  idempotencyKey: 'sale-a',
  action: 'CASH_OTC_SALE',
  leasedReceipt: receipt,
  snapshots: [
    { envelope: rules, payload: { operator: { userId: 'cashier-a' } } },
    { envelope: prices },
  ],
  lines: [line, { ...line, inventoryLotId: 'lot-b' }],
  amountMinor: 315,
  cashReceivedMinor: 400,
};
const seal = { previousHash: null, lineTotalsMinor: [125, 190] };

describe('offline sale seal message', () => {
  it('binds the scope and ordered sale values to the versioned message', () => {
    const message = offlineSaleSealMessage(scope, sale, seal, sealOperatorOf(sale));
    const domain = 'pharmacy-offline-sale-seal:v1\n';
    expect(message.startsWith(domain)).toBe(true);
    expect(JSON.parse(message.slice(domain.length))).toEqual({
      ...scope,
      sale: {
        sequence: 1,
        idempotencyKey: 'sale-a',
        action: 'CASH_OTC_SALE',
        leaseId: 'lease-a',
        receiptNumber: 7,
        soldAt: '2026-11-01T09:10:11.123Z',
        operatorUserId: 'cashier-a',
        snapshots: [rules, prices],
        lines: [
          { ...line, lineTotalMinor: 125 },
          { ...line, inventoryLotId: 'lot-b', lineTotalMinor: 190 },
        ],
        amountMinor: 315,
        cashReceivedMinor: 400,
        manualCapture: null,
        previousHash: null,
      },
    });
  });

  it.each(['organizationId', 'branchId', 'deviceId'] as const)('binds %s independently', (key) => {
    expect(
      offlineSaleSealMessage({ ...scope, [key]: 'elsewhere' }, sale, seal, 'cashier-a')
    ).not.toBe(offlineSaleSealMessage(scope, sale, seal, 'cashier-a'));
  });

  it('uses snapshot references consistently whether cached payloads are attached or not', () => {
    const archived = { ...sale, snapshots: sale.snapshots.map(({ envelope }) => ({ envelope })) };
    expect(offlineSaleSealMessage(scope, archived, seal, 'cashier-a')).toBe(
      offlineSaleSealMessage(scope, sale, seal, 'cashier-a')
    );
  });

  it('keeps a zero amount distinct from an unprovided value and preserves manual capture', () => {
    const manualCapture = { reference: 'synthetic-receipt' };
    const message = offlineSaleSealMessage(
      scope,
      {
        ...sale,
        amountMinor: 0,
        cashReceivedMinor: 0,
        manualCapture,
        leasedReceipt: { ...receipt, receiptNumber: null },
      },
      { previousHash: 'c'.repeat(64), lineTotalsMinor: [0] },
      null
    );
    expect(JSON.parse(message.split('\n')[1]!).sale).toMatchObject({
      amountMinor: 0,
      cashReceivedMinor: 0,
      receiptNumber: null,
      operatorUserId: null,
      previousHash: 'c'.repeat(64),
      manualCapture,
      lines: [{ lineTotalMinor: 0 }, { lineTotalMinor: null }],
    });
    const absentCash = offlineSaleSealMessage(
      scope,
      { ...sale, cashReceivedMinor: undefined },
      seal,
      null
    );
    expect(JSON.parse(absentCash.split('\n')[1]!).sale.cashReceivedMinor).toBeNull();
  });
});

describe('seal operator', () => {
  it('uses the RULES operator, not one on a price list', () => {
    expect(
      sealOperatorOf({
        snapshots: [
          { envelope: prices, payload: { operator: { userId: 'price-user' } } },
          ...sale.snapshots,
        ],
      })
    ).toBe('cashier-a');
    expect(sealOperatorOf({ snapshots: [{ envelope: prices }] })).toBeNull();
    expect(sealOperatorOf({ snapshots: [] })).toBeNull();
  });

  it.each([
    undefined,
    null,
    'rules',
    {},
    { operator: 'cashier' },
    { operator: {} },
    { operator: { userId: '' } },
    { operator: { userId: 1 } },
  ])('returns no operator for an incomplete rules payload (%j)', (payload) => {
    expect(sealOperatorOf({ snapshots: [{ envelope: rules, payload }] })).toBeNull();
  });
});

describe('seal line totals', () => {
  const max = Number.MAX_SAFE_INTEGER;
  it.each([
    { label: 'ordinary sum', totals: [125, 190], amount: 315 },
    { label: 'zero', totals: [0], amount: 0 },
    { label: 'empty sum', totals: [], amount: 0 },
    { label: 'maximum safe sum', totals: [max - 1, 1], amount: max },
  ])('accepts $label exactly', ({ totals, amount }) => {
    expect(
      sealLineTotalsValid({ lines: totals.map(() => line), amountMinor: amount }, totals)
    ).toBe(true);
  });

  it.each([
    { label: 'missing total', count: 2, totals: [315], amount: 315 },
    { label: 'extra total', count: 0, totals: [0], amount: 0 },
    { label: 'negative total', count: 1, totals: [-1], amount: -1 },
    { label: 'fractional total', count: 1, totals: [1.5], amount: 1.5 },
    { label: 'unsafe integer', count: 1, totals: [max + 1], amount: max + 1 },
    { label: 'infinity', count: 1, totals: [Infinity], amount: Infinity },
    { label: 'NaN', count: 1, totals: [NaN], amount: 0 },
    { label: 'one minor unit discrepancy', count: 2, totals: [125, 190], amount: 314 },
    { label: 'nonzero empty sum', count: 0, totals: [], amount: 1 },
  ])('refuses $label', ({ count, totals, amount }) => {
    const lines = Array.from({ length: count }, () => line);
    expect(sealLineTotalsValid({ lines, amountMinor: amount }, totals)).toBe(false);
  });
});

describe('offline sale chain', () => {
  const first = { sequence: 1, previousHash: null, hash: 'hash-one' };
  const second = { sequence: 2, previousHash: first.hash, hash: 'hash-two' };
  const legacy = { sequence: 1, hash: null };

  it('accepts genesis, valid continuation, and restart after a legacy entry', () => {
    expect(chainRefusal(first, null)).toBeNull();
    expect(chainRefusal(second, first)).toBeNull();
    expect(chainRefusal({ ...second, previousHash: null }, legacy)).toBeNull();
    expect(
      chainRefusal(
        { sequence: Number.MAX_SAFE_INTEGER, previousHash: second.hash },
        { hash: second.hash, sequence: Number.MAX_SAFE_INTEGER - 1 }
      )
    ).toBeNull();
  });

  it.each([-1, 0, 2])('refuses an unanchored start at sequence %i', (sequence) => {
    expect(chainRefusal({ ...first, sequence }, null)).toBe('gap');
  });

  it('distinguishes gaps, repeated or reversed sequence numbers, and wrong hashes', () => {
    expect(chainRefusal({ ...first, previousHash: 'nonexistent' }, null)).toBe('gap');
    expect(chainRefusal({ ...second, sequence: 3 }, first)).toBe('gap');
    expect(chainRefusal(first, first)).toBe('reordered');
    expect(chainRefusal(first, second)).toBe('reordered');
    expect(chainRefusal(second, legacy)).toBe('edited');
    expect(chainRefusal({ ...second, previousHash: null }, first)).toBe('edited');
    expect(chainRefusal({ ...second, previousHash: '' }, first)).toBe('edited');
  });

  it('accepts empty, complete and resumed local queues', () => {
    expect(verifyLocalChain([])).toEqual({ ok: true });
    expect(verifyLocalChain([first, second])).toEqual({ ok: true });
    expect(verifyLocalChain([second], first)).toEqual({ ok: true });
  });

  it('reports the first invalid sequence in queue order', () => {
    expect(verifyLocalChain([first, { ...second, sequence: 3 }])).toEqual({
      ok: false,
      at: 3,
      reason: 'gap',
    });
    expect(verifyLocalChain([first, { ...second, previousHash: 'different' }, first])).toEqual({
      ok: false,
      at: 2,
      reason: 'edited',
    });
    expect(verifyLocalChain([first, second, first])).toEqual({
      ok: false,
      at: 1,
      reason: 'reordered',
    });
  });
});
