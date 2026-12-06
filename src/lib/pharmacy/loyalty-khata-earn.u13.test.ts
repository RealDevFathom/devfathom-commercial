import { describe, expect, it, vi } from 'vitest';

import { earnKhataCollectionPoints, khataEarnKey, khataEarnRetained } from './loyalty-khata-earn';

vi.mock('./loyalty-program', async (original) => ({
  ...(await original<typeof import('./loyalty-program')>()),
  hasLoyaltyEarningConsent: vi.fn(async () => true),
}));

type Payment = Parameters<typeof earnKhataCollectionPoints>[2][number];
type Earn = Parameters<typeof khataEarnRetained>[0][number];

const scope = Object.freeze({
  organizationId: 'org-u13',
  branchId: 'branch-u13',
  actorId: 'actor-u13',
});
const chargeId = 'khata:tender-u13';
const payment = (amountMinor: number, settlesChargeId: Payment['settlesChargeId'] = chargeId) => ({
  id: 'payment-u13',
  settlesChargeId,
  amountMinor,
});
const percent = Object.freeze({
  earnMode: 'PERCENT_OF_SPEND',
  earnPoints: 200,
  perSpendMinor: 1_000_000,
});
const step = Object.freeze({
  earnMode: 'POINTS_PER_SPEND_STEP',
  earnPoints: 2,
  perSpendMinor: 1_000,
});
const largeStep = Object.freeze({
  earnMode: 'POINTS_PER_SPEND_STEP',
  earnPoints: 1,
  perSpendMinor: 1_000_000_000,
});
const lastStep = 9_007_199_000_000_000;
const maxMinor = Number.MAX_SAFE_INTEGER;
const nearMaxStart = lastStep - 1;

function fixture({
  rule = percent,
  tenderMinor = 20_000,
  collectedMinor = null,
}: {
  rule?: Earn['rule'];
  tenderMinor?: number;
  collectedMinor?: number | null;
} = {}) {
  const program = Object.freeze({ ...rule, id: 'program-u13', khataEarns: true, expiryDays: null });
  const tender = Object.freeze({
    id: 'tender-u13',
    saleId: 'sale-u13',
    sale: Object.freeze({ customerId: 'customer-u13' }),
    amountMinor: tenderMinor,
    refunds: Object.freeze([]),
  });
  const db = {
    pharmacyLoyaltyProgramVersion: { findFirst: vi.fn().mockResolvedValue(program) },
    pharmacyTender: { findFirst: vi.fn().mockResolvedValue(tender) },
    pharmacyKhataEvent: {
      aggregate: vi
        .fn()
        .mockResolvedValue(Object.freeze({ _sum: Object.freeze({ amountMinor: collectedMinor }) })),
    },
    pharmacyLoyaltyPointsEntry: {
      findUnique: vi.fn().mockResolvedValue(null),
      findFirst: vi.fn().mockResolvedValue(null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'entry-u13',
        ...data,
      })),
    },
  };
  return { db, scopedDb: db as unknown as Parameters<typeof earnKhataCollectionPoints>[0] };
}

describe('khataEarnKey', () => {
  it.each([
    ['payment ID', 'payment-u13', 'loyalty:khata-earn:payment-u13'],
    ['empty ID', '', 'loyalty:khata-earn:'],
    ['namespaced ID', 'u13:payment:2', 'loyalty:khata-earn:u13:payment:2'],
  ])('preserves the %s in the payment key', (_, id, expected) => {
    expect(khataEarnKey(id)).toBe(expected);
  });
});

describe('earnKhataCollectionPoints', () => {
  it.each([
    { name: 'an empty list', payments: [] },
    { name: 'a credit sale without a settled charge', payments: [payment(10_000, null)] },
    {
      name: 'a payment toward a different kind of charge',
      payments: [payment(10_000, 'opening:u13')],
    },
    { name: 'an empty settlement reference', payments: [payment(10_000, '')] },
  ])('does not query or earn for $name', async ({ payments }) => {
    const { db, scopedDb } = fixture();
    const before = structuredClone(payments);
    const input = Object.freeze(payments.map((row) => Object.freeze(row)));
    await expect(earnKhataCollectionPoints(scopedDb, scope, input)).resolves.toEqual([]);
    expect(input).toEqual(before);
    expect(db.pharmacyLoyaltyProgramVersion.findFirst).not.toHaveBeenCalled();
    expect(db.pharmacyLoyaltyPointsEntry.create).not.toHaveBeenCalled();
  });

  it.each([
    {
      name: 'a first partial payment below the whole-point threshold',
      amountMinor: 4_999,
      collectedMinor: null,
      points: 0,
    },
    {
      name: 'a first partial payment with fractional points rounded down',
      amountMinor: 5_001,
      collectedMinor: null,
      points: 1,
    },
    {
      name: 'a one-paisa installment that crosses a whole-point threshold',
      amountMinor: 1,
      collectedMinor: 4_999,
      points: 1,
    },
    {
      name: 'a payment ending at the maximum safe paisa amount',
      amountMinor: maxMinor - nearMaxStart,
      collectedMinor: nearMaxStart,
      tenderMinor: maxMinor,
      rule: largeStep,
      points: 1,
    },
  ])('handles $name without changing the payments or scope', async (scenario) => {
    const { db, scopedDb } = fixture(scenario);
    const payments = [payment(scenario.amountMinor)];
    const before = structuredClone(payments);
    const scopeBefore = { ...scope };
    const result = await earnKhataCollectionPoints(
      scopedDb,
      scope,
      Object.freeze(payments.map((row) => Object.freeze(row)))
    );

    expect(payments).toEqual(before);
    expect(scope).toEqual(scopeBefore);
    expect(db.pharmacyKhataEvent.aggregate).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-u13',
        branchId: 'branch-u13',
        kind: 'PAYMENT',
        settlesChargeId: chargeId,
        id: { not: 'payment-u13' },
        NOT: { id: { startsWith: 'khata-refund:' } },
      },
      _sum: { amountMinor: true },
    });

    if (scenario.points === 0) {
      expect(result).toEqual([]);
      expect(db.pharmacyLoyaltyPointsEntry.create).not.toHaveBeenCalled();
    } else {
      expect(db.pharmacyLoyaltyPointsEntry.create).toHaveBeenCalledTimes(1);
      expect(result).toEqual([
        {
          ...scope,
          id: 'entry-u13',
          customerId: 'customer-u13',
          saleId: 'sale-u13',
          tenderId: 'tender-u13',
          kind: 'KHATA_EARN',
          points: scenario.points,
          netPaidMinor: scenario.amountMinor,
          earnStartMinor: scenario.collectedMinor ?? 0,
          programVersionId: 'program-u13',
          expiresAt: null,
          idempotencyKey: 'loyalty:khata-earn:payment-u13',
        },
      ]);
    }
  });
});

describe('khataEarnRetained', () => {
  // The newer lot comes first to verify that the result follows input order, not spend order.
  const mixedLots = [
    { points: 4, netPaidMinor: 1_700, earnStartMinor: 1_500, rule: step },
    { points: 3, netPaidMinor: 1_500, earnStartMinor: 0, rule: { ...percent, earnPoints: 2_000 } },
  ];
  const largeLots = [
    {
      points: 1,
      netPaidMinor: maxMinor - nearMaxStart,
      earnStartMinor: nearMaxStart,
      rule: largeStep,
    },
  ];

  it.each([
    { name: 'empty lots', earns: [], cap: maxMinor, expected: [0, 0, 0, []] },
    {
      name: 'a cap above all original collections',
      earns: mixedLots,
      cap: 4_000,
      expected: [7, 7, 3_200, [4, 3]],
    },
    {
      name: 'a partial refund across historical rules',
      earns: mixedLots,
      cap: 2_499,
      expected: [7, 5, 2_499, [2, 3]],
    },
    {
      name: 'a refund leaving fractional points in the older lot',
      earns: mixedLots,
      cap: 1_499,
      expected: [7, 2, 1_499, [0, 2]],
    },
    {
      name: 'a full refund of the original collections',
      earns: mixedLots,
      cap: 0,
      expected: [7, 0, 0, [0, 0]],
    },
    {
      name: 'one paisa kept at the last spend step near the safe limit',
      earns: largeLots,
      cap: lastStep,
      expected: [1, 1, 1, [1]],
    },
    {
      name: 'one paisa less than the last spend step near the safe limit',
      earns: largeLots,
      cap: nearMaxStart,
      expected: [1, 0, 0, [0]],
    },
  ])(
    'keeps the exact money and points for $name without changing the lots',
    ({ earns, cap, expected }) => {
      const before = structuredClone(earns);
      const input = Object.freeze(
        earns.map((earn) => Object.freeze({ ...earn, rule: Object.freeze({ ...earn.rule }) }))
      );
      const [earnedPoints, retainedPoints, retainedMinor, retainedByEarn] = expected;

      expect(khataEarnRetained(input, cap)).toEqual({
        earnedPoints,
        retainedPoints,
        retainedMinor,
        retainedByEarn,
      });
      expect(input).toEqual(before);
    }
  );
});
