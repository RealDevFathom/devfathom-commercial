import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertBranchTransferAllowed, branchTransfersEnabled } from './branch-transfer-policy';

const organizationId = 'owner-a';
const fromBranchId = 'sending';
const toBranchId = 'receiving';
const at = new Date('2026-12-01T19:00:00.000Z'); // Midnight in Karachi.
const start = new Date('2026-12-02T00:00:00.000Z');
const input = {
  organizationId,
  fromBranchId,
  toBranchId,
  sourceLotIds: ['lot-a'],
  requireSwitch: true,
  at,
};
const branch = {
  id: fromBranchId,
  active: true,
  provinceCode: 'PB',
  addressLine: '1 Test Road',
  city: 'Test City',
};
const profile = {
  provinceCode: 'PB',
  premises: { addressLine: '1 test road', city: 'Test City' },
  isPlaceholder: false,
  licenceNumber: ' SYN-A ',
  licenceEvidenceFileRef: 'fixture',
  licenceValidFrom: start,
  licenceValidTo: new Date('2026-12-04T00:00:00.000Z'),
};
const lot = { id: 'lot-a', branchId: fromBranchId, batch: { medicine: { controlled: false } } };

function fixture() {
  const mock = {
    organization: {
      findFirst: vi
        .fn()
        .mockResolvedValue({ pharmacyBranchTransfersEnabled: true, timezone: 'Asia/Karachi' }),
    },
    pharmacyInventoryLot: { findMany: vi.fn().mockResolvedValue([lot]) },
    pharmacyBranch: { findFirst: vi.fn().mockResolvedValue(branch) },
    branchRegulatoryProfile: { findFirst: vi.fn().mockResolvedValue(profile) },
  };
  return { mock, db: mock as unknown as ScopedDb };
}

afterEach(() => vi.useRealTimers());

describe('branchTransfersEnabled', () => {
  it.each([
    [true, true],
    [false, false],
    [null, false],
  ])('reads owner switch %s as %s', async (value, expected) => {
    const { mock, db } = fixture();
    mock.organization.findFirst.mockResolvedValue(
      value === null ? null : { pharmacyBranchTransfersEnabled: value }
    );
    await expect(branchTransfersEnabled(db, organizationId)).resolves.toBe(expected);
    expect(mock.organization.findFirst).toHaveBeenCalledWith({
      where: { id: organizationId },
      select: { pharmacyBranchTransfersEnabled: true },
    });
  });
});

describe('assertBranchTransferAllowed', () => {
  it('scopes both licences and deduplicates sending lots, using the workspace calendar date for starts', async () => {
    const { mock, db } = fixture();
    mock.branchRegulatoryProfile.findFirst.mockResolvedValueOnce(profile).mockResolvedValueOnce({
      ...profile,
      licenceNumber: ' SYN-B ',
    });
    await expect(
      assertBranchTransferAllowed(db, { ...input, sourceLotIds: ['lot-a', 'lot-a'] })
    ).resolves.toEqual({
      from: { branchId: fromBranchId, licenceNumber: 'SYN-A' },
      to: { branchId: toBranchId, licenceNumber: 'SYN-B' },
    });
    expect(mock.pharmacyInventoryLot.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: { in: ['lot-a'] }, organizationId },
      })
    );
    for (const [index, branchId] of [fromBranchId, toBranchId].entries()) {
      expect(mock.pharmacyBranch.findFirst).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          where: { id: branchId, organizationId },
        })
      );
      expect(mock.branchRegulatoryProfile.findFirst).toHaveBeenNthCalledWith(
        index + 1,
        expect.objectContaining({
          where: {
            organizationId,
            branchId,
            effectiveFrom: { lte: start },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: start } }],
          },
          orderBy: { effectiveFrom: 'desc' },
        })
      );
    }
  });

  it('uses the server clock when no instant is passed and accepts an empty lot list (the allocator validates lines)', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(at);
    const { mock, db } = fixture();
    mock.pharmacyInventoryLot.findMany.mockResolvedValue([]);
    await expect(
      assertBranchTransferAllowed(db, { ...input, at: undefined, sourceLotIds: [] })
    ).resolves.toMatchObject({
      from: { branchId: fromBranchId },
      to: { branchId: toBranchId },
    });
    expect(mock.branchRegulatoryProfile.findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ effectiveFrom: { lte: start } }),
      })
    );
  });

  it('blocks allocation when disabled, but still checks licences and drugs on dispatch', async () => {
    const { mock, db } = fixture();
    mock.organization.findFirst.mockResolvedValue({
      pharmacyBranchTransfersEnabled: false,
      timezone: 'Asia/Karachi',
    });
    await expect(assertBranchTransferAllowed(db, input)).rejects.toMatchObject({
      reason: 'BRANCH_TRANSFERS_DISABLED',
    });
    expect(mock.pharmacyInventoryLot.findMany).not.toHaveBeenCalled();
    const dispatch = { ...input, requireSwitch: false };
    await expect(assertBranchTransferAllowed(db, dispatch)).resolves.toMatchObject({
      to: { branchId: toBranchId },
    });
    mock.pharmacyInventoryLot.findMany.mockResolvedValue([
      { ...lot, batch: { medicine: { controlled: true } } },
    ]);
    await expect(assertBranchTransferAllowed(db, dispatch)).rejects.toMatchObject({
      reason: 'CONTROLLED_DRUG_TRANSFER',
    });
    mock.pharmacyInventoryLot.findMany.mockResolvedValue([lot]);
    mock.branchRegulatoryProfile.findFirst.mockResolvedValue(null);
    await expect(assertBranchTransferAllowed(db, dispatch)).rejects.toMatchObject({
      reason: 'PREMISES_NOT_LICENSED',
    });
  });

  it('rejects an unknown organization and a transfer to the same branch', async () => {
    const { mock, db } = fixture();
    mock.organization.findFirst.mockResolvedValueOnce(null);
    await expect(
      assertBranchTransferAllowed(db, { ...input, organizationId: '' })
    ).rejects.toMatchObject({ reason: 'BRANCH_NOT_SAME_OWNER' });
    await expect(
      assertBranchTransferAllowed(db, { ...input, toBranchId: fromBranchId })
    ).rejects.toMatchObject({ reason: 'BRANCH_NOT_SAME_OWNER' });
    expect(mock.pharmacyInventoryLot.findMany).not.toHaveBeenCalled();
  });

  it.each([
    ['missing or other-owner', []],
    ['other branch', [{ ...lot, branchId: toBranchId }]],
  ])('rejects a %s lot before reading licences', async (_label, lots) => {
    const { mock, db } = fixture();
    mock.pharmacyInventoryLot.findMany.mockResolvedValue(lots);
    await expect(assertBranchTransferAllowed(db, input)).rejects.toMatchObject({
      reason: 'BRANCH_NOT_SAME_OWNER',
    });
    expect(mock.pharmacyBranch.findFirst).not.toHaveBeenCalled();
  });

  it.each([
    ['inactive sender', { ...branch, active: false }, branch],
    ['missing sender', null, branch],
    ['inactive recipient', branch, { ...branch, active: false }],
    ['missing or other-owner recipient', branch, null],
  ])('rejects an %s', async (_label, sender, receiver) => {
    const { mock, db } = fixture();
    mock.pharmacyBranch.findFirst.mockResolvedValueOnce(sender).mockResolvedValueOnce(receiver);
    await expect(assertBranchTransferAllowed(db, input)).rejects.toMatchObject({
      reason: 'BRANCH_NOT_SAME_OWNER',
    });
  });

  it.each([
    ['no in-force profile', null],
    ['placeholder profile', { ...profile, isPlaceholder: true }],
    ['different province', { ...profile, provinceCode: 'SD' }],
    [
      'different address',
      { ...profile, premises: { ...profile.premises, addressLine: '2 Test Road' } },
    ],
    ['different city', { ...profile, premises: { ...profile.premises, city: 'Other City' } }],
    ['empty premises', { ...profile, premises: {} }],
    ['blank licence number', { ...profile, licenceNumber: '  ' }],
    ['blank evidence', { ...profile, licenceEvidenceFileRef: '  ' }],
    ['start not reached', { ...profile, licenceValidFrom: new Date(start.getTime() + 1) }],
    ['expiry reached', { ...profile, licenceValidTo: at }],
  ])('refuses the receiving premises with %s', async (_label, state) => {
    const { mock, db } = fixture();
    mock.branchRegulatoryProfile.findFirst
      .mockResolvedValueOnce(profile)
      .mockResolvedValueOnce(state);
    await expect(assertBranchTransferAllowed(db, input)).rejects.toMatchObject({
      name: 'BranchTransferPolicyError',
      reason: 'PREMISES_NOT_LICENSED',
    });
  });

  it('accepts an expiry one millisecond later than the real instant, even before the UTC date encoding', async () => {
    const { mock, db } = fixture();
    mock.branchRegulatoryProfile.findFirst.mockResolvedValue({
      ...profile,
      licenceValidTo: new Date(at.getTime() + 1),
    });
    await expect(assertBranchTransferAllowed(db, input)).resolves.toMatchObject({
      to: { licenceNumber: 'SYN-A' },
    });
  });
});
