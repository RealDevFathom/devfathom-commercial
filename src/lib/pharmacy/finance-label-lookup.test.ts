import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { loadLedgerLabels } from './finance-label-lookup';

function fixture() {
  const delegates = {
    pharmacyBranch: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyInventoryLot: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyManufacturingBatch: { findMany: vi.fn().mockResolvedValue([]) },
    medicine: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([]) },
  };
  return { delegates, db: delegates as unknown as ScopedDb };
}

const organizationId = 'org_synthetic';
const empty = { branches: {}, lots: {}, batches: {}, medicines: {}, locations: {} };

describe('loadLedgerLabels', () => {
  it('returns all five empty maps without reading any table for omitted or blank ids', async () => {
    const { db, delegates } = fixture();

    await expect(loadLedgerLabels(db, organizationId, {})).resolves.toEqual(empty);
    await expect(
      loadLedgerLabels(db, organizationId, {
        branches: [],
        batches: [null, undefined, ''],
        lots: [undefined],
        medicines: [null],
        locations: [''],
      })
    ).resolves.toEqual(empty);
    for (const { findMany } of Object.values(delegates)) {
      expect(findMany).not.toHaveBeenCalled();
    }
  });

  it('queries each dimension once with distinct ids and returns only resolved labels', async () => {
    const { db, delegates } = fixture();
    delegates.pharmacyBranch.findMany.mockResolvedValue([{ id: 'branch', name: 'Test branch' }]);
    delegates.pharmacyInventoryLot.findMany.mockResolvedValue([
      { id: 'lot', batch: { batchNumber: ' B-2 ', medicine: { productName: 'Test medicine' } } },
    ]);
    delegates.pharmacyManufacturingBatch.findMany.mockResolvedValue([
      { id: 'batch', batchNumber: 'B-2', medicine: { productName: 'Test medicine' } },
    ]);
    delegates.medicine.findMany.mockResolvedValue([
      { id: 'medicine', productName: 'Test medicine' },
    ]);
    delegates.pharmacyStockLocation.findMany.mockResolvedValue([
      { id: 'location', name: 'Test shelf' },
    ]);
    const ids = (id: string) => [id, null, id, '', 'unresolved', undefined];

    await expect(
      loadLedgerLabels(db, organizationId, {
        branches: ids('branch'),
        lots: ids('lot'),
        batches: ids('batch'),
        medicines: ids('medicine'),
        locations: ids('location'),
      })
    ).resolves.toEqual({
      branches: { branch: 'Test branch' },
      lots: { lot: 'Test medicine · batch B-2' },
      batches: { batch: 'Test medicine · batch B-2' },
      medicines: { medicine: 'Test medicine' },
      locations: { location: 'Test shelf' },
    });

    const batchSelect = {
      id: true,
      batchNumber: true,
      medicine: { select: { productName: true } },
    };
    const queries = [
      [delegates.pharmacyBranch, 'branch', { id: true, name: true }],
      [delegates.pharmacyInventoryLot, 'lot', { id: true, batch: { select: batchSelect } }],
      [delegates.pharmacyManufacturingBatch, 'batch', batchSelect],
      [delegates.medicine, 'medicine', { id: true, productName: true }],
      [delegates.pharmacyStockLocation, 'location', { id: true, name: true }],
    ] as const;
    for (const [{ findMany }, id, select] of queries) {
      expect(findMany).toHaveBeenCalledExactlyOnceWith({
        where: { organizationId, id: { in: [id, 'unresolved'] } },
        select,
      });
    }
  });

  it('uses the recorded parts of a batch label without guessing missing data', async () => {
    const { db, delegates } = fixture();
    delegates.pharmacyManufacturingBatch.findMany.mockResolvedValue([
      { id: 'no-number', batchNumber: null, medicine: { productName: 'Test medicine' } },
      { id: 'no-medicine', batchNumber: 'B-3', medicine: null },
      { id: 'neither', batchNumber: '  ', medicine: null },
    ]);

    await expect(
      loadLedgerLabels(db, organizationId, { batches: ['no-number', 'no-medicine', 'neither'] })
    ).resolves.toEqual({
      ...empty,
      batches: {
        'no-number': 'Test medicine · Batch not recorded',
        'no-medicine': 'Batch B-3',
        neither: 'Batch not recorded',
      },
    });
    expect(delegates.pharmacyInventoryLot.findMany).not.toHaveBeenCalled();
  });

  it('propagates database errors instead of reporting healthy empty results', async () => {
    const { db, delegates } = fixture();
    const error = new Error('Synthetic database failure');
    delegates.medicine.findMany.mockRejectedValue(error);

    await expect(loadLedgerLabels(db, organizationId, { medicines: ['medicine'] })).rejects.toBe(
      error
    );
  });
});
