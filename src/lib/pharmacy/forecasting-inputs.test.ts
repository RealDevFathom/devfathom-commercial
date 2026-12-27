import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { loadForecastingInputs } from './forecasting-inputs';
import type { AllocationCandidate } from './inventory';
import { loadStockCandidatesForRead } from './stock-ledger';

vi.mock('./stock-ledger', () => ({ loadStockCandidatesForRead: vi.fn() }));

const scope = { organizationId: 'test-business', branchId: 'test-branch', medicineId: 'test-item' };
const { organizationId, branchId, medicineId } = scope;
const asOf = '2027-01-01T00:00:00.000Z';
const later = new Date('2027-01-05T12:34:56.789Z');
const maximum = Number.MAX_SAFE_INTEGER;

function stock(overrides: Partial<AllocationCandidate> = {}): AllocationCandidate {
  return {
    organizationId,
    branchId,
    inventoryLotId: 'stock-lot',
    stockLocationId: 'shelf',
    batchState: 'ACTIVE',
    disposition: 'AVAILABLE',
    availableUnits: 5,
    receivedAt: new Date(asOf),
    expiresAt: later,
    ...overrides,
  };
}
const emptyBalance = {
  organizationId,
  branchId,
  onHandUnits: 0,
  lot: { organizationId, branchId, batch: { organizationId, medicineId } },
};
const purchase = {
  id: 'purchase-line',
  organizationId,
  medicineId,
  orderedCanonicalUnits: 10,
  bonusCanonicalUnits: 2,
  purchaseOrder: {
    id: 'purchase',
    organizationId,
    branchId,
    expectedDeliveryAt: later as Date | null,
  },
  goodsReceiptLines: [{ acceptedCanonicalUnits: 3 }, { acceptedCanonicalUnits: 4 }],
};
const transfer = {
  id: 'transfer-line',
  organizationId,
  sourceBranchId: 'source-branch',
  sourceLotId: 'source-lot',
  sourceStockLocationId: 'source-shelf',
  destinationStockLocationId: 'destination-shelf',
  quantityUnits: 11,
  receivedUnits: 2,
  transfer: {
    id: 'transfer',
    organizationId,
    fromBranchId: 'source-branch',
    toBranchId: branchId,
    dispatchedAt: new Date('2026-12-31T00:00:00Z') as Date | null,
  },
  sourceLot: {
    id: 'source-lot',
    organizationId,
    branchId: 'source-branch',
    batch: { organizationId, medicineId, state: 'QUARANTINED', expiresAt: later },
  },
};

function fixture(candidates = [stock()]) {
  vi.mocked(loadStockCandidatesForRead).mockResolvedValue(candidates);
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(asOf));
  const balance = vi.fn<() => Promise<typeof emptyBalance | null>>().mockResolvedValue(null);
  const purchases = vi.fn<() => Promise<(typeof purchase)[]>>().mockResolvedValue([]);
  const transfers = vi.fn<() => Promise<(typeof transfer)[]>>().mockResolvedValue([]);
  const db = {
    pharmacyStockBalance: { findFirst: balance },
    pharmacyPurchaseOrderLine: { findMany: purchases },
    pharmacyInterbranchTransferLine: { findMany: transfers },
  } as unknown as ScopedDb;
  return { db, balance, purchases, transfers };
}

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

describe('loadForecastingInputs', () => {
  it('reconciles stock, posted accepted units, bonuses and partially received transfers', async () => {
    const { db, balance, purchases, transfers } = fixture();
    purchases.mockResolvedValue([purchase]);
    transfers.mockResolvedValue([transfer]);
    const result = await loadForecastingInputs(db, scope);

    expect(loadStockCandidatesForRead).toHaveBeenCalledWith(db, scope, medicineId);
    expect(balance).not.toHaveBeenCalled();
    expect(result.scope).toEqual(scope);
    expect(result.inventorySource).toEqual({
      kind: 'OBSERVED_TRANSACTIONS',
      reference: 'pharmacy-supply:["test-business","test-branch","test-item"]',
      asOf,
    });
    expect(result.stock).toEqual([{ ...stock(), medicineId }]);
    expect(result.excludedStock).toEqual([]);
    expect(result.constraints).toEqual({ budgetMinor: null, storageLimitUnits: null });
    expect(result.inbound).toEqual([
      {
        id: 'forecast-po:purchase-line',
        confirmed: true,
        knownAt: asOf,
        arrivalAt: later.toISOString(),
        lot: {
          ...scope,
          inventoryLotId: 'forecast-po:purchase-line',
          stockLocationId: 'forecast-po:purchase-line',
          availableUnits: 5,
          batchState: 'ACTIVE',
          disposition: 'AVAILABLE',
          expiresAt: null,
        },
        evidence: {
          kind: 'PURCHASE_ORDER',
          purchaseOrderId: 'purchase',
          purchaseOrderLineId: 'purchase-line',
          orderedUnits: 12,
          postedAcceptedUnits: 7,
        },
      },
      {
        id: 'forecast-transfer:transfer-line',
        confirmed: true,
        knownAt: asOf,
        arrivalAt: null,
        lot: {
          ...scope,
          inventoryLotId: 'forecast-transfer:transfer-line',
          stockLocationId: 'destination-shelf',
          availableUnits: 9,
          batchState: 'QUARANTINED',
          disposition: 'AVAILABLE',
          expiresAt: later,
        },
        evidence: {
          kind: 'TRANSFER',
          transferId: 'transfer',
          transferLineId: 'transfer-line',
          sourceBranchId: 'source-branch',
          sourceLotId: 'source-lot',
          sourceStockLocationId: 'source-shelf',
          destinationStockLocationId: 'destination-shelf',
          dispatchedAt: '2026-12-31T00:00:00.000Z',
          quantityUnits: 11,
          receivedUnits: 2,
        },
      },
    ]);
    expect(purchases).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          medicineId,
          purchaseOrder: {
            organizationId,
            branchId,
            status: { in: ['APPROVED', 'SENT', 'RECEIVING'] },
          },
        },
        select: expect.objectContaining({
          goodsReceiptLines: {
            where: { ...scope, goodsReceipt: { organizationId, branchId, status: 'POSTED' } },
            select: { acceptedCanonicalUnits: true },
          },
        }),
      })
    );
    expect(transfers).toHaveBeenCalledWith(
      expect.objectContaining({
        where: {
          NOT: { warehouseReservation: { is: { state: 'CANCELLED' } } },
          organizationId,
          transfer: {
            organizationId,
            toBranchId: branchId,
            status: { in: ['APPROVED', 'DISPATCHED', 'PARTIALLY_RECEIVED'] },
          },
          sourceLot: { organizationId, batch: { organizationId, medicineId } },
        },
      })
    );
  });

  it.each<[string, Partial<AllocationCandidate>, string | null]>([
    ['unrecorded expiry', { expiresAt: null }, null],
    ['exact expiry', { expiresAt: new Date(asOf) }, 'EXPIRED'],
    ['one ms before expiry', { expiresAt: new Date(Date.parse(asOf) + 1) }, null],
    ['unreadable expiry', { expiresAt: new Date(NaN) }, 'UNKNOWN_EXPIRY'],
    ['not received', { receivedAt: null }, 'UNRECEIVED'],
    ['one ms before receipt', { receivedAt: new Date(Date.parse(asOf) + 1) }, 'UNRECEIVED'],
    ['recalled batch', { batchState: 'RECALLED' }, 'RECALLED'],
    ['quarantined batch', { batchState: 'QUARANTINED' }, 'QUARANTINED'],
    ['quarantine bucket', { disposition: 'QUARANTINE' }, 'QUARANTINED'],
    ['damaged bucket', { disposition: 'DAMAGED' }, 'DAMAGED'],
    ['destroyed bucket', { disposition: 'DESTROYED' }, 'DESTROYED'],
    ['in-transit bucket', { disposition: 'IN_TRANSIT' }, 'IN_TRANSIT'],
    ['returned bucket', { disposition: 'RETURN_TO_SUPPLIER' }, 'RETURNED_TO_SUPPLIER'],
    ['zero units', { availableUnits: 0 }, 'EMPTY'],
    ['negative units', { availableUnits: -1 }, 'EMPTY'],
    ['fractional units', { availableUnits: 0.5 }, 'EMPTY'],
    ['maximum safe integer units', { availableUnits: maximum }, null],
    ['unsafe integer units', { availableUnits: maximum + 1 }, 'EMPTY'],
  ])('classifies %s', async (_label, overrides, reason) => {
    const candidate = stock(overrides);
    const { db } = fixture([candidate]);
    const result = await loadForecastingInputs(db, scope);
    const lot = { ...candidate, medicineId };
    expect(result.stock).toEqual(reason === null ? [lot] : []);
    expect(result.excludedStock).toEqual(reason === null ? [] : [{ lot, reason }]);
  });

  it.each(Object.keys(scope) as (keyof typeof scope)[])(
    'refuses a blank %s before any read',
    async (key) => {
      const { db } = fixture();
      await expect(loadForecastingInputs(db, { ...scope, [key]: '  ' })).rejects.toThrow(
        new RangeError('Forecasting supply scope is required')
      );
      expect(loadStockCandidatesForRead).not.toHaveBeenCalled();
    }
  );

  it('distinguishes absent stock evidence from a matching observed zero', async () => {
    const { db, balance, purchases, transfers } = fixture([]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
      new RangeError('Stock evidence is unavailable for forecasting supply scope')
    );
    expect(purchases).not.toHaveBeenCalled();
    expect(transfers).not.toHaveBeenCalled();
    balance.mockResolvedValue(emptyBalance);
    expect(await loadForecastingInputs(db, scope)).toMatchObject({
      inventorySource: { kind: 'OBSERVED_TRANSACTIONS' },
      stock: [],
      excludedStock: [],
      inbound: [],
    });
    expect(balance).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: {
          organizationId,
          branchId,
          lot: { organizationId, branchId, batch: { organizationId, medicineId } },
        },
      })
    );
  });

  it.each([
    ['balance business', { ...emptyBalance, organizationId: 'other' }],
    ['balance branch', { ...emptyBalance, branchId: 'other' }],
    ['lot business', { ...emptyBalance, lot: { ...emptyBalance.lot, organizationId: 'other' } }],
    ['lot branch', { ...emptyBalance, lot: { ...emptyBalance.lot, branchId: 'other' } }],
    [
      'batch business',
      {
        ...emptyBalance,
        lot: { ...emptyBalance.lot, batch: { organizationId: 'other', medicineId } },
      },
    ],
    [
      'batch medicine',
      {
        ...emptyBalance,
        lot: { ...emptyBalance.lot, batch: { organizationId, medicineId: 'other' } },
      },
    ],
  ] as const)('refuses a matching balance read with the wrong %s', async (_label, row) => {
    const { db, balance } = fixture([]);
    balance.mockResolvedValue(row);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
      new RangeError('Stock balance scope does not match forecasting supply scope')
    );
  });

  it.each([stock({ branchId: 'other' }), stock({ organizationId: 'other' })])(
    'refuses a candidate outside the requested business or branch (%j)',
    async (candidate) => {
      const { db } = fixture([candidate]);
      await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
        new RangeError('Stock scope does not match forecasting supply scope')
      );
    }
  );

  it.each([
    ['line business', { ...purchase, organizationId: 'other' }],
    ['line medicine', { ...purchase, medicineId: 'other' }],
    [
      'order business',
      { ...purchase, purchaseOrder: { ...purchase.purchaseOrder, organizationId: 'other' } },
    ],
    [
      'order branch',
      { ...purchase, purchaseOrder: { ...purchase.purchaseOrder, branchId: 'other' } },
    ],
  ] as const)('refuses a purchase with the wrong %s', async (_label, row) => {
    const { db, purchases } = fixture();
    purchases.mockResolvedValue([row]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
      new RangeError('Purchase scope does not match forecasting supply scope')
    );
  });

  it.each([
    ['line business', { ...transfer, organizationId: 'other' }],
    [
      'transfer business',
      { ...transfer, transfer: { ...transfer.transfer, organizationId: 'other' } },
    ],
    [
      'transfer destination',
      { ...transfer, transfer: { ...transfer.transfer, toBranchId: 'other' } },
    ],
    ['transfer origin', { ...transfer, transfer: { ...transfer.transfer, fromBranchId: 'other' } }],
    [
      'lot business',
      { ...transfer, sourceLot: { ...transfer.sourceLot, organizationId: 'other' } },
    ],
    ['lot branch', { ...transfer, sourceLot: { ...transfer.sourceLot, branchId: 'other' } }],
    ['lot id', { ...transfer, sourceLot: { ...transfer.sourceLot, id: 'other' } }],
    [
      'batch business',
      {
        ...transfer,
        sourceLot: {
          ...transfer.sourceLot,
          batch: { ...transfer.sourceLot.batch, organizationId: 'other' },
        },
      },
    ],
    [
      'batch medicine',
      {
        ...transfer,
        sourceLot: {
          ...transfer.sourceLot,
          batch: { ...transfer.sourceLot.batch, medicineId: 'other' },
        },
      },
    ],
  ] as const)('refuses a transfer with the wrong %s', async (_label, row) => {
    const { db, transfers } = fixture();
    transfers.mockResolvedValue([row]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
      new RangeError('Transfer scope does not match forecasting supply scope')
    );
  });

  it.each([0, 12, 13])(
    'omits zero, exactly fulfilled and overfulfilled inbound (%i)',
    async (received) => {
      const { db, purchases, transfers } = fixture();
      purchases.mockResolvedValue([
        {
          ...purchase,
          orderedCanonicalUnits: received ? 10 : 0,
          bonusCanonicalUnits: received ? 2 : 0,
          goodsReceiptLines: [{ acceptedCanonicalUnits: received }],
        },
      ]);
      transfers.mockResolvedValue([
        { ...transfer, quantityUnits: received ? 12 : 0, receivedUnits: received },
      ]);
      expect((await loadForecastingInputs(db, scope)).inbound).toEqual([]);
    }
  );

  it('keeps maximum safe units exact and does not infer missing dates', async () => {
    const { db, purchases, transfers } = fixture();
    purchases.mockResolvedValue([
      {
        ...purchase,
        orderedCanonicalUnits: maximum - 1,
        bonusCanonicalUnits: 1,
        goodsReceiptLines: [],
        purchaseOrder: { ...purchase.purchaseOrder, expectedDeliveryAt: null },
      },
    ]);
    transfers.mockResolvedValue([
      {
        ...transfer,
        quantityUnits: maximum,
        receivedUnits: 0,
        transfer: { ...transfer.transfer, dispatchedAt: null },
      },
    ]);
    expect((await loadForecastingInputs(db, scope)).inbound).toMatchObject([
      {
        arrivalAt: null,
        lot: { availableUnits: maximum },
        evidence: { orderedUnits: maximum, postedAcceptedUnits: 0 },
      },
      { arrivalAt: null, lot: { availableUnits: maximum }, evidence: { dispatchedAt: null } },
    ]);
  });

  it.each([-1, 0.5, maximum + 1, NaN, Infinity])(
    'refuses invalid quantities (%s) at every numeric read boundary',
    async (units) => {
      const error = new RangeError('Demand units and totals must be non-negative safe integers');
      const { db, balance, purchases, transfers } = fixture([]);
      balance.mockResolvedValue({ ...emptyBalance, onHandUnits: units });
      await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
      balance.mockResolvedValue(emptyBalance);
      for (const row of [
        { ...purchase, orderedCanonicalUnits: units },
        { ...purchase, bonusCanonicalUnits: units },
        { ...purchase, goodsReceiptLines: [{ acceptedCanonicalUnits: units }] },
      ]) {
        purchases.mockResolvedValue([row]);
        await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
      }
      purchases.mockResolvedValue([]);
      for (const row of [
        { ...transfer, quantityUnits: units },
        { ...transfer, receivedUnits: units },
      ]) {
        transfers.mockResolvedValue([row]);
        await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
      }
    }
  );

  it('refuses exact integer operands whose sum exceeds the safe range', async () => {
    const { db, purchases, transfers } = fixture();
    const error = new RangeError('Demand units and totals must be non-negative safe integers');
    purchases.mockResolvedValue([
      { ...purchase, orderedCanonicalUnits: maximum, bonusCanonicalUnits: 1 },
    ]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
    purchases.mockResolvedValue([
      {
        ...purchase,
        goodsReceiptLines: [{ acceptedCanonicalUnits: maximum }, { acceptedCanonicalUnits: 1 }],
      },
    ]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
    purchases.mockResolvedValue([]);
    transfers.mockResolvedValue([{ ...transfer, quantityUnits: maximum, receivedUnits: 1 }]);
    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(error);
  });
});
