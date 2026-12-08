/**
 * DEV-1070: which batch a receipt recalls while an all-batches DRAP recall is open. The
 * per-medicine lock and the database behaviour are proved in the *.db.test.ts suites.
 */
import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { recallForIncomingBatch } from './drap-recall-stock';

type Notice = {
  id: string;
  batchId: string | null;
  medicineId: string | null;
  reference: string;
  reason: string;
};

/** An open notice from a confirmed, matched DRAP recall draft for medicine_1. */
function database(notice: Notice, batchesNamed: boolean) {
  return {
    pharmacyDrapIngest: {
      findMany: vi.fn(async () => [
        {
          id: 'ingest_1',
          matchDetails: { medicineId: 'medicine_1', batchesNamed },
          recallPayload: { kind: 'RECALL' },
          recallNotice: notice,
        },
      ]),
    },
    // No medicine-wide recall opened by hand.
    pharmacyRecallNotice: { findFirst: vi.fn(async () => null) },
    pharmacyManufacturingBatch: { updateMany: vi.fn(async () => ({ count: 1 })) },
    // The counter-quota release reads the open quotas on the recalled batch.
    $queryRaw: vi.fn(async () => []),
  };
}

const scope = { organizationId: 'org_1', actorId: 'user_1' };

const common = { reference: 'DRAP-1', reason: 'Synthetic quality investigation' };
/** What develop created for an unnamed recall confirmed while the medicine had one batch. */
const legacyRoot: Notice = { id: 'notice_1', batchId: 'batch_a', medicineId: null, ...common };
const medicineWide: Notice = { id: 'notice_2', batchId: null, medicineId: 'medicine_1', ...common };
const batchC = { id: 'batch_c', medicineId: 'medicine_1', state: 'ACTIVE' };

describe('DEV-1070 recallForIncomingBatch', () => {
  it.each([
    ['an old one-batch notice root', legacyRoot],
    ['a medicine-wide notice', medicineWide],
  ])('recalls a new batch received under %s', async (_label, notice) => {
    const db = database(notice, false);
    const ingest = await recallForIncomingBatch(db as unknown as ScopedDb, scope, batchC);
    expect(ingest?.recallNotice).toEqual(notice);
    expect(db.pharmacyManufacturingBatch.updateMany).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId: 'org_1', id: 'batch_c' },
      data: {
        state: 'RECALLED',
        stateReason: 'Synthetic quality investigation',
        stateChangedAt: expect.any(Date),
      },
    });
    // Its offline counter quotas are revoked, as an explicit recall revokes them.
    expect(db.$queryRaw).toHaveBeenCalledOnce();
  });

  it("leaves the old notice root's own batch to that notice", async () => {
    const db = database(legacyRoot, false);
    const own = { id: 'batch_a', medicineId: 'medicine_1', state: 'ACTIVE' };
    const ingest = await recallForIncomingBatch(db as unknown as ScopedDb, scope, own);
    expect(ingest?.recallNotice).toEqual(legacyRoot);
    expect(db.pharmacyManufacturingBatch.updateMany).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });

  it('changes nothing under a recall that named its batches', async () => {
    const db = database(legacyRoot, true);
    expect(await recallForIncomingBatch(db as unknown as ScopedDb, scope, batchC)).toBeNull();
    expect(db.pharmacyManufacturingBatch.updateMany).not.toHaveBeenCalled();
    expect(db.$queryRaw).not.toHaveBeenCalled();
  });
});
