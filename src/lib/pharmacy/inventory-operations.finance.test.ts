/**
 * DEV-131 — stock operations journal their own value movement.
 *
 * An approved count variance, a dispatched transfer and a received transfer
 * each change stock; each must post its FIN-01 entry in the same transaction,
 * through the same database client, or GL inventory drifts from the stock
 * ledger. The adapters themselves are proved against a real database in
 * `finance-postings.db.test.ts`; this file proves the operations call them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const finance = vi.hoisted(() => ({
  postCountAdjustmentEntry: vi.fn(),
  postInterbranchTransferEntry: vi.fn(),
  postInterbranchTransferReceiptEntry: vi.fn(),
}));
vi.mock('./finance-postings', () => finance);

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  approveCount,
  dispatchTransfer,
  receiveTransferLine,
  receiveTransferWithVariance,
} from './inventory-operations';

const scope = { organizationId: 'org_a', branchId: 'branch_a', actorId: 'user_a' };
const APPROVED_AT = new Date('2026-11-01T10:00:00.000Z');
const DISPATCHED_AT = new Date('2026-11-01T11:00:00.000Z');
const RECEIVED_AT = new Date('2026-11-02T09:00:00.000Z');

beforeEach(() => {
  for (const adapter of Object.values(finance)) adapter.mockReset().mockResolvedValue(null);
});

describe('approveCount journals each variance', () => {
  function countDb() {
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      pharmacyInventoryCount: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'count_1',
          status: 'OPEN',
          createdById: 'user_counter',
          lines: [
            {
              id: 'line_short',
              inventoryLotId: 'lot_1',
              stockLocationId: 'loc_1',
              varianceUnits: -5,
              countedSealedPacks: 2,
              countedLooseUnits: 5,
              expectedSealedPacks: 3,
              expectedLooseUnits: 0,
            },
            {
              id: 'line_exact',
              inventoryLotId: 'lot_2',
              stockLocationId: 'loc_1',
              varianceUnits: 0,
              countedSealedPacks: 1,
              countedLooseUnits: 0,
              expectedSealedPacks: 1,
              expectedLooseUnits: 0,
            },
            {
              id: 'line_over',
              inventoryLotId: 'lot_3',
              stockLocationId: 'loc_1',
              varianceUnits: 4,
              countedSealedPacks: 3,
              countedLooseUnits: 4,
              expectedSealedPacks: 3,
              expectedLooseUnits: 0,
            },
          ],
        }),
        update: vi
          .fn()
          .mockResolvedValue({ id: 'count_1', status: 'APPROVED', approvedAt: APPROVED_AT }),
      },
      pharmacyStockMovement: { create: vi.fn().mockResolvedValue({ id: 'movement' }) },
      // DEV-1070: none of the counted lots belongs to a recalled batch.
      pharmacyInventoryLot: { findFirst: vi.fn().mockResolvedValue(null) },
    };
    return db;
  }

  it('posts one entry per non-zero variance line, after the count is APPROVED', async () => {
    const db = countDb();
    await approveCount(db as unknown as ScopedDb, scope, 'count_1', 'approve', 'Shelf recount');

    expect(finance.postCountAdjustmentEntry.mock.calls).toEqual([
      [db, scope, { countLineId: 'line_short', at: APPROVED_AT }],
      [db, scope, { countLineId: 'line_over', at: APPROVED_AT }],
    ]);
    // DEV-1070: only the line that adds units is checked for a recalled batch.
    expect(db.pharmacyInventoryLot.findFirst).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: 'org_a',
        branchId: 'branch_a',
        id: { in: ['lot_3'] },
        batch: { state: 'RECALLED' },
      },
      select: { id: true },
    });
    // The adapter refuses a count that is not APPROVED, so it runs after the write.
    expect(finance.postCountAdjustmentEntry.mock.invocationCallOrder[0]).toBeGreaterThan(
      db.pharmacyInventoryCount.update.mock.invocationCallOrder[0]!
    );
  });

  it('fails the approval when a variance cannot be journalled', async () => {
    finance.postCountAdjustmentEntry.mockRejectedValue(new Error('UNBALANCED'));
    await expect(
      approveCount(countDb() as unknown as ScopedDb, scope, 'count_1', 'approve', 'Shelf recount')
    ).rejects.toThrow('UNBALANCED');
  });
});

describe('inter-branch transfers journal dispatch and receipt', () => {
  const transferLine = {
    id: 'tline_1',
    sourceLotId: 'lot_src',
    sourceStockLocationId: 'loc_src',
    destinationStockLocationId: 'loc_dest',
    quantityUnits: 20,
    receivedUnits: 0,
  };

  it('moves every dispatched line into transit in the same transaction', async () => {
    const db = {
      // DEV-957: no counter holds units of this lot (the device-quota read finds none).
      $queryRaw: vi.fn(async (query: { sql?: string }) =>
        query?.sql?.includes('"counterName"')
          ? []
          : [
              {
                onHandUnits: 40,
                sealedPacks: 4,
                looseUnits: 0,
                unitsPerPack: 10,
                state: 'ACTIVE',
                expiresAt: new Date('2099-01-01T00:00:00.000Z'),
              },
            ]
      ),
      pharmacyInterbranchTransfer: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'transfer_1',
          status: 'APPROVED',
          lines: [transferLine, { ...transferLine, id: 'tline_2' }],
        }),
        update: vi.fn().mockResolvedValue({
          id: 'transfer_1',
          status: 'DISPATCHED',
          dispatchedAt: DISPATCHED_AT,
        }),
      },
      pharmacyStockBalance: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ onHandUnits: 1100, sealedPacks: 100, looseUnits: 100 }),
      },
      pharmacyStockMovement: { create: vi.fn().mockResolvedValue({ id: 'movement' }) },
    };

    await dispatchTransfer(db as unknown as ScopedDb, scope, 'transfer_1', 'dispatch');

    expect(finance.postInterbranchTransferEntry.mock.calls).toEqual([
      [db, scope, { transferLineId: 'tline_1', at: DISPATCHED_AT }],
      [db, scope, { transferLineId: 'tline_2', at: DISPATCHED_AT }],
    ]);
  });

  it.each([
    [{ receivedUnits: 0 }, 'INVALID_UNITS'],
    [{ receivedUnits: 1, damagedUnits: 1 }, 'INVALID_STATE'],
    [{ receivedUnits: 1, productScan: 'code' }, 'INVALID_STATE'],
  ] as const)(
    'refuses an ordinary receipt with warehouse-only input %o before posting',
    async (details, reason) => {
      const db = {
        pharmacyWarehouseReservation: { findFirst: vi.fn().mockResolvedValue(null) },
        pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ warehouseEnabled: false }) },
      };
      await expect(
        receiveTransferLine(db as unknown as ScopedDb, scope, {
          transferId: 'transfer_1',
          lineId: transferLine.id,
          idempotencyKeyPrefix: 'receive',
          ...details,
        })
      ).rejects.toMatchObject({ reason });
      expect(finance.postInterbranchTransferReceiptEntry).not.toHaveBeenCalled();
    }
  );

  it.each([
    [0, false, 'INVALID_STATE'],
    [1, true, 'INVALID_STATE'],
    [0, true, 'COAUTH_REQUIRED'],
  ] as const)(
    'allows only witnessed, previously reported shortages on dispatched warehouse lines (%i arriving, evidence %s)',
    async (receivedUnits, reported, reason) => {
      const transferId = 'transfer_1';
      const db = {
        $queryRaw: vi.fn().mockResolvedValue([{ id: transferId }]),
        pharmacyInterbranchTransfer: {
          findFirst: vi.fn().mockResolvedValue({
            id: transferId,
            status: 'EXCEPTION',
            fromBranchId: 'branch_src',
            toBranchId: scope.branchId,
            lines: [transferLine, { ...transferLine, id: 'cancelled' }],
          }),
        },
        pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ warehouseEnabled: false }) },
        pharmacyWarehouseReservation: {
          findFirst: vi.fn().mockResolvedValue({ id: 'reservation' }),
          findMany: vi.fn().mockResolvedValue([
            { state: 'DISPATCHED', transferLineId: transferLine.id },
            { state: 'CANCELLED', transferLineId: 'cancelled' },
          ]),
        },
        pharmacyWarehouseTransportEvidence: {
          findMany: vi
            .fn()
            .mockResolvedValue(reported ? [{ transferLineId: transferLine.id }] : []),
        },
      };
      await expect(
        receiveTransferWithVariance(db as unknown as ScopedDb, scope, {
          transferId,
          lines: [{ lineId: transferLine.id, receivedUnits }],
          idempotencyKeyPrefix: 'close',
        })
      ).rejects.toMatchObject({ reason });
      expect(db.pharmacyWarehouseTransportEvidence.findMany).toHaveBeenCalledWith({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          transferId,
          phase: 'RECEIPT',
          shortageUnits: { gt: 0 },
        },
        select: { transferLineId: true },
      });
      expect(finance.postInterbranchTransferReceiptEntry).not.toHaveBeenCalled();
    }
  );

  it('brings what arrived out of transit at the destination', async () => {
    const destination = { ...scope, branchId: 'branch_dest' };
    const db = {
      $queryRaw: vi
        .fn()
        .mockResolvedValue([
          { id: 'transfer_1', unitsPerPack: 10, onHandUnits: 20, sealedPacks: 1, looseUnits: 10 },
        ]),
      pharmacyWarehouseReservation: { findFirst: vi.fn().mockResolvedValue(null) },
      pharmacyBranch: { findFirst: vi.fn().mockResolvedValue({ warehouseEnabled: false }) },
      pharmacyInterbranchTransfer: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'transfer_1',
          status: 'DISPATCHED',
          fromBranchId: scope.branchId,
          toBranchId: destination.branchId,
          lines: [transferLine],
        }),
        update: vi.fn().mockResolvedValue({ id: 'transfer_1', status: 'EXCEPTION' }),
      },
      pharmacyInterbranchTransferLine: { update: vi.fn().mockResolvedValue({}) },
      pharmacyInventoryLot: {
        findFirstOrThrow: vi.fn().mockResolvedValue({
          id: 'lot_src',
          unitsPerPack: 10,
          manufacturingBatchId: 'batch',
          packLevelId: 'pack',
          supplierName: 'Supplier',
          supplierInvoiceRef: 'INV-1',
          unitCostMinor: 600,
          printedMrpMinor: 900,
          receivedExpiresAt: new Date('2099-01-01T00:00:00.000Z'),
          receivedExpiryPrecision: 'DAY',
        }),
        create: vi.fn().mockResolvedValue({ id: 'lot_dest' }),
      },
      pharmacyStockBalance: {
        findFirst: vi
          .fn()
          .mockResolvedValue({ onHandUnits: 1100, sealedPacks: 100, looseUnits: 100 }),
      },
      pharmacyStockMovement: {
        findMany: vi.fn().mockResolvedValue([]),
        create: vi
          .fn()
          .mockResolvedValueOnce({ id: 'transit_out', occurredAt: RECEIVED_AT })
          .mockResolvedValueOnce({ id: 'received_in', occurredAt: RECEIVED_AT }),
      },
    };

    await receiveTransferLine(db as unknown as ScopedDb, destination, {
      transferId: 'transfer_1',
      lineId: 'tline_1',
      receivedUnits: 15,
      idempotencyKeyPrefix: 'receive',
    });

    expect(finance.postInterbranchTransferReceiptEntry).toHaveBeenCalledTimes(1);
    expect(finance.postInterbranchTransferReceiptEntry).toHaveBeenCalledWith(db, destination, {
      transferLineId: 'tline_1',
      stockMovementId: 'received_in',
      at: RECEIVED_AT,
    });
  });
});
