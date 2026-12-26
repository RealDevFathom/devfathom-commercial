import { describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { pointsForNetPaid, redemptionFor } from '@/lib/commerce/loyalty-arithmetic';

import {
  accrueSalePoints,
  linkCustomerToSale,
  PharmacyLoyaltyError,
  readCustomerSnapshot,
  restoreRefundedLoyaltyPoints,
} from './customer-loyalty';

const scope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'cashier-a' };

const programVersion = (rule: Partial<Record<string, unknown>> = {}) => ({
  id: 'program-1',
  version: 1,
  earnMode: 'PERCENT_OF_SPEND',
  earnPoints: 1,
  perSpendMinor: 100,
  ...rule,
});

/** An owner-set program version and a customer whose LOYALTY consent stands. */
function earningFixture(
  options: { program?: ReturnType<typeof programVersion> | null; granted?: boolean } = {}
) {
  return {
    $queryRaw: vi
      .fn()
      .mockResolvedValueOnce([{ id: 'patient-a' }])
      .mockResolvedValueOnce([{ patientId: 'patient-a' }]),
    pharmacyLoyaltyProgramVersion: {
      findFirst: vi
        .fn()
        .mockResolvedValue(options.program === undefined ? programVersion() : options.program),
    },
    pharmacyCustomer: { findFirst: vi.fn().mockResolvedValue({ patientId: 'patient-a' }) },
    patientConsent: {
      findMany: vi.fn().mockResolvedValue([
        {
          granted: options.granted ?? true,
          revokedAt: null,
          recordedAt: new Date('2026-01-01T00:00:00.000Z'),
        },
      ]),
    },
  };
}

/** DEV-764: refund restoration takes the per-customer lock; these reads let it succeed. */
const customerLock = () => ({
  $queryRaw: vi.fn(async (query: { strings: readonly string[] }) =>
    query.strings.join('').includes('pharmacy_patients')
      ? [{ id: 'patient-a' }]
      : [{ patientId: 'patient-a' }]
  ),
  pharmacyCustomer: { findFirst: vi.fn().mockResolvedValue({ patientId: 'patient-a' }) },
});

describe('CRM-L01 pharmacy loyalty', () => {
  it('refuses to reassign a shop sale even when the cashier normally may link a customer', async () => {
    const db = {
      ...earningFixture(),
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'sale-a',
          customerId: 'buyer',
          customerOrder: { shopOrder: { id: 'request' } },
          tenders: [],
        }),
      },
    };
    await expect(
      linkCustomerToSale(db as never, scope, {
        saleId: 'sale-a',
        patientId: 'patient-a',
        displayName: 'Ayesha',
      })
    ).rejects.toEqual(new PharmacyLoyaltyError('SALE_ALREADY_LINKED'));
  });

  it('#2397 refuses a stale Khata link under the bill lock without replacing the customer', async () => {
    const db = {
      ...earningFixture(),
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({ id: 'sale-a', customerId: 'other', tenders: [] }),
        update: vi.fn(),
      },
      pharmacyCustomer: { upsert: vi.fn() },
    };
    await expect(
      linkCustomerToSale(db as never, scope, {
        saleId: 'sale-a',
        patientId: 'patient-a',
        displayName: 'Ayesha',
        onlyIfUnlinked: true,
      })
    ).rejects.toEqual(new PharmacyLoyaltyError('SALE_ALREADY_LINKED'));
    expect(db.$queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      db.pharmacySale.findFirst.mock.invocationCallOrder[0]!
    );
    expect(db.pharmacyCustomer.upsert).not.toHaveBeenCalled();
    expect(db.pharmacySale.update).not.toHaveBeenCalled();
  });

  it('links a retail customer only with current purpose-specific LOYALTY consent', async () => {
    const update = vi.fn();
    const db = {
      patientConsent: {
        findMany: vi.fn().mockResolvedValue([
          {
            granted: false,
            revokedAt: new Date(),
            recordedAt: new Date('2026-01-01T00:00:00.000Z'),
          },
        ]),
      },
      pharmacySale: { findFirst: vi.fn(), update },
      pharmacyCustomer: { upsert: vi.fn() },
    };
    await expect(
      linkCustomerToSale(db as never, scope, {
        saleId: 'sale-a',
        patientId: 'patient-a',
        displayName: 'Retail name',
      })
    ).rejects.toEqual(new PharmacyLoyaltyError('LOYALTY_CONSENT_REQUIRED'));
    expect(db.patientConsent.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ purpose: 'LOYALTY', organizationId: 'org-a' }),
        orderBy: [{ channel: 'asc' }, { version: 'desc' }, { id: 'asc' }],
        distinct: ['channel'],
      })
    );
    expect(update).not.toHaveBeenCalled();
  });

  it('accrues whole points from net paid excluding loyalty tender', async () => {
    expect(pointsForNetPaid(10_099)).toBe(100);
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: 'earn-a', ...data }));
    const db = {
      // DEV-746: earning needs an owner-set rate and current consent; 1 point per PKR 1 here.
      ...earningFixture(),
      pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'sale-a',
          customerId: 'customer-a',
          tenders: [
            { type: 'CASH', amountMinor: 10_099 },
            { type: 'LOYALTY', amountMinor: 500 },
          ],
        }),
      },
    };
    await accrueSalePoints(db as never, scope, 'sale-a');
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ points: 100, netPaidMinor: 10_099, kind: 'EARN' }),
    });
  });

  describe('DEV-746 owner-set earning rate', () => {
    const saleWith = (tenders: Array<{ type: string; amountMinor: number }>) => ({
      findFirst: vi.fn().mockResolvedValue({ id: 'sale-a', customerId: 'customer-a', tenders }),
    });

    it('earns at the current program version and stamps it on the entry', async () => {
      const create = vi.fn().mockImplementation(async ({ data }) => ({ id: 'earn-a', ...data }));
      const db = {
        ...earningFixture({
          program: programVersion({ id: 'program-2', earnPoints: 200, perSpendMinor: 1_000_000 }),
        }),
        pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
        pharmacySale: saleWith([{ type: 'CASH', amountMinor: 250_000 }]),
      };
      await accrueSalePoints(db as never, scope, 'sale-a');
      // 2% of PKR 2,500 is PKR 50 = 50 points, not the 2,500 the fixed 1:1 curve paid.
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({
          kind: 'EARN',
          points: 50,
          netPaidMinor: 250_000,
          programVersionId: 'program-2',
        }),
      });
    });

    it('earns nothing on khata (CREDIT) at sale time', async () => {
      const create = vi.fn().mockImplementation(async ({ data }) => ({ id: 'earn-a', ...data }));
      const db = {
        ...earningFixture(),
        pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
        pharmacySale: saleWith([
          { type: 'CASH', amountMinor: 1_000 },
          { type: 'CREDIT', amountMinor: 9_000 },
        ]),
      };
      await accrueSalePoints(db as never, scope, 'sale-a');
      expect(create).toHaveBeenCalledWith({
        data: expect.objectContaining({ points: 10, netPaidMinor: 1_000 }),
      });
      create.mockClear();
      const creditOnly = {
        ...earningFixture(),
        pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
        pharmacySale: saleWith([{ type: 'CREDIT', amountMinor: 9_000 }]),
      };
      await expect(accrueSalePoints(creditOnly as never, scope, 'sale-a')).resolves.toBeNull();
      expect(create).not.toHaveBeenCalled();
    });

    it('earns nothing until the owner sets a rate', async () => {
      const create = vi.fn();
      const db = {
        ...earningFixture({ program: null }),
        pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
        pharmacySale: saleWith([{ type: 'CASH', amountMinor: 10_000 }]),
      };
      await expect(accrueSalePoints(db as never, scope, 'sale-a')).resolves.toBeNull();
      expect(create).not.toHaveBeenCalled();
    });

    it('earns nothing once the customer has withdrawn loyalty consent', async () => {
      const create = vi.fn();
      const db = {
        ...earningFixture({ granted: false }),
        pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
        pharmacySale: saleWith([{ type: 'CASH', amountMinor: 10_000 }]),
      };
      await expect(accrueSalePoints(db as never, scope, 'sale-a')).resolves.toBeNull();
      expect(db.patientConsent.findMany).toHaveBeenCalledWith(
        expect.objectContaining({
          where: { organizationId: 'org-a', patientId: 'patient-a', purpose: 'LOYALTY' },
        })
      );
      expect(create).not.toHaveBeenCalled();
    });
  });

  it('earns nothing while the member is deactivated (DEV-764)', async () => {
    const create = vi.fn();
    const fixture = earningFixture();
    fixture.pharmacyCustomer.findFirst.mockResolvedValue({
      patientId: 'patient-a',
      loyaltyActive: false,
    });
    const db = {
      ...fixture,
      pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'sale-a',
          customerId: 'customer-a',
          tenders: [{ type: 'CASH', amountMinor: 10_000 }],
        }),
      },
    };
    await expect(accrueSalePoints(db as never, scope, 'sale-a')).resolves.toBeNull();
    expect(create).not.toHaveBeenCalled();
  });

  it('replays an existing earn without appending another ledger row', async () => {
    const prior = { id: 'earn-a', points: 12, idempotencyKey: 'loyalty:earn:sale-a' };
    const create = vi.fn();
    const db = {
      pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(prior), create },
    };
    await expect(accrueSalePoints(db as never, scope, 'sale-a')).resolves.toMatchObject({
      id: 'earn-a',
      replayed: true,
    });
    expect(create).not.toHaveBeenCalled();
  });

  it('rejects insufficient points and caps redemption at outstanding sale value', () => {
    expect(() =>
      redemptionFor({ requestedPoints: 11, availablePoints: 10, outstandingMinor: 5_000 })
    ).toThrow('INSUFFICIENT_POINTS');
    expect(
      redemptionFor({ requestedPoints: 50, availablePoints: 50, outstandingMinor: 1_275 })
    ).toEqual({ points: 12, amountMinor: 1_200 });
  });

  it('restores refunded loyalty points once with an auditable refund link', async () => {
    let created: Record<string, unknown> | null = null;
    const create = vi.fn().mockImplementation(async ({ data }) => {
      created = { id: 'offset-a', ...data };
      return created;
    });
    const db = {
      ...customerLock(),
      pharmacyLoyaltyPointsEntry: {
        findUnique: vi.fn().mockImplementation(async () => created),
        findFirst: vi.fn().mockResolvedValue({ points: -20, tender: { amountMinor: 2_000 } }),
        aggregate: vi.fn().mockResolvedValue({ _sum: { points: 5 } }),
        // DEV-764: the ledger replay for restored points; no lot has expired.
        findMany: vi.fn().mockResolvedValue([]),
        create,
      },
      pharmacyRefund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amountMinor: 2_000 } }),
      },
    };
    const input = {
      refundId: 'refund-a',
      tenderId: 'tender-a',
      saleId: 'sale-a',
      customerId: 'customer-a',
    };
    const first = await restoreRefundedLoyaltyPoints(db as never, scope, input);
    const replay = await restoreRefundedLoyaltyPoints(db as never, scope, input);
    expect(first).toMatchObject({
      kind: 'REFUND',
      points: 15,
      refundId: 'refund-a',
      tenderId: 'tender-a',
      replayed: false,
    });
    expect(replay).toMatchObject({ id: 'offset-a', replayed: true });
    expect(create).toHaveBeenCalledTimes(1);
  });

  it('returns counter history, points and khata visibility without patient fields', async () => {
    const db = {
      // No branch bound: the points balance reads every branch of the tenant.
      $queryRaw: vi.fn(async () => [{ branchId: null }]),
      pharmacyCustomer: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'customer-a',
          displayName: 'Retail name',
          phoneLast4: '1234',
          creditLimitMinor: 20_000,
        }),
      },
      pharmacyLoyaltyPointsEntry: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { points: 35 } }),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      pharmacySale: {
        findMany: vi.fn().mockResolvedValue([
          {
            id: 'sale-a',
            receiptNumber: 7,
            completedAt: new Date('2026-09-04T10:00:00Z'),
            lines: [{ quantity: 2, unitPriceMinor: 500, grossMinor: 1000, discountMinor: 100 }],
            tenders: [{ type: 'CREDIT', amountMinor: 900, refunds: [{ amountMinor: 100 }] }],
          },
        ]),
      },
    };
    const snapshot = await readCustomerSnapshot(
      {
        ...db,
        pharmacyLoyaltyProgramVersion: earningFixture({ program: null })
          .pharmacyLoyaltyProgramVersion,
      } as never,
      scope,
      'customer-a'
    );
    expect(snapshot).toMatchObject({
      pointsBalance: 35,
      earnRateSet: false,
      creditBalanceMinor: 800,
      availableCreditMinor: 19_200,
      history: [{ receiptNumber: 7, totalMinor: 900 }],
    });
    expect(JSON.stringify(snapshot)).not.toMatch(/patient|cnic|prescription/i);
    await expect(
      readCustomerSnapshot(
        {
          ...db,
          pharmacyLoyaltyProgramVersion: earningFixture().pharmacyLoyaltyProgramVersion,
        } as never,
        scope,
        'customer-a'
      )
    ).resolves.toMatchObject({ pointsBalance: 35, earnRateSet: true });
    expect(db.pharmacySale.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expect.objectContaining({ organizationId: 'org-a', branchId: 'branch-a' }),
      })
    );
    // DEV-764: purchases stay this branch's; points are one balance across branches.
    expect(db.pharmacyLoyaltyPointsEntry.aggregate).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', customerId: 'customer-a' },
      _sum: { points: true },
    });
    expect(snapshot.loyaltyActive).toBe(true);
  });

  it('DEV-909: limits the points history to the visible branches, never the shared balance', async () => {
    const db = {
      $queryRaw: vi.fn(async () => [{ branchId: null }]),
      pharmacyCustomer: {
        findFirst: vi.fn().mockResolvedValue({ id: 'customer-a', creditLimitMinor: 0 }),
      },
      pharmacyLoyaltyPointsEntry: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { points: 300 } }),
        findMany: vi.fn().mockResolvedValue([]),
        count: vi.fn().mockResolvedValue(0),
      },
      pharmacySale: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyLoyaltyProgramVersion: earningFixture().pharmacyLoyaltyProgramVersion,
    };
    const listed = (extra: object = {}) => ({
      organizationId: 'org-a',
      customerId: 'customer-a',
      ...extra,
      NOT: { kind: 'EXPIRY', points: 0 },
    });
    await expect(
      readCustomerSnapshot(db as never, scope, 'customer-a', 1, ['branch-a', 'branch-c'])
    ).resolves.toMatchObject({ pointsBalance: 300 });
    const mine = { branchId: { in: ['branch-a', 'branch-c'] } };
    expect(db.pharmacyLoyaltyPointsEntry.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: listed(mine) })
    );
    expect(db.pharmacyLoyaltyPointsEntry.count).toHaveBeenCalledWith({ where: listed(mine) });
    expect(db.pharmacyLoyaltyPointsEntry.aggregate).toHaveBeenCalledWith({
      where: { organizationId: 'org-a', customerId: 'customer-a' },
      _sum: { points: true },
    });
    // Without a branch list (the owner, or the customer's own portal) every branch is listed.
    await readCustomerSnapshot(db as never, scope, 'customer-a');
    expect(db.pharmacyLoyaltyPointsEntry.findMany).toHaveBeenLastCalledWith(
      expect.objectContaining({ where: listed() })
    );
    expect(db.pharmacyLoyaltyPointsEntry.count).toHaveBeenLastCalledWith({ where: listed() });
  });
});

describe('DEV-764 expiry dates and value-true refund restoration', () => {
  const saleWith = (tenders: Array<{ type: string; amountMinor: number }>) => ({
    findFirst: vi.fn().mockResolvedValue({ id: 'sale-a', customerId: 'customer-a', tenders }),
  });

  it('dates an earned lot from the expiry period of the version in force', async () => {
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: 'earn-a', ...data }));
    const db = {
      ...earningFixture({ program: programVersion({ expiryDays: 90 }) }),
      pharmacyLoyaltyPointsEntry: { findUnique: vi.fn().mockResolvedValue(null), create },
      pharmacySale: saleWith([{ type: 'CASH', amountMinor: 1_000 }]),
    };
    const before = Date.now();
    await accrueSalePoints(db as never, scope, 'sale-a');
    const expiresAt = create.mock.calls[0]![0].data.expiresAt as Date;
    expect(expiresAt.getTime()).toBeGreaterThanOrEqual(before + 90 * 86_400_000);
    expect(expiresAt.getTime()).toBeLessThanOrEqual(Date.now() + 90 * 86_400_000);

    const neverCreate = vi.fn().mockImplementation(async ({ data }) => ({ id: 'earn-b', ...data }));
    const never = {
      ...earningFixture(),
      pharmacyLoyaltyPointsEntry: {
        findUnique: vi.fn().mockResolvedValue(null),
        create: neverCreate,
      },
      pharmacySale: saleWith([{ type: 'CASH', amountMinor: 1_000 }]),
    };
    await accrueSalePoints(never as never, scope, 'sale-a');
    expect(neverCreate.mock.calls[0]![0].data.expiresAt).toBeNull();
  });

  it('restores refunded points at the value they were redeemed at', async () => {
    const create = vi.fn().mockImplementation(async ({ data }) => ({ id: 'offset-a', ...data }));
    const db = {
      ...customerLock(),
      pharmacyLoyaltyPointsEntry: {
        findUnique: vi.fn().mockResolvedValue(null),
        // 20 points redeemed at PKR 2.50 each for PKR 50.
        findFirst: vi.fn().mockResolvedValue({ points: -20, tender: { amountMinor: 5_000 } }),
        aggregate: vi.fn().mockResolvedValue({ _sum: { points: null } }),
        findMany: vi.fn().mockResolvedValue([]),
        create,
      },
      pharmacyRefund: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { amountMinor: 2_500 } }),
      },
    };
    await restoreRefundedLoyaltyPoints(db as never, scope, {
      refundId: 'refund-a',
      tenderId: 'tender-a',
      saleId: 'sale-a',
      customerId: 'customer-a',
    });
    // Half the money back is half the points back: 10, not the 25 a PKR 1 value would give.
    expect(create).toHaveBeenCalledWith({
      data: expect.objectContaining({ kind: 'REFUND', points: 10 }),
    });
  });
});
