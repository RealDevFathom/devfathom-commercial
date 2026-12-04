import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { earnKhataCollectionPoints, khataEarnKey, khataEarnRetained } from './loyalty-khata-earn';

const { currentProgram, hasConsent } = vi.hoisted(() => ({
  currentProgram: vi.fn(),
  hasConsent: vi.fn(),
}));
vi.mock('./loyalty-program', () => ({
  currentLoyaltyProgram: currentProgram,
  hasLoyaltyEarningConsent: hasConsent,
}));

const scope = { organizationId: 'org-synthetic', branchId: 'branch-main', actorId: 'cashier' };
const payment = { id: 'payment-1', settlesChargeId: 'khata:tender-credit', amountMinor: 600 };
const step = { earnMode: 'POINTS_PER_SPEND_STEP', earnPoints: 1, perSpendMinor: 1000 };
const percent = { ...step, earnMode: 'PERCENT_OF_SPEND', earnPoints: 2 };
const program = { ...step, id: 'program-2', khataEarns: true, expiryDays: null as number | null };
const tender = {
  id: 'tender-credit',
  saleId: 'sale-original',
  amountMinor: 2500,
  sale: { customerId: 'customer-original' },
  refunds: [] as Array<{ amountMinor: number }>,
};

function fixture() {
  currentProgram.mockReset().mockResolvedValue(program);
  hasConsent.mockReset().mockResolvedValue(true);
  const findPrior = vi.fn().mockResolvedValue(null);
  const findLegacy = vi.fn().mockResolvedValue(null);
  const findTender = vi.fn().mockResolvedValue(tender);
  const aggregate = vi.fn().mockResolvedValue({ _sum: { amountMinor: 500 } });
  const create = vi.fn(async ({ data }: { data: object }) => ({ id: 'new-lot', ...data }));
  const db = {
    pharmacyLoyaltyPointsEntry: { findUnique: findPrior, findFirst: findLegacy, create },
    pharmacyTender: { findFirst: findTender },
    pharmacyKhataEvent: { aggregate },
  } as unknown as ScopedDb;
  return { db, findPrior, findLegacy, findTender, aggregate, create };
}

afterEach(() => vi.useRealTimers());

describe('earnKhataCollectionPoints', () => {
  it('earns the threshold-crossing difference for the original customer under the current program', async () => {
    const { db, findPrior, findLegacy, findTender, aggregate, create } = fixture();
    const result = await earnKhataCollectionPoints(db, scope, [payment]);
    expect(currentProgram).toHaveBeenCalledExactlyOnceWith(db, scope.organizationId);
    expect(findPrior).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId_idempotencyKey: {
          organizationId: scope.organizationId,
          idempotencyKey: 'loyalty:khata-earn:payment-1',
        },
      },
    });
    expect(findTender).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          id: tender.id,
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          type: 'CREDIT',
        },
      })
    );
    expect(findLegacy).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        where: {
          organizationId: scope.organizationId,
          branchId: scope.branchId,
          saleId: tender.saleId,
          kind: 'EARN',
          programVersionId: null,
        },
      })
    );
    expect(aggregate).toHaveBeenCalledExactlyOnceWith({
      where: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        kind: 'PAYMENT',
        settlesChargeId: payment.settlesChargeId,
        id: { not: payment.id },
        NOT: { id: { startsWith: 'khata-refund:' } },
      },
      _sum: { amountMinor: true },
    });
    expect(hasConsent).toHaveBeenCalledExactlyOnceWith(
      db,
      scope.organizationId,
      'customer-original'
    );
    const data = {
      ...scope,
      customerId: 'customer-original',
      saleId: tender.saleId,
      tenderId: tender.id,
      kind: 'KHATA_EARN',
      points: 1,
      netPaidMinor: 600,
      earnStartMinor: 500,
      programVersionId: program.id,
      expiresAt: null,
      idempotencyKey: 'loyalty:khata-earn:payment-1',
    };
    expect(create).toHaveBeenCalledExactlyOnceWith({ data });
    expect(result).toEqual([{ id: 'new-lot', ...data }]);
  });

  it('ignores an empty batch and allocations with no qualifying charge without reading the program', async () => {
    const { db, create } = fixture();
    await expect(earnKhataCollectionPoints(db, scope, [])).resolves.toEqual([]);
    await expect(
      earnKhataCollectionPoints(db, scope, [
        { ...payment, settlesChargeId: null },
        { ...payment, settlesChargeId: '' },
        { ...payment, settlesChargeId: 'manual-charge' },
      ])
    ).resolves.toEqual([]);
    expect(currentProgram).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it.each([null, { ...program, khataEarns: false }])(
    'refuses a missing or disabled program (%j)',
    async (rule) => {
      const { db, findPrior, create } = fixture();
      currentProgram.mockResolvedValue(rule);
      await expect(earnKhataCollectionPoints(db, scope, [payment])).resolves.toEqual([]);
      expect(findPrior).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('skips a previously earned payment but processes the next allocation', async () => {
    const { db, findPrior, findTender, create } = fixture();
    findPrior.mockResolvedValueOnce({ id: 'existing-lot' });
    const next = { ...payment, id: 'payment-2' };
    expect(khataEarnKey(payment.id)).not.toBe(khataEarnKey(next.id));
    await expect(earnKhataCollectionPoints(db, scope, [payment, next])).resolves.toHaveLength(1);
    expect(findTender).toHaveBeenCalledTimes(1);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ idempotencyKey: 'loyalty:khata-earn:payment-2' }),
    });
  });

  it.each([null, { ...tender, sale: { customerId: null } }])(
    'requires a credit tender with a sale customer (%j)',
    async (row) => {
      const { db, findTender, findLegacy, create } = fixture();
      findTender.mockResolvedValue(row);
      await expect(earnKhataCollectionPoints(db, scope, [payment])).resolves.toEqual([]);
      expect(findLegacy).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('does not earn twice for a sale covered by legacy earning', async () => {
    const { db, findLegacy, aggregate, create } = fixture();
    findLegacy.mockResolvedValue({ id: 'legacy-earn' });
    await expect(earnKhataCollectionPoints(db, scope, [payment])).resolves.toEqual([]);
    expect(aggregate).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('does not create a points lot without current earning consent', async () => {
    const { db, create } = fixture();
    hasConsent.mockResolvedValue(false);
    await expect(earnKhataCollectionPoints(db, scope, [payment])).resolves.toEqual([]);
    expect(hasConsent).toHaveBeenCalledExactlyOnceWith(
      db,
      scope.organizationId,
      tender.sale.customerId
    );
    expect(create).not.toHaveBeenCalled();
  });

  it.each([
    { label: 'zero payment', amount: 0, before: 500, refunds: 0 },
    { label: 'negative payment', amount: -1, before: 500, refunds: 0 },
    { label: 'one minor unit below the earning threshold', amount: 499, before: 500, refunds: 0 },
    { label: 'exactly exhausted cap', amount: 1000, before: 2500, refunds: 0 },
    { label: 'collections already above the cap', amount: 1000, before: 3500, refunds: 0 },
    { label: 'fully refunded tender', amount: 1000, before: 0, refunds: 2500 },
    { label: 'refunds above tender amount', amount: 1000, before: 0, refunds: 2501 },
  ])('does not create a lot for $label', async ({ amount, before, refunds }) => {
    const { db, aggregate, findTender, create } = fixture();
    aggregate.mockResolvedValue({ _sum: { amountMinor: before } });
    findTender.mockResolvedValue({ ...tender, refunds: [{ amountMinor: refunds }] });
    await expect(
      earnKhataCollectionPoints(db, scope, [{ ...payment, amountMinor: amount }])
    ).resolves.toEqual([]);
    expect(hasConsent).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('limits the basis to what is still owed after all refunds', async () => {
    const { db, findTender, create } = fixture();
    findTender.mockResolvedValue({
      ...tender,
      refunds: [{ amountMinor: 700 }, { amountMinor: 800 }],
    });
    await earnKhataCollectionPoints(db, scope, [{ ...payment, amountMinor: 3000 }]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({ points: 1, netPaidMinor: 500, earnStartMinor: 500 }),
    });
  });

  it('defaults the first payment to zero prior spend and rounds down at the maximum stored tender', async () => {
    const { db, findTender, aggregate, create } = fixture();
    const maxMinor = 2_147_483_647;
    currentProgram.mockResolvedValue({ ...program, ...percent });
    findTender.mockResolvedValue({ ...tender, amountMinor: maxMinor });
    aggregate.mockResolvedValue({ _sum: { amountMinor: null } });
    await earnKhataCollectionPoints(db, scope, [{ ...payment, amountMinor: maxMinor }]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        points: 4_294_967,
        netPaidMinor: maxMinor,
        earnStartMinor: 0,
      }),
    });
  });

  it.each([1, 3650])('sets the expiry exactly %i days after earning', async (expiryDays) => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const now = new Date('2026-03-07T23:59:59.999Z');
    vi.setSystemTime(now);
    const { db, create } = fixture();
    currentProgram.mockResolvedValue({ ...program, expiryDays });
    await earnKhataCollectionPoints(db, scope, [payment]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        expiresAt: new Date(now.getTime() + expiryDays * 86_400_000),
      }),
    });
  });
});

describe('khataEarnRetained', () => {
  const earns = [
    { points: 2, netPaidMinor: 1000, earnStartMinor: 1000, rule: percent },
    { points: 1, netPaidMinor: 1000, earnStartMinor: 0, rule: step },
  ];

  it('keeps each historical rate and returns per-lot results in input order', () => {
    expect(khataEarnRetained(earns, 1499)).toEqual({
      earnedPoints: 3,
      retainedPoints: 1,
      retainedMinor: 1499,
      retainedByEarn: [0, 1],
    });
    expect(khataEarnRetained(earns, 1500)).toEqual({
      earnedPoints: 3,
      retainedPoints: 2,
      retainedMinor: 1500,
      retainedByEarn: [1, 1],
    });
  });

  it.each([0, -1])('retains nothing at cap %i', (cap) => {
    expect(khataEarnRetained(earns, cap)).toEqual({
      earnedPoints: 3,
      retainedPoints: 0,
      retainedMinor: 0,
      retainedByEarn: [0, 0],
    });
  });

  it('returns zero totals and no lot results for an empty list', () => {
    expect(khataEarnRetained([], 1000)).toEqual({
      earnedPoints: 0,
      retainedPoints: 0,
      retainedMinor: 0,
      retainedByEarn: [],
    });
  });

  it('does not retain more than the stored points or money at the maximum cap', () => {
    expect(khataEarnRetained([{ ...earns[0]!, points: 1 }], 2_147_483_647)).toEqual({
      earnedPoints: 1,
      retainedPoints: 1,
      retainedMinor: 1000,
      retainedByEarn: [1],
    });
  });
});
