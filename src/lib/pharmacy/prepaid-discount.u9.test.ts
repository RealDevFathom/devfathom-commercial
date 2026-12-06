import { beforeEach, describe, expect, it, vi } from 'vitest';
import { prepaidLineDiscount, pricePrepaidSale } from './prepaid-discount';

const { lockPrepaidCustomer, readPrepaidAccount, readDiscountLimits } = vi.hoisted(() => ({
  lockPrepaidCustomer: vi.fn(),
  readPrepaidAccount: vi.fn(),
  readDiscountLimits: vi.fn(),
}));

vi.mock('./prepaid-tiers', () => ({ lockPrepaidCustomer, readPrepaidAccount }));
vi.mock('./smart-discount-service', () => ({ readDiscountLimits }));

type Line = Parameters<typeof prepaidLineDiscount>[0];
type Sale = Parameters<typeof pricePrepaidSale>[1];
type Db = Parameters<typeof pricePrepaidSale>[0];

const tenPercent = { maxDiscountBps: 1_000, minMarginBps: 0 };
const fullDiscount = { maxDiscountBps: 10_000, minMarginBps: 0 };
const nearMax = Number.MAX_SAFE_INTEGER - 1;

function line(id: string, grossMinor: number, discountMinor = 0): Line {
  return {
    id,
    createdAt: new Date('2026-11-17T08:00:00Z'),
    grossMinor,
    discountMinor,
    medicine: { rx: false, restricted: false, controlled: false },
    allocations: [
      { id: `lot-${id}`, canonicalUnits: 1, grossMinor, discountMinor, lot: { unitCostMinor: 0 } },
    ],
  };
}

function sale(lines: Line[]): Sale {
  return {
    id: 'sale-u9',
    organizationId: 'org-u9',
    branchId: 'branch-u9',
    customerId: 'customer-u9',
    status: 'OPEN',
    tenders: [],
    lines,
  };
}

function fundedAccount(discountBasisPoints: number) {
  return {
    balanceMinor: 100,
    tierName: 'Test tier',
    tierVersionId: 'version-u9',
    discountBasisPoints,
  };
}

function database() {
  const findFirst = vi.fn().mockResolvedValue({ actorId: 'actor-u9' });
  const update = vi.fn().mockResolvedValue({});
  return {
    db: {
      pharmacyPrepaidTierVersion: { findFirst },
      pharmacySaleLine: { update },
    } as unknown as Db,
    findFirst,
    update,
  };
}

describe('prepaidLineDiscount', () => {
  it.each([
    { name: 'a zero rate even with a nonzero supplied share', rate: 0, share: 50, expected: 0 },
    { name: 'an explicit zero share', rate: 1_000, share: 0, expected: 0 },
    {
      name: 'exactly the remaining cap after a prior discount',
      rate: 1_000,
      share: 60,
      expected: 60,
    },
    {
      name: 'one paisa over the remaining cap after a prior discount',
      rate: 1_000,
      share: 61,
      expected: 60,
    },
  ])('prices $name without changing the inputs', ({ rate, share, expected }) => {
    const input = line('a', 1_000, 40);
    const before = structuredClone(input);
    const limits = Object.freeze({ ...tenPercent });

    expect(prepaidLineDiscount(input, rate, share, limits)).toEqual({
      amountMinor: expected,
      allocations: [expected],
    });
    expect(input).toEqual(before);
  });

  it.each([
    { gross: 0, rate: 1_000, expected: 0 },
    { gross: 199, rate: 100, expected: 1 },
    { gross: 200, rate: 100, expected: 2 },
    { gross: nearMax, rate: 5_000, expected: 4_503_599_627_370_495 },
  ])('floors $rate bps of $gross paisa to $expected', ({ gross, rate, expected }) => {
    expect(prepaidLineDiscount(line('a', gross), rate, undefined)).toEqual({
      amountMinor: expected,
      allocations: [expected],
    });
  });

  it('keeps every paisa when allocating a rounded share across two lots', () => {
    const input = line('a', 7);
    input.allocations = [...line('first', 3).allocations, ...line('second', 4).allocations];
    expect(prepaidLineDiscount(input, 5_000)).toEqual({ amountMinor: 3, allocations: [1, 2] });
  });

  it.each([
    { name: 'empty allocations', amounts: [], expected: [] },
    { name: 'a null gross', amounts: [{ grossMinor: null, discountMinor: 0 }], expected: [0] },
    { name: 'an omitted discount', amounts: [{ grossMinor: 1_000 }], expected: [0] },
  ])('returns zero for $name', ({ amounts, expected }) => {
    const input = line('a', 1_000);
    input.allocations = amounts.map((money) => ({
      id: 'lot-a',
      canonicalUnits: 1,
      lot: { unitCostMinor: 0 },
      ...money,
    }));
    expect(prepaidLineDiscount(input, 1_000)).toEqual({ amountMinor: 0, allocations: expected });
  });

  // Floating-point basis-point multiplication drops one paisa at the largest safe amount.
  it.fails('preserves the last paisa at a 100% tier on the largest safe amount', () => {
    const gross = Number.MAX_SAFE_INTEGER;
    expect(prepaidLineDiscount(line('a', gross), 10_000)).toEqual({
      amountMinor: gross,
      allocations: [gross],
    });
  });
});

describe('pricePrepaidSale', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readDiscountLimits.mockResolvedValue(tenPercent);
  });

  it.each([
    { name: 'zero lines', overrides: { lines: [] } },
    { name: 'a null customer', overrides: { customerId: null } },
    { name: 'an undefined customer', overrides: { customerId: undefined } },
    { name: 'a closed sale', overrides: { status: 'CLOSED' } },
  ])('returns the original sale without reads or writes for $name', async ({ overrides }) => {
    const input = { ...sale([line('a', 1_000)]), ...overrides };
    const before = structuredClone(input);
    const { db, findFirst, update } = database();

    await expect(pricePrepaidSale(db, input, true)).resolves.toBe(input);
    expect(readPrepaidAccount).not.toHaveBeenCalled();
    expect(lockPrepaidCustomer).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(readDiscountLimits).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(input).toEqual(before);
  });

  it.each([
    { name: 'a zero tier rate', rate: 0, expected: 0 },
    { name: '5% of the 950 paisa net, rounded down', rate: 500, expected: 47 },
    { name: 'a tier share exactly at the remaining cap', rate: 530, expected: 50 },
    { name: 'a tier share one paisa over the remaining cap', rate: 537, expected: 50 },
  ])('quotes $name on top of item and whole-bill discounts', async ({ rate, expected }) => {
    const { db, update } = database();
    readPrepaidAccount.mockResolvedValue(fundedAccount(rate));
    // 20 paisa of item discount and 30 paisa of bill discount are already counted in 50.
    const existing = line('a', 1_000, 50);
    existing.allocations[0]!.discountMinor = 20;
    existing.billAllocationDiscounts = { 'lot-a': 30 };
    existing.tierName = null;
    const input = sale([existing]);
    const before = structuredClone(input);

    const quote = await pricePrepaidSale(db, input);
    expect(quote.lines[0]).toEqual(
      expected === 0
        ? existing
        : {
            ...existing,
            discountMinor: 50 + expected,
            tierDiscountMinor: expected,
            tierName: 'Test tier',
            tierAllocationDiscounts: { 'lot-a': expected },
          }
    );
    expect(lockPrepaidCustomer).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(input).toEqual(before);
  });

  it.each([
    {
      name: 'a fractional paisa carried to the next line in pricing order',
      gross: 1,
      expected: [1, 0],
    },
    {
      name: 'a combined gross beyond the safe-integer range with individually safe lines',
      gross: nearMax,
      expected: [4_503_599_627_370_495, 4_503_599_627_370_495],
    },
  ])('preserves $name without reordering the input', async ({ gross, expected }) => {
    const { db, update } = database();
    readDiscountLimits.mockResolvedValue(fullDiscount);
    readPrepaidAccount.mockResolvedValue(fundedAccount(5_000));
    const input = sale([line('b', gross), line('a', gross)]);
    const before = structuredClone(input);

    const quote = await pricePrepaidSale(db, input);
    expect(quote.lines.map(({ id }) => id)).toEqual(['b', 'a']);
    expect(quote.lines.map(({ discountMinor }) => discountMinor)).toEqual(expected);
    expect(update).not.toHaveBeenCalled();
    expect(input).toEqual(before);
  });

  it('does not write when the locked account re-read no longer has a funded tier', async () => {
    const { db, findFirst, update } = database();
    readPrepaidAccount.mockResolvedValueOnce(fundedAccount(1_000)).mockResolvedValueOnce(null);
    const input = sale([line('a', 1_000)]);
    const before = structuredClone(input);

    await expect(pricePrepaidSale(db, input, true)).resolves.toBe(input);
    expect(readPrepaidAccount).toHaveBeenCalledTimes(2);
    expect(lockPrepaidCustomer).toHaveBeenCalledWith(db, 'org-u9', 'customer-u9');
    expect(readPrepaidAccount.mock.invocationCallOrder[0]!).toBeLessThan(
      lockPrepaidCustomer.mock.invocationCallOrder[0]!
    );
    expect(lockPrepaidCustomer.mock.invocationCallOrder[0]!).toBeLessThan(
      readPrepaidAccount.mock.invocationCallOrder[1]!
    );
    expect(findFirst).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(input).toEqual(before);
  });

  it('persists a stacked tier without rewriting the prior approval or the input sale', async () => {
    const { db, update } = database();
    readPrepaidAccount.mockResolvedValue(fundedAccount(1_000));
    const discounted = {
      ...line('a', 1_000, 40),
      discountKind: 'DISCOUNT',
      approvalPolicy: 'original-policy-u9',
      approvedByUserId: 'original-approver-u9',
    };
    const input = sale([discounted]);
    const before = structuredClone(input);

    const priced = await pricePrepaidSale(db, input, true);
    expect(update).toHaveBeenCalledExactlyOnceWith({
      where: { organizationId_id: { organizationId: 'org-u9', id: 'a' } },
      data: {
        discountMinor: 100,
        tierDiscountMinor: 60,
        tierName: 'Test tier',
        tierAllocationDiscounts: { 'lot-a': 60 },
        discountKind: 'DISCOUNT',
        approvalPolicy: 'original-policy-u9',
        approvedByUserId: 'original-approver-u9',
      },
    });
    expect(priced.lines[0]).toMatchObject({ discountMinor: 100, tierDiscountMinor: 60 });
    expect(input).toEqual(before);
  });
});
