import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { assertBranchTransferAllowed } from './branch-transfer-policy';

describe('branch transfer licence on the last business day (Q1b)', () => {
  it.each([
    ['source', '04:59', '2026-10-21T23:59:00.000Z', true],
    ['source', '05:00', '2026-10-22T00:00:00.000Z', false],
    ['destination', '04:59', '2026-10-21T23:59:00.000Z', true],
    ['destination', '05:00', '2026-10-22T00:00:00.000Z', false],
  ])('checks the %s branch licence at %s PKT', async (expiringBranch, _time, at, allowed) => {
    const db = {
      organization: {
        findFirst: vi.fn().mockResolvedValue({
          pharmacyBranchTransfersEnabled: true,
          timezone: 'Asia/Karachi',
        }),
      },
      pharmacyBranch: {
        findFirst: vi.fn(async ({ where: { id } }) => ({
          id,
          active: true,
          provinceCode: 'PB',
          addressLine: `Synthetic ${id} Street`,
          city: 'Fixture City',
          businessDayEndsAtHistory: id === expiringBranch ? [{ from: '2026-10-01', hour: 5 }] : [],
        })),
      },
      branchRegulatoryProfile: {
        findFirst: vi.fn(async ({ where: { branchId } }) => ({
          provinceCode: 'PB',
          premises: { addressLine: `Synthetic ${branchId} Street`, city: 'Fixture City' },
          isPlaceholder: false,
          licenceNumber: `TEST-${branchId}`,
          licenceEvidenceFileRef: 'synthetic-evidence',
          licenceValidFrom: new Date('2026-10-01T00:00:00.000Z'),
          licenceValidTo: new Date(
            branchId === expiringBranch ? '2026-10-21T00:00:00.000Z' : '2026-11-01T00:00:00.000Z'
          ),
        })),
      },
      pharmacyInventoryLot: {
        findMany: vi
          .fn()
          .mockResolvedValue([
            { id: 'lot', branchId: 'source', batch: { medicine: { controlled: false } } },
          ]),
      },
    } as unknown as ScopedDb;

    const transfer = assertBranchTransferAllowed(db, {
      organizationId: 'synthetic-org',
      fromBranchId: 'source',
      toBranchId: 'destination',
      sourceLotIds: ['lot'],
      requireSwitch: true,
      at: new Date(at),
    });
    if (allowed) {
      await expect(transfer).resolves.toEqual({
        from: { branchId: 'source', licenceNumber: 'TEST-source' },
        to: { branchId: 'destination', licenceNumber: 'TEST-destination' },
      });
    } else {
      await expect(transfer).rejects.toMatchObject({
        reason:
          expiringBranch === 'source'
            ? 'SENDING_PREMISES_NOT_LICENSED'
            : 'RECEIVING_PREMISES_NOT_LICENSED',
      });
    }
  });
});
