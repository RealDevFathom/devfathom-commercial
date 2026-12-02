import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { cutPharmacyDailyClose } from '@/lib/pharmacy/settlement';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

/**
 * CAM-2 DAILY_CLOSE evidence wiring on the integrated tip: cutPharmacyDailyClose requests the
 * still on its own client, after the close row, so both callers (the cutDailyClose mutation and
 * closePharmacyDay) get it. A close belongs to no sale, so the request carries saleId null.
 */
const scope = { organizationId: 'org-1', branchId: 'branch-1', actorId: 'actor-1' };
const input = { businessDate: new Date('2026-09-29') };

function fixture(camera: { id: string } | null) {
  const db = {
    $queryRaw: vi.fn().mockResolvedValue([]),
    // DEV-743: no card-terminal payment is open on the day.
    pharmacyCardTerminalAttempt: { count: vi.fn().mockResolvedValue(0) },
    pharmacyDrawerSession: {
      count: vi.fn().mockResolvedValue(0),
      findMany: vi.fn().mockResolvedValue([]),
    },
    pharmacyDailyClose: {
      // No prior close for the day; the evidence subject lookup finds the new one.
      findFirst: vi.fn(async ({ where }) =>
        where.id === 'close-1'
          ? { id: 'close-1', branchId: 'branch-1', cashVarianceMinor: 0, supersedesCloseId: null }
          : null
      ),
      create: vi.fn(async ({ data }) => ({ id: 'close-1', ...data })),
      update: vi.fn().mockRejectedValue(new Error('pharmacy_daily_closes is append-only')),
    },
    pharmacySale: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyRefund: { findMany: vi.fn().mockResolvedValue([]) },
    pharmacyTender: { findMany: vi.fn().mockResolvedValue([]) },
    // No parallel run: the close is final without touching migration comparisons.
    pharmacyParallelRunWindow: { count: vi.fn().mockResolvedValue(0) },
    camera: { findFirst: vi.fn().mockResolvedValue(camera) },
    cameraEvidence: {
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      findUniqueOrThrow: vi.fn().mockResolvedValue({ id: 'evidence-1' }),
    },
  };
  return db;
}

const run = (db: ReturnType<typeof fixture>, varianceNote?: string) =>
  cutPharmacyDailyClose(db as unknown as ScopedDb, scope, { ...input, varianceNote });

describe('DAILY_CLOSE counter evidence wiring (service-level, integrated tip)', () => {
  it('writes a variance note while inserting the append-only close row', async () => {
    const db = fixture(null);
    await expect(run(db, '  Counted one rupee short  ')).resolves.toMatchObject({
      id: 'close-1',
      reason: 'Counted one rupee short',
    });
    expect(db.pharmacyDailyClose.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ reason: 'Counted one rupee short' }),
    });
    expect(db.pharmacyDailyClose.update).not.toHaveBeenCalled();
  });

  it('writes the evidence outbox row on the close client, after the close row', async () => {
    const db = fixture({ id: 'camera-1' });
    await expect(run(db)).resolves.toMatchObject({ id: 'close-1', sequence: 1, isFinal: true });
    expect(db.pharmacyDailyClose.findFirst).toHaveBeenCalledWith({
      where: { id: 'close-1', organizationId: 'org-1', branchId: 'branch-1' },
      select: { id: true },
    });
    expect(db.cameraEvidence.createMany).toHaveBeenCalledWith({
      data: [
        {
          organizationId: 'org-1',
          branchId: 'branch-1',
          subjectKind: 'PHARMACY_DAILY_CLOSE',
          subjectId: 'close-1',
          saleId: null,
          cameraId: 'camera-1',
        },
      ],
      skipDuplicates: true,
    });
    // The request is written after the close row, so a failed close writes nothing.
    expect(db.pharmacyDailyClose.create.mock.invocationCallOrder[0]).toBeLessThan(
      db.cameraEvidence.createMany.mock.invocationCallOrder[0]!
    );
  });

  it('writes nothing beyond the close when the branch has no usable evidence camera', async () => {
    const db = fixture(null);
    await expect(run(db)).resolves.toMatchObject({ id: 'close-1' });
    expect(db.camera.findFirst.mock.calls[0]![0].where).toMatchObject({
      organizationId: 'org-1',
      branchId: 'branch-1',
      enabled: true,
      counterEvidence: true,
      gateway: { status: 'ACTIVE', revokedAt: null },
    });
    expect(db.cameraEvidence.createMany).not.toHaveBeenCalled();
    expect(db.pharmacyDailyClose.create).toHaveBeenCalledTimes(1);
  });

  it('fails the close when the outbox write fails, so its transaction rolls back', async () => {
    const db = fixture({ id: 'camera-1' });
    db.cameraEvidence.createMany.mockRejectedValue(new Error('outbox down'));
    await expect(run(db)).rejects.toThrow('outbox down');
    // The close row was written in the same transaction; only the thrown error rolls it back.
    expect(db.pharmacyDailyClose.create).toHaveBeenCalledTimes(1);
  });
});
