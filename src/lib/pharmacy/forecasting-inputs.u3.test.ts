import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { loadForecastingInputs } from './forecasting-inputs';
import type { AllocationCandidate, BlockReason } from './inventory';
import { loadStockCandidatesForRead } from './stock-ledger';

vi.mock('./stock-ledger', () => ({ loadStockCandidatesForRead: vi.fn() }));

const at = new Date('2026-09-15T12:00:00Z');
const receivedAt = new Date('2026-09-14T08:00:00Z');
const scope = { organizationId: 'org-u3', branchId: 'branch-u3', medicineId: 'medicine-u3' };
const lot: AllocationCandidate = {
  organizationId: scope.organizationId,
  branchId: scope.branchId,
  inventoryLotId: 'lot-u3',
  stockLocationId: 'shelf-u3',
  batchState: 'ACTIVE',
  disposition: 'AVAILABLE',
  availableUnits: 7,
  receivedAt,
  expiresAt: new Date('2027-01-01T00:00:00Z'),
};

function purchaseLine(options: { ordered?: number; bonus?: number; accepted?: number[] } = {}) {
  return {
    id: 'purchase-line-u3',
    organizationId: scope.organizationId,
    medicineId: scope.medicineId,
    orderedCanonicalUnits: options.ordered ?? 7,
    bonusCanonicalUnits: options.bonus ?? 1,
    purchaseOrder: {
      id: 'purchase-u3',
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      expectedDeliveryAt: new Date('2026-09-17T08:00:00Z'),
    },
    goodsReceiptLines: (options.accepted ?? [2, 1]).map((acceptedCanonicalUnits) => ({
      acceptedCanonicalUnits,
    })),
  };
}

function transferLine(receivedUnits: number, dispatchedAt: Date | null) {
  return {
    id: 'transfer-line-u3',
    organizationId: scope.organizationId,
    sourceBranchId: 'source-u3',
    sourceLotId: 'source-lot-u3',
    sourceStockLocationId: 'source-shelf-u3',
    destinationStockLocationId: 'receiving-u3',
    quantityUnits: 10,
    receivedUnits,
    transfer: {
      id: 'transfer-u3',
      organizationId: scope.organizationId,
      fromBranchId: 'source-u3',
      toBranchId: scope.branchId,
      dispatchedAt,
    },
    sourceLot: {
      id: 'source-lot-u3',
      organizationId: scope.organizationId,
      branchId: 'source-u3',
      batch: {
        organizationId: scope.organizationId,
        medicineId: scope.medicineId,
        state: 'ACTIVE' as const,
        expiresAt: null,
      },
    },
  };
}

type History = {
  sales: { date: string; units: number; grossPaisa?: number }[];
  returns: { date: string; units: number; refundPaisa?: number }[];
  stockouts: { date: string }[];
};

function database({ sales = [], returns = [], stockouts = [] }: Partial<History> = {}) {
  // Only these read delegates are present. Transaction and write methods are unavailable.
  const reads = {
    pharmacyStockBalance: { findFirst: vi.fn().mockResolvedValue(null) },
    pharmacyPurchaseOrderLine: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyInterbranchTransferLine: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacySaleLine: { findMany: vi.fn().mockResolvedValue(sales) },
    pharmacySaleReturnLine: { findMany: vi.fn().mockResolvedValue(returns) },
    unfulfilledDemandEvent: { findMany: vi.fn().mockResolvedValue(stockouts) },
  };
  return { reads, db: reads as unknown as ScopedDb };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(at);
  vi.mocked(loadStockCandidatesForRead).mockReset().mockResolvedValue([lot]);
});

afterEach(() => vi.useRealTimers());

describe('loadForecastingInputs', () => {
  const yesterday = '2026-09-14';
  it.each<{ name: string; history: History }>([
    { name: 'no history', history: { sales: [], returns: [], stockouts: [] } },
    {
      name: 'one day of history',
      history: { sales: [{ date: yesterday, units: 2 }], returns: [], stockouts: [] },
    },
    {
      name: 'a stock-out before the current receipt',
      history: { sales: [], returns: [], stockouts: [{ date: '2026-09-13' }] },
    },
    {
      name: 'returns exceed sales and both totals are near the safe paisa limit',
      history: {
        sales: [{ date: yesterday, units: 2, grossPaisa: Number.MAX_SAFE_INTEGER - 3 }],
        returns: [{ date: yesterday, units: 3, refundPaisa: Number.MAX_SAFE_INTEGER - 1 }],
        stockouts: [],
      },
    },
  ])('keeps supply independent of demand history with $name', async ({ history }) => {
    const { db, reads } = database(history);
    const po = purchaseLine();
    reads.pharmacyPurchaseOrderLine.findMany.mockResolvedValue([po]);
    const result = await loadForecastingInputs(db, scope);

    expect(
      result.stock.map(({ inventoryLotId, availableUnits }) => [inventoryLotId, availableUnits])
    ).toEqual([['lot-u3', 7]]);
    expect(result.inbound).toEqual([
      {
        id: 'forecast-po:purchase-line-u3',
        confirmed: true,
        knownAt: at.toISOString(),
        arrivalAt: '2026-09-17T08:00:00.000Z',
        lot: {
          ...scope,
          inventoryLotId: 'forecast-po:purchase-line-u3',
          stockLocationId: 'forecast-po:purchase-line-u3',
          batchState: 'ACTIVE',
          disposition: 'AVAILABLE',
          expiresAt: null,
          availableUnits: 5,
        },
        evidence: {
          kind: 'PURCHASE_ORDER',
          purchaseOrderId: 'purchase-u3',
          purchaseOrderLineId: 'purchase-line-u3',
          orderedUnits: 8,
          postedAcceptedUnits: 3,
        },
      },
    ]);
    expect(result.constraints).toEqual({ budgetMinor: null, storageLimitUnits: null });
    expect(reads.pharmacySaleLine.findMany).not.toHaveBeenCalled();
    expect(reads.pharmacySaleReturnLine.findMany).not.toHaveBeenCalled();
    expect(reads.unfulfilledDemandEvent.findMany).not.toHaveBeenCalled();
  });

  it.each(['organizationId', 'branchId', 'medicineId'] as const)(
    'rejects an empty %s before any supply reads',
    async (field) => {
      const { db, reads } = database();
      await expect(loadForecastingInputs(db, { ...scope, [field]: '' })).rejects.toThrow(
        new RangeError('Forecasting supply scope is required')
      );
      expect(loadStockCandidatesForRead).not.toHaveBeenCalled();
      expect(reads.pharmacyStockBalance.findFirst).not.toHaveBeenCalled();
      expect(reads.pharmacyPurchaseOrderLine.findMany).not.toHaveBeenCalled();
      expect(reads.pharmacyInterbranchTransferLine.findMany).not.toHaveBeenCalled();
    }
  );

  it('keeps a recorded positive balance out of available supply when no candidates are eligible', async () => {
    const { db, reads } = database();
    vi.mocked(loadStockCandidatesForRead).mockResolvedValue([]);
    reads.pharmacyStockBalance.findFirst.mockResolvedValue({
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      onHandUnits: 9,
      lot: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        batch: { organizationId: scope.organizationId, medicineId: scope.medicineId },
      },
    });
    reads.pharmacyPurchaseOrderLine.findMany.mockResolvedValue([purchaseLine({ accepted: [] })]);

    const result = await loadForecastingInputs(db, scope);

    expect(result.inventorySource).toEqual({
      kind: 'OBSERVED_TRANSACTIONS',
      reference: 'pharmacy-supply:["org-u3","branch-u3","medicine-u3"]',
      asOf: at.toISOString(),
    });
    expect(result.stock).toEqual([]);
    expect(result.excludedStock).toEqual([]);
    expect(result.inbound.map(({ lot }) => lot.availableUnits)).toEqual([8]);
  });

  it.each<[string, Partial<AllocationCandidate>, BlockReason | 'UNKNOWN_EXPIRY']>([
    ['unreadable expiry', { expiresAt: new Date(Number.NaN) }, 'UNKNOWN_EXPIRY'],
    ['not yet received', { receivedAt: null }, 'UNRECEIVED'],
    ['returned to supplier', { disposition: 'RETURN_TO_SUPPLIER' }, 'RETURNED_TO_SUPPLIER'],
  ])('preserves the excluded lot and reason for %s', async (_case, fields, reason) => {
    const { db, reads } = database();
    const candidate = { ...lot, ...fields };
    vi.mocked(loadStockCandidatesForRead).mockResolvedValue([candidate]);

    const result = await loadForecastingInputs(db, scope);

    expect(result.stock).toEqual([]);
    expect(result.inbound).toEqual([]);
    expect(result.excludedStock).toEqual([
      { lot: { ...candidate, medicineId: scope.medicineId }, reason },
    ]);
    expect(reads.pharmacyStockBalance.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    { name: 'fully fulfilled', ordered: 7, bonus: 1, accepted: [5, 3], remaining: undefined },
    { name: 'over-fulfilled', ordered: 7, bonus: 1, accepted: [5, 4], remaining: undefined },
    {
      name: 'safe unit sum at the numeric boundary',
      ordered: Number.MAX_SAFE_INTEGER - 2,
      bonus: 2,
      accepted: [Number.MAX_SAFE_INTEGER - 5, 4],
      remaining: 1,
    },
  ])('reconciles purchase evidence when $name', async ({ remaining, ...options }) => {
    const { db, reads } = database();
    reads.pharmacyPurchaseOrderLine.findMany.mockResolvedValue([purchaseLine(options)]);
    const { inbound } = await loadForecastingInputs(db, scope);
    expect(inbound.map(({ lot }) => lot.availableUnits)).toEqual(
      remaining === undefined ? [] : [remaining]
    );
  });

  it.each([
    { ordered: Number.MAX_SAFE_INTEGER, bonus: 1, accepted: [], name: 'ordered plus bonus' },
    { ordered: 7, bonus: 1, accepted: [Number.MAX_SAFE_INTEGER, 1], name: 'accepted receipts' },
  ])('rejects unsafe unit totals in $name', async (options) => {
    const { db, reads } = database();
    reads.pharmacyPurchaseOrderLine.findMany.mockResolvedValue([purchaseLine(options)]);

    await expect(loadForecastingInputs(db, scope)).rejects.toThrow(
      new RangeError('Demand units and totals must be non-negative safe integers')
    );
  });

  it.each([
    { name: 'approved but undispatched', received: 0, dispatched: null, remaining: 10 },
    { name: 'partially received', received: 4, dispatched: receivedAt, remaining: 6 },
    { name: 'fully received', received: 10, dispatched: receivedAt, remaining: 0 },
  ])('reconciles transfer evidence when $name without inventing an ETA', async (row) => {
    const { db, reads } = database();
    const transfer = transferLine(row.received, row.dispatched);
    reads.pharmacyInterbranchTransferLine.findMany.mockResolvedValue([transfer]);

    const { inbound } = await loadForecastingInputs(db, scope);

    expect(inbound).toEqual(
      row.remaining === 0
        ? []
        : [
            {
              id: 'forecast-transfer:transfer-line-u3',
              confirmed: true,
              knownAt: at.toISOString(),
              arrivalAt: null,
              lot: {
                ...scope,
                inventoryLotId: 'forecast-transfer:transfer-line-u3',
                stockLocationId: 'receiving-u3',
                batchState: 'ACTIVE',
                disposition: 'AVAILABLE',
                expiresAt: null,
                availableUnits: row.remaining,
              },
              evidence: {
                kind: 'TRANSFER',
                transferId: 'transfer-u3',
                transferLineId: 'transfer-line-u3',
                sourceBranchId: 'source-u3',
                sourceLotId: 'source-lot-u3',
                sourceStockLocationId: 'source-shelf-u3',
                destinationStockLocationId: 'receiving-u3',
                dispatchedAt: row.dispatched?.toISOString() ?? null,
                quantityUnits: 10,
                receivedUnits: row.received,
              },
            },
          ]
    );
  });

  it('loads only the requested medicine in a 26,000-product catalog', async () => {
    const catalog = new Map(
      Array.from({ length: 26_000 }, (_, index) => [
        `medicine-u3-${index}`,
        { ...lot, inventoryLotId: `lot-u3-${index}`, availableUnits: index + 1 },
      ])
    );
    const request = { ...scope, medicineId: 'medicine-u3-25999' };
    const { db, reads } = database();
    vi.mocked(loadStockCandidatesForRead).mockImplementation(async (_db, _scope, medicineId) => {
      const candidate = catalog.get(medicineId);
      return candidate ? [candidate] : [];
    });

    const result = await loadForecastingInputs(db, request);

    expect(loadStockCandidatesForRead).toHaveBeenCalledExactlyOnceWith(
      db,
      request,
      request.medicineId
    );
    expect(result.stock).toEqual([
      {
        ...lot,
        inventoryLotId: 'lot-u3-25999',
        medicineId: request.medicineId,
        availableUnits: 26_000,
      },
    ]);
    expect(reads.pharmacyStockBalance.findFirst).not.toHaveBeenCalled();
    expect(reads.pharmacyPurchaseOrderLine.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: request.organizationId,
          medicineId: request.medicineId,
          purchaseOrder: expect.objectContaining({
            organizationId: request.organizationId,
            branchId: request.branchId,
          }),
        }),
        select: expect.objectContaining({
          goodsReceiptLines: expect.objectContaining({
            where: expect.objectContaining({
              organizationId: request.organizationId,
              branchId: request.branchId,
              medicineId: request.medicineId,
              goodsReceipt: expect.objectContaining({ status: 'POSTED' }),
            }),
          }),
        }),
      })
    );
    expect(reads.pharmacyInterbranchTransferLine.findMany).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: expect.objectContaining({
          organizationId: request.organizationId,
          transfer: expect.objectContaining({ toBranchId: request.branchId }),
          sourceLot: expect.objectContaining({
            batch: { organizationId: request.organizationId, medicineId: request.medicineId },
          }),
        }),
      })
    );
  });

  it('does not mutate the scope or any supply rows it reconciles', async () => {
    const request = { ...scope };
    const candidates = [
      { ...lot },
      { ...lot, inventoryLotId: 'lot-excluded-u3', receivedAt: null },
    ];
    const purchases = [purchaseLine()];
    const transfers = [transferLine(2, receivedAt)];
    const inputs = { request, candidates, purchases, transfers };
    const before = structuredClone(inputs);
    const { db, reads } = database();
    vi.mocked(loadStockCandidatesForRead).mockResolvedValue(candidates);
    reads.pharmacyPurchaseOrderLine.findMany.mockResolvedValue(purchases);
    reads.pharmacyInterbranchTransferLine.findMany.mockResolvedValue(transfers);

    const result = await loadForecastingInputs(db, request);

    expect(inputs).toEqual(before);
    expect(result.scope).not.toBe(request);
    expect(result.stock[0]).not.toBe(candidates[0]);
    expect(result.excludedStock[0]?.lot).not.toBe(candidates[1]);
  });
});
