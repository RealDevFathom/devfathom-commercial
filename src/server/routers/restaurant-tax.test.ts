import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/tenancy/tenant-actor', () => ({ resolveTenantActor: vi.fn(async () => null) }));
vi.mock('@/lib/abac', async () => {
  const actual = await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac');
  return { ...actual, can: vi.fn(async () => true) };
});
vi.mock('@/server/audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => false),
  recordTrpcAudit: vi.fn(),
}));

import { restaurantTaxRouter } from './restaurant-tax';

const branchLookup = vi.fn();
const db = {
  $executeRaw: vi.fn(),
  $transaction: vi.fn(),
  restaurantBranch: {
    findUnique: branchLookup,
    findFirst: branchLookup,
    findMany: vi.fn(async () => [{ id: 'branch_1' }]),
  },
  restaurantStaffProfile: { findFirst: vi.fn(async () => null) },
  restaurantBranchAssignment: { findFirst: vi.fn(async () => null) },
  restaurantTaxProfileVersion: {
    findUnique: vi.fn(),
    findFirst: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
  },
  restaurantTaxRuleVersion: { updateMany: vi.fn() },
  restaurantTaxOfficialSource: { upsert: vi.fn() },
};

function caller() {
  return restaurantTaxRouter.createCaller({
    db,
    entitlements: {
      organizationId: 'org_1',
      enabledModules: ['restaurant-core'],
      modules: [],
      limits: {},
      seatLimit: 10,
      activeSeats: 1,
    },
    session: {
      expires: 'later',
      user: {
        id: 'admin_1',
        role: 'ADMIN',
        department: 'LEADERSHIP',
        status: 'ACTIVE',
        organizationId: 'org_1',
      },
    },
    organization: { id: 'org_1' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

const base = {
  branchId: 'branch_1',
  effectiveFrom: '2026-07-01',
  accountantConfirmation: true,
  approvalReference: 'Accountant memo 42',
  idempotencyKey: 'activation-key-42',
};

describe('restaurant tax activation router', () => {
  afterEach(() => vi.useRealTimers());
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-06-01T00:00:00Z'));
    vi.clearAllMocks();
    db.restaurantBranch.findUnique.mockResolvedValue({
      id: 'branch_1',
      timezone: 'Asia/Karachi',
    });
    db.$transaction.mockImplementation(async (run) => run(db));
    db.restaurantTaxProfileVersion.findUnique.mockResolvedValue(null);
    db.restaurantTaxProfileVersion.findFirst.mockResolvedValue(null);
    db.restaurantTaxOfficialSource.upsert.mockResolvedValue({ id: 'source_1' });
    db.restaurantTaxProfileVersion.create.mockResolvedValue({ id: 'profile_1', rules: [] });
  });

  it('previews inclusive and exclusive tax through the settlement calculator', async () => {
    await expect(
      caller().previewCustom({ amount: '100.00', rate: '0.10', priceMode: 'EXCLUSIVE' })
    ).resolves.toEqual({ net: '100.00', tax: '10.00', gross: '110.00' });
    await expect(
      caller().previewCustom({ amount: '110.00', rate: '0.10', priceMode: 'INCLUSIVE' })
    ).resolves.toEqual({ net: '100.00', tax: '10.00', gross: '110.00' });
  });

  it('rejects Punjab before any database write', async () => {
    await expect(
      caller().activate({ ...base, profileId: 'PK-PB-RESTAURANT', eligibilityConfirmations: [] })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it('rejects timestamp activation values instead of silently changing their calendar date', async () => {
    await expect(
      caller().activate({
        ...base,
        effectiveFrom: '2026-07-01T00:00:00.000Z',
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('checks preset availability against the selected local calendar date', async () => {
    await expect(
      caller().activate({
        ...base,
        effectiveFrom: '2025-06-30',
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
      })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
      message: 'This profile is unavailable before 2025-07-01.',
    });
    expect(db.$transaction).not.toHaveBeenCalled();
  });

  it('rejects the listed Sindh preset until its official evidence is pinned again', async () => {
    await expect(
      caller().activate({
        ...base,
        profileId: 'PK-SD-RESTAURANT-LISTED',
        eligibilityConfirmations: ['srbListedBranch'],
      })
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message:
        'Unavailable until current official SRB listed-branch evidence is pinned and reverified.',
    });
    expect(db.restaurantTaxOfficialSource.upsert).not.toHaveBeenCalled();
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it('rejects a reduced profile unless every statutory control is confirmed', async () => {
    await expect(
      caller().activate({
        ...base,
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoRefund'],
      })
    ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it.each([
    ['Asia/Karachi', '2026-07-01', '2026-06-30T19:00:00.000Z'],
    ['America/New_York', '2026-07-01', '2026-07-01T04:00:00.000Z'],
    ['America/New_York', '2026-12-01', '2026-12-01T05:00:00.000Z'],
    ['Pacific/Kiritimati', '2026-07-01', '2026-06-30T10:00:00.000Z'],
    ['Pacific/Pago_Pago', '2026-07-01', '2026-07-01T11:00:00.000Z'],
  ])(
    'publishes the selected preset at branch-local midnight in %s on %s',
    async (timezone, effectiveDate, expectedInstant) => {
      db.restaurantBranch.findUnique.mockResolvedValue({ id: 'branch_1', timezone });
      await caller().activate({
        ...base,
        effectiveFrom: effectiveDate,
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
      });
      expect(db.restaurantBranch.findFirst).toHaveBeenCalledWith({
        where: { id: 'branch_1', organizationId: 'org_1', active: true },
        select: { id: true, timezone: true },
      });
      expect(db.restaurantTaxProfileVersion.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            branchId: 'branch_1',
            status: 'PUBLISHED',
            effectiveFrom: new Date(expectedInstant),
            rules: {
              create: expect.arrayContaining([
                expect.objectContaining({ paymentCategory: 'CARD', rate: '0.05' }),
              ]),
            },
          }),
        })
      );
      expect(db.restaurantTaxProfileVersion.create).toHaveBeenCalledWith(
        expect.objectContaining({
          data: expect.objectContaining({
            activationIdempotencyKey: 'activation-key-42',
            activationPayloadHash: expect.stringMatching(/^[0-9a-f]{64}$/),
            eligibilityEvidence: expect.objectContaining({
              confirmations: expect.arrayContaining([
                expect.objectContaining({ id: 'ictNoInputTaxCreditOrAdjustment' }),
                expect.objectContaining({ id: 'ictNoRefund' }),
              ]),
            }),
          }),
        })
      );
    }
  );

  it('atomically replaces an open profile when preset activation requests it', async () => {
    const openProfile = { id: 'profile_open', rules: [] };
    db.restaurantTaxProfileVersion.findFirst
      .mockResolvedValueOnce(openProfile)
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ versionNumber: 1 });

    await caller().activate({
      ...base,
      profileId: 'PK-ICT-RESTAURANT',
      eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
      replaceOpenProfile: true,
    });

    // The successor's calendar date starts at midnight in the Karachi branch.
    expect(db.restaurantTaxRuleVersion.updateMany).toHaveBeenCalledWith({
      where: { profileVersionId: 'profile_open', effectiveTo: null },
      data: { effectiveTo: new Date('2026-06-30T19:00:00.000Z') },
    });
    expect(db.restaurantTaxProfileVersion.update).toHaveBeenCalledWith({
      where: { id: 'profile_open' },
      data: { effectiveTo: new Date('2026-06-30T19:00:00.000Z') },
    });
    expect(db.restaurantTaxProfileVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ effectiveFrom: new Date('2026-06-30T19:00:00.000Z') }),
      })
    );
  });

  it.each([undefined, false])(
    'keeps replacement opt-in when preset activation uses %s',
    async (replaceOpenProfile) => {
      db.restaurantTaxProfileVersion.findFirst.mockResolvedValueOnce({
        id: 'profile_open',
        rules: [],
      });

      await expect(
        caller().activate({
          ...base,
          profileId: 'PK-ICT-RESTAURANT',
          eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
          ...(replaceOpenProfile === undefined ? {} : { replaceOpenProfile }),
        })
      ).rejects.toMatchObject({ code: 'CONFLICT' });

      expect(db.restaurantTaxRuleVersion.updateMany).not.toHaveBeenCalled();
      expect(db.restaurantTaxProfileVersion.update).not.toHaveBeenCalled();
      expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
    }
  );

  it('does not close the open profile when another profile still overlaps the successor', async () => {
    db.restaurantTaxProfileVersion.findFirst
      .mockResolvedValueOnce({ id: 'profile_open', rules: [] })
      .mockResolvedValueOnce({ id: 'profile_overlapping' });

    await expect(
      caller().activate({
        ...base,
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
        replaceOpenProfile: true,
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    expect(db.restaurantTaxRuleVersion.updateMany).not.toHaveBeenCalled();
    expect(db.restaurantTaxProfileVersion.update).not.toHaveBeenCalled();
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it('preserves legacy idempotency hashes when replacement is explicitly disabled', async () => {
    db.restaurantTaxProfileVersion.findUnique.mockResolvedValue({
      id: 'profile_1',
      activationPayloadHash: 'placeholder',
      rules: [],
    });
    const firstInput = {
      ...base,
      profileId: 'PK-ICT-RESTAURANT',
      eligibilityConfirmations: ['ictNoRefund', 'ictNoInputTaxCreditOrAdjustment'],
      replaceOpenProfile: false,
    };
    const payload = {
      branchId: firstInput.branchId,
      profileId: firstInput.profileId,
      effectiveFrom: firstInput.effectiveFrom,
      accountantConfirmation: true,
      approvalReference: firstInput.approvalReference,
      eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
    };
    db.restaurantTaxProfileVersion.findUnique.mockResolvedValue({
      id: 'profile_1',
      activationPayloadHash: (await import('node:crypto'))
        .createHash('sha256')
        .update(JSON.stringify(payload))
        .digest('hex'),
      rules: [],
    });
    await expect(caller().activate(firstInput)).resolves.toMatchObject({ id: 'profile_1' });
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it('conflicts when an idempotency key is reused with a different payload', async () => {
    db.restaurantTaxProfileVersion.findUnique.mockResolvedValue({
      id: 'profile_1',
      activationPayloadHash: '0'.repeat(64),
      rules: [],
    });
    await expect(
      caller().activate({
        ...base,
        profileId: 'PK-ICT-RESTAURANT',
        eligibilityConfirmations: ['ictNoInputTaxCreditOrAdjustment', 'ictNoRefund'],
      })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
  });

  it('publishes three canonical customer-supplied rules at branch-local midnight', async () => {
    db.restaurantBranch.findUnique.mockResolvedValue({
      id: 'branch_1',
      timezone: 'Asia/Karachi',
      active: true,
    });
    await caller().publishCustom({
      branchId: 'branch_1',
      profileName: 'Accountant profile',
      jurisdictionCode: 'PK-SD',
      effectiveFrom: '2030-07-01',
      priceMode: 'INCLUSIVE',
      rates: [
        { paymentCategory: 'OTHER', rate: '0.160000' },
        { paymentCategory: 'CASH', rate: '0.150000' },
        { paymentCategory: 'CARD', rate: '0.050000' },
      ],
      approvalReference: 'Memo 84',
      accountantConfirmation: true,
      replaceOpenProfile: false,
      idempotencyKey: 'custom-key-84',
    });
    expect(db.restaurantTaxProfileVersion.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          profileName: 'Accountant profile',
          jurisdictionCode: 'PK-SD',
          evidenceKind: 'CUSTOMER_SUPPLIED',
          effectiveFrom: new Date('2030-06-30T19:00:00.000Z'),
          rules: {
            create: expect.arrayContaining([
              expect.objectContaining({ paymentCategory: 'CASH', rate: '0.150000' }),
              expect.objectContaining({ paymentCategory: 'CARD', rate: '0.050000' }),
              expect.objectContaining({ paymentCategory: 'OTHER', rate: '0.160000' }),
            ]),
          },
        }),
      })
    );
  });

  it('rejects missing, duplicate, unknown, and out-of-range custom categories before writes', async () => {
    const request = {
      branchId: 'branch_1',
      profileName: 'Invalid profile',
      jurisdictionCode: 'PK-SD' as const,
      effectiveFrom: '2030-07-01',
      priceMode: 'EXCLUSIVE' as const,
      approvalReference: 'Memo 85',
      accountantConfirmation: true as const,
      replaceOpenProfile: false,
      idempotencyKey: 'custom-key-85',
    };
    await expect(
      caller().publishCustom({
        ...request,
        rates: [
          { paymentCategory: 'CASH', rate: '0.15' },
          { paymentCategory: 'CASH', rate: '0.15' },
          { paymentCategory: 'WIRE', rate: '1.01' },
        ],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(db.restaurantTaxProfileVersion.create).not.toHaveBeenCalled();
  });

  it('returns the saved tax end on an identical retry crossing local midnight', async () => {
    const r = caller();
    const command = {
      branchId: 'branch_1',
      profileVersionId: 'profile_1',
      effectiveTo: '2026-06-02',
    };
    const open = {
      id: 'profile_1',
      effectiveFrom: new Date('2026-05-01T00:00:00Z'),
      effectiveTo: null,
      rules: [],
    };
    const ended = { ...open, effectiveTo: new Date('2026-06-01T19:00:00Z') };
    db.restaurantTaxProfileVersion.findFirst.mockResolvedValueOnce(open).mockResolvedValue(ended);
    db.restaurantTaxProfileVersion.update.mockResolvedValue(ended);
    vi.setSystemTime(new Date('2026-06-01T18:59:57Z'));
    await expect(r.scheduleEnd(command)).resolves.toEqual(ended);
    vi.setSystemTime(new Date('2026-06-01T18:59:58Z'));
    await expect(r.scheduleEnd(command)).resolves.toEqual(ended);
    vi.setSystemTime(new Date('2026-06-01T19:00:01Z'));
    await expect(r.scheduleEnd(command)).resolves.toEqual(ended);
    expect(db.restaurantTaxProfileVersion.update).toHaveBeenCalledTimes(1);
    expect(db.restaurantTaxRuleVersion.updateMany).toHaveBeenCalledTimes(1);

    // The same instant is already too late for a new schedule.
    db.restaurantTaxProfileVersion.findFirst.mockResolvedValue(open);
    await expect(r.scheduleEnd(command)).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(db.restaurantTaxProfileVersion.update).toHaveBeenCalledTimes(1);
    expect(db.restaurantTaxRuleVersion.updateMany).toHaveBeenCalledTimes(1);
  });
});
