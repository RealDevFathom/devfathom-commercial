import { describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import {
  assertBranchTransferAllowed,
  BranchTransferPolicyError,
  branchTransfersEnabled,
} from './branch-transfer-policy';
import { allocateTransfer } from './inventory-operations';

vi.mock('@/server/audit', () => ({ recordAudit: vi.fn() }));

const organizationId = 'synthetic-org';
const fromBranchId = 'synthetic-origin';
const toBranchId = 'synthetic-destination';
const standardLot = 'synthetic-standard-lot';
const secondLot = 'synthetic-second-lot';
const at = new Date('2026-09-01T20:00:00.000Z');

function branch(branchId: string, active = true) {
  return Object.freeze({
    id: branchId,
    active,
    provinceCode: 'PB',
    addressLine: `Synthetic site ${branchId}`,
    city: 'Synthetic city',
  });
}

function profile(
  branchId: string,
  licenceNumber: string = `  LIC-${branchId}  `,
  licenceEvidenceFileRef: string = 'synthetic-licence-evidence'
) {
  const { addressLine, city, provinceCode } = branch(branchId);
  return Object.freeze({
    provinceCode,
    premises: Object.freeze({ addressLine, city }),
    isPlaceholder: false,
    licenceNumber,
    licenceEvidenceFileRef,
    licenceValidFrom: new Date('2026-08-01T00:00:00.000Z'),
    licenceValidTo: new Date('2026-10-01T00:00:00.000Z'),
  });
}

function lot(id: string, controlled: boolean) {
  return Object.freeze({
    id,
    branchId: fromBranchId,
    batch: Object.freeze({ medicine: Object.freeze({ controlled }) }),
  });
}

function policyDb() {
  const db = {
    organization: {
      findFirst: vi
        .fn<
          () => Promise<{ pharmacyBranchTransfersEnabled: boolean; timezone: string | null } | null>
        >()
        .mockResolvedValue(Object.freeze({ pharmacyBranchTransfersEnabled: true, timezone: null })),
    },
    pharmacyInventoryLot: {
      findMany: vi.fn().mockResolvedValue(Object.freeze([lot(standardLot, false)])),
    },
    pharmacyBranch: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) => branch(where.id)),
    },
    branchRegulatoryProfile: {
      findFirst: vi.fn(async ({ where }: { where: { branchId: string } }) =>
        profile(where.branchId)
      ),
    },
  };
  return { db, scoped: db as unknown as ScopedDb };
}

function transferInput(overrides: Partial<Parameters<typeof assertBranchTransferAllowed>[1]> = {}) {
  return Object.freeze({
    organizationId,
    fromBranchId,
    toBranchId,
    sourceLotIds: Object.freeze([standardLot]),
    requireSwitch: true,
    at: new Date(at.getTime()),
    ...overrides,
  });
}

describe('branchTransfersEnabled', () => {
  it.each([
    { name: 'explicitly enabled organization', id: organizationId, enabled: true, expected: true },
    {
      name: 'explicitly disabled organization',
      id: organizationId,
      enabled: false,
      expected: false,
    },
    { name: 'missing organization with an empty ID', id: '', enabled: null, expected: false },
  ])(
    'reads the switch for an $name without changing the row',
    async ({ id, enabled, expected }) => {
      const organization =
        enabled === null ? null : Object.freeze({ pharmacyBranchTransfersEnabled: enabled });
      const findFirst = vi.fn().mockResolvedValue(organization);
      const db = Object.freeze({ organization: Object.freeze({ findFirst }) });

      await expect(branchTransfersEnabled(db as unknown as ScopedDb, id)).resolves.toBe(expected);
      expect(findFirst).toHaveBeenCalledExactlyOnceWith({
        where: { id },
        select: { pharmacyBranchTransfersEnabled: true },
      });
      expect(organization).toEqual(
        enabled === null ? null : { pharmacyBranchTransfersEnabled: enabled }
      );
    }
  );
});

describe('BranchTransferPolicyError', () => {
  it.each([
    'BRANCH_TRANSFERS_DISABLED',
    'BRANCH_NOT_SAME_OWNER',
    'CONTROLLED_DRUG_TRANSFER',
    'SENDING_PREMISES_NOT_LICENSED',
    'RECEIVING_PREMISES_NOT_LICENSED',
  ] as const)('preserves the refusal reason %s', (reason) => {
    const error = new BranchTransferPolicyError(reason);
    expect(error).toBeInstanceOf(Error);
    expect(error).toMatchObject({ name: 'BranchTransferPolicyError', message: reason, reason });
  });
});

describe('assertBranchTransferAllowed', () => {
  it.each([
    { name: 'same branch', overrides: { toBranchId: fromBranchId }, ownerFound: true },
    {
      name: 'empty request for a missing organization',
      overrides: {
        organizationId: '',
        fromBranchId: '',
        toBranchId: '',
        sourceLotIds: Object.freeze([]),
      },
      ownerFound: false,
    },
  ])('refuses $name before looking up lots or premises', async ({ overrides, ownerFound }) => {
    const { db, scoped } = policyDb();
    if (!ownerFound) db.organization.findFirst.mockResolvedValueOnce(null);
    const input = transferInput(overrides);
    const before = structuredClone(input);

    const result = assertBranchTransferAllowed(scoped, input);
    await expect(result).rejects.toBeInstanceOf(BranchTransferPolicyError);
    await expect(result).rejects.toMatchObject({ reason: 'BRANCH_NOT_SAME_OWNER' });
    expect(db.pharmacyInventoryLot.findMany).not.toHaveBeenCalled();
    expect(db.pharmacyBranch.findFirst).not.toHaveBeenCalled();
    expect(db.branchRegulatoryProfile.findFirst).not.toHaveBeenCalled();
    expect(input).toStrictEqual(before);
  });

  it.each([
    { name: 'closed sending branch', branchId: fromBranchId, queriedBranches: [], empty: false },
    {
      name: 'closed receiving branch',
      branchId: toBranchId,
      queriedBranches: [fromBranchId],
      empty: false,
    },
    {
      name: 'closed receiving branch with an empty lot list',
      branchId: toBranchId,
      queriedBranches: [fromBranchId],
      empty: true,
    },
  ])(
    'refuses a $name without looking up its licence',
    async ({ branchId, queriedBranches, empty }) => {
      const { db, scoped } = policyDb();
      db.pharmacyBranch.findFirst.mockImplementation(async ({ where }) =>
        branch(where.id, where.id !== branchId)
      );

      if (empty) db.pharmacyInventoryLot.findMany.mockResolvedValueOnce(Object.freeze([]));
      const input = empty ? transferInput({ sourceLotIds: Object.freeze([]) }) : transferInput();

      await expect(assertBranchTransferAllowed(scoped, input)).rejects.toMatchObject({
        reason: 'BRANCH_NOT_SAME_OWNER',
      });
      expect(
        db.branchRegulatoryProfile.findFirst.mock.calls.map(([query]) => query.where.branchId)
      ).toEqual(queriedBranches);
    }
  );

  it.each([
    {
      name: 'blank sending licence number',
      reason: 'SENDING_PREMISES_NOT_LICENSED' as const,
      branchId: fromBranchId,
      changes: { licenceNumber: '  ' },
    },
    {
      name: 'blank receiving licence evidence',
      reason: 'RECEIVING_PREMISES_NOT_LICENSED' as const,
      branchId: toBranchId,
      changes: { licenceEvidenceFileRef: '  ' },
    },
    {
      name: 'sending licence that has not started',
      reason: 'SENDING_PREMISES_NOT_LICENSED' as const,
      branchId: fromBranchId,
      changes: { licenceValidFrom: new Date('2026-09-02T00:00:00.000Z') },
    },
    {
      name: 'receiving licence on the day after its last valid day',
      reason: 'RECEIVING_PREMISES_NOT_LICENSED' as const,
      branchId: toBranchId,
      changes: { licenceValidTo: new Date('2026-08-31T00:00:00.000Z') },
    },
  ])('refuses a $name', async ({ branchId, changes, reason }) => {
    const { db, scoped } = policyDb();
    db.branchRegulatoryProfile.findFirst.mockImplementation(async ({ where }) => ({
      ...profile(where.branchId),
      ...(where.branchId === branchId ? changes : {}),
    }));

    await expect(assertBranchTransferAllowed(scoped, transferInput())).rejects.toMatchObject({
      reason,
    });
  });

  it.each([
    { requireSwitch: true, enabled: true },
    { requireSwitch: false, enabled: false },
  ])(
    'refuses a mixed lot set with requireSwitch=$requireSwitch',
    async ({ requireSwitch, enabled }) => {
      const { db, scoped } = policyDb();
      db.organization.findFirst.mockResolvedValueOnce({
        pharmacyBranchTransfersEnabled: enabled,
        timezone: null,
      });
      db.pharmacyInventoryLot.findMany.mockResolvedValueOnce(
        Object.freeze([lot(standardLot, false), lot(secondLot, true)])
      );
      const input = transferInput({
        sourceLotIds: Object.freeze([standardLot, secondLot]),
        requireSwitch,
      });
      const before = structuredClone(input);

      await expect(assertBranchTransferAllowed(scoped, input)).rejects.toMatchObject({
        reason: 'CONTROLLED_DRUG_TRANSFER',
      });
      expect(db.pharmacyBranch.findFirst).not.toHaveBeenCalled();
      expect(input).toStrictEqual(before);
    }
  );

  it.each([
    { name: 'explicit date and null timezone', optionalAt: at, timezone: null, start: at },
    {
      name: 'undefined date and a timezone already on the next day',
      optionalAt: undefined,
      timezone: 'Asia/Karachi',
      start: new Date('2026-09-02T00:00:00.000Z'),
    },
  ])(
    'deduplicates the lookup and preserves inputs with $name',
    async ({ optionalAt, timezone, start }) => {
      vi.useFakeTimers();
      try {
        vi.setSystemTime(at);
        const { db, scoped } = policyDb();
        db.organization.findFirst.mockResolvedValueOnce({
          pharmacyBranchTransfersEnabled: true,
          timezone,
        });
        const rows = Object.freeze([lot(standardLot, false), lot(secondLot, false)]);
        db.pharmacyInventoryLot.findMany.mockResolvedValueOnce(rows);
        const input = transferInput({
          at: optionalAt === undefined ? undefined : new Date(optionalAt.getTime()),
          sourceLotIds: Object.freeze([secondLot, standardLot, secondLot]),
        });
        const before = structuredClone({ input, rows });

        await expect(assertBranchTransferAllowed(scoped, input)).resolves.toStrictEqual({
          from: { branchId: fromBranchId, licenceNumber: `LIC-${fromBranchId}` },
          to: { branchId: toBranchId, licenceNumber: `LIC-${toBranchId}` },
        });
        expect(db.pharmacyInventoryLot.findMany).toHaveBeenCalledExactlyOnceWith({
          where: { id: { in: [secondLot, standardLot] }, organizationId },
          select: {
            id: true,
            branchId: true,
            batch: { select: { medicine: { select: { controlled: true } } } },
          },
        });
        for (const branchId of [fromBranchId, toBranchId]) {
          expect(db.branchRegulatoryProfile.findFirst).toHaveBeenCalledWith(
            expect.objectContaining({
              where: {
                organizationId,
                branchId,
                effectiveFrom: { lte: start },
                OR: [{ effectiveTo: null }, { effectiveTo: { gt: start } }],
              },
            })
          );
        }
        expect({ input, rows }).toStrictEqual(before);
      } finally {
        vi.useRealTimers();
      }
    }
  );
});

describe('transfer allocation quantity boundary', () => {
  // The policy sees lot IDs only. The allocation operation owns quantity validation.
  it.each([0, -1])('refuses %i units without reading or writing stock', async (quantityUnits) => {
    const db = {
      pharmacyInventoryLot: { findFirst: vi.fn() },
      pharmacyStockLocation: { findFirst: vi.fn() },
      pharmacyInterbranchTransfer: { create: vi.fn() },
    };
    const scope = Object.freeze({
      organizationId,
      branchId: fromBranchId,
      actorId: 'synthetic-actor',
    });
    const input = Object.freeze({
      toBranchId,
      lines: Object.freeze([
        Object.freeze({
          sourceLotId: standardLot,
          sourceStockLocationId: 'synthetic-source-location',
          destinationStockLocationId: 'synthetic-destination-location',
          quantityUnits,
        }),
      ]),
    });
    const before = structuredClone(input);

    await expect(allocateTransfer(db as unknown as ScopedDb, scope, input)).rejects.toMatchObject({
      reason: 'INVALID_UNITS',
    });
    expect(db.pharmacyInventoryLot.findFirst).not.toHaveBeenCalled();
    expect(db.pharmacyStockLocation.findFirst).not.toHaveBeenCalled();
    expect(db.pharmacyInterbranchTransfer.create).not.toHaveBeenCalled();
    expect(input).toStrictEqual(before);
  });
});
