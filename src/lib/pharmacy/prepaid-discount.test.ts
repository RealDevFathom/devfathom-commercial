import { beforeEach, describe, expect, it, vi } from 'vitest';

import type { ScopedDb } from '@/lib/tenancy/scoped-db';

import { prepaidLineDiscount, pricePrepaidSale } from './prepaid-discount';
import { lockPrepaidCustomer, readPrepaidAccount } from './prepaid-tiers';
import { readDiscountLimits } from './smart-discount-service';

vi.mock('./prepaid-tiers', () => ({ lockPrepaidCustomer: vi.fn(), readPrepaidAccount: vi.fn() }));
vi.mock('./smart-discount-service', () => ({ readDiscountLimits: vi.fn() }));

type Line = Parameters<typeof prepaidLineDiscount>[0];
type Sale = Parameters<typeof pricePrepaidSale>[1];

const at = new Date('2026-01-05T12:00:00.000Z');
const lot = (id: string, grossMinor: number, unitCostMinor = 0): Line['allocations'][number] => ({
  id,
  canonicalUnits: 1,
  grossMinor,
  discountMinor: 0,
  lot: { unitCostMinor },
});
const line = (fields: Partial<Line> = {}): Line => ({
  id: 'line-a',
  createdAt: at,
  grossMinor: 101,
  discountMinor: 0,
  medicine: { rx: false, restricted: false, controlled: false },
  allocations: [lot('lot-a', 101)],
  ...fields,
});
const sale = (fields: Partial<Sale> = {}): Sale => ({
  id: 'sale-test',
  organizationId: 'business-a',
  branchId: 'branch-a',
  customerId: 'customer-a',
  status: 'OPEN',
  tenders: [],
  lines: [line()],
  ...fields,
});

describe('prepaidLineDiscount', () => {
  it('floors fractional minor units and allocates every unit across mixed-cost lots', () => {
    const mixed = line({ allocations: [lot('a', 51, 11), lot('b', 50, 10)] });
    expect(prepaidLineDiscount(mixed, 1000)).toEqual({ amountMinor: 10, allocations: [5, 5] });
    expect(prepaidLineDiscount(mixed, 1000, 9)).toEqual({ amountMinor: 9, allocations: [4, 5] });
  });

  it('deducts prior line and bill shares before applying the ceiling-rounded per-lot floor', () => {
    const alreadyDiscounted = line({
      grossMinor: 200,
      discountMinor: 22,
      allocations: [{ ...lot('a', 100, 47), discountMinor: 10 }, lot('b', 100, 75)],
      lineAllocationDiscounts: { a: 5 },
      billAllocationDiscounts: { a: 7 },
    });
    expect(
      prepaidLineDiscount(alreadyDiscounted, 9999, undefined, {
        minMarginBps: 2500,
        maxDiscountBps: 10000,
      })
    ).toEqual({ amountMinor: 15, allocations: [15, 0] });
  });

  it('caps the combined discount at the floored owner maximum, including when exhausted', () => {
    const limits = { minMarginBps: 0, maxDiscountBps: 2500 };
    expect(prepaidLineDiscount(line({ discountMinor: 10 }), 9999, undefined, limits)).toEqual({
      amountMinor: 15,
      allocations: [15],
    });
    expect(prepaidLineDiscount(line({ discountMinor: 25 }), 9999, undefined, limits)).toEqual({
      amountMinor: 0,
      allocations: [0],
    });
  });

  it.each(['rx', 'restricted', 'controlled'] as const)('refuses the %s flag alone', (flag) => {
    const ordinary = line();
    expect(
      prepaidLineDiscount({ ...ordinary, medicine: { ...ordinary.medicine, [flag]: true } }, 1000)
    ).toEqual({ amountMinor: 0, allocations: [0] });
  });

  it.each([0, -1])('does not discount at %i basis points even with an apportioned share', (bps) => {
    expect(prepaidLineDiscount(line(), bps, 10)).toEqual({ amountMinor: 0, allocations: [0] });
  });

  it.each(['grossMinor', 'discountMinor'] as const)('refuses missing historical %s', (field) => {
    expect(
      prepaidLineDiscount(
        line({ allocations: [lot('a', 50), { ...lot('b', 51), [field]: null }] }),
        1000
      )
    ).toEqual({ amountMinor: 0, allocations: [0, 0] });
  });

  it('leaves empty allocations, zero-price and explicitly zero-share lines unchanged', () => {
    expect(prepaidLineDiscount(line({ allocations: [] }), 9999)).toEqual({
      amountMinor: 0,
      allocations: [],
    });
    expect(prepaidLineDiscount(line({ grossMinor: 0, allocations: [lot('a', 0)] }), 9999)).toEqual({
      amountMinor: 0,
      allocations: [0],
    });
    expect(prepaidLineDiscount(line(), 9999, 0)).toEqual({ amountMinor: 0, allocations: [0] });
  });

  // Known bug: a negative computed bill share is not clamped before allocation.
  it.fails('does not turn a negative apportioned share into a surcharge', () => {
    expect(prepaidLineDiscount(line(), 1000, -1)).toEqual({
      amountMinor: 0,
      allocations: [0],
    });
  });

  it('apportions a maximum-sized sale line exactly, even when the split product exceeds safe JS integers', () => {
    const large = line({
      grossMinor: 2_000_000_000,
      allocations: [lot('a', 999_999_999), lot('b', 1_000_000_001)],
    });
    expect(prepaidLineDiscount(large, 9999)).toEqual({
      amountMinor: 1_999_800_000,
      allocations: [999_899_999, 999_900_001],
    });
  });
});

describe('pricePrepaidSale', () => {
  const account = {
    id: 'account-a',
    organizationId: 'business-a',
    customerId: 'customer-a',
    balanceMinor: 1,
    refundableMinor: 0,
    qualifyingMinor: 0,
    tierName: 'Synthetic tier',
    tierVersionId: 'version-a',
    discountBasisPoints: 1000,
    spendPinHash: null,
    pinFailedAttempts: 0,
    pinLockedUntil: null,
  };
  const findVersion = vi.fn();
  const update = vi.fn();
  const db = {
    pharmacyPrepaidTierVersion: { findFirst: findVersion },
    pharmacySaleLine: { update },
  } as unknown as ScopedDb;

  beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(readPrepaidAccount).mockResolvedValue(account);
    vi.mocked(readDiscountLimits).mockResolvedValue({ minMarginBps: 0, maxDiscountBps: 10000 });
    findVersion.mockResolvedValue({ actorId: 'author-a' });
  });

  it.each([
    { status: 'COMPLETED' },
    { customerId: null },
    { customerId: '' },
    { lines: [] },
    { lines: [line({ tierName: 'Frozen tier' })] },
    { tenders: [{ createdAt: at }] },
  ])('returns unpriceable sales by identity without touching the database %#', async (fields) => {
    const input = sale(fields);
    expect(await pricePrepaidSale(db, input, true)).toBe(input);
    expect(readPrepaidAccount).not.toHaveBeenCalled();
    expect(lockPrepaidCustomer).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { ...account, balanceMinor: 0 },
    { ...account, balanceMinor: -1 },
    { ...account, tierName: '' },
    { ...account, tierVersionId: null },
  ])('leaves a sale unchanged without a funded and versioned account %#', async (row) => {
    vi.mocked(readPrepaidAccount).mockResolvedValue(row);
    const input = sale();
    expect(await pricePrepaidSale(db, input, true)).toBe(input);
    expect(lockPrepaidCustomer).not.toHaveBeenCalled();
    expect(findVersion).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('refuses a missing author before consulting limits or updating the line', async () => {
    findVersion.mockResolvedValue(null);
    await expect(pricePrepaidSale(db, sale())).rejects.toThrow('Prepaid tier author unavailable.');
    expect(findVersion).toHaveBeenCalledWith({
      where: { id: 'version-a', organizationId: 'business-a' },
      select: { actorId: true },
    });
    expect(readDiscountLimits).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('quotes in timestamp and ID order for rounding without reordering or mutating input lines', async () => {
    const tiny = (id: string, createdAt: Date) =>
      line({ id, createdAt, grossMinor: 4, allocations: [lot(id, 4)] });
    const a = tiny('line-a', at);
    const b = tiny('line-b', at);
    const older = tiny('line-z', new Date(at.getTime() - 1));
    const input = sale({ lines: [b, a, older] });

    const quoted = await pricePrepaidSale(db, input);

    expect(quoted.lines.map(({ id, discountMinor }) => [id, discountMinor])).toEqual([
      ['line-b', 1],
      ['line-a', 0],
      ['line-z', 0],
    ]);
    expect(quoted.lines[0]?.tierAllocationDiscounts).toEqual({ 'line-b': 1 });
    expect(input.lines.map(({ discountMinor }) => discountMinor)).toEqual([0, 0, 0]);
    expect(readDiscountLimits).toHaveBeenCalledWith(db, input);
    expect(lockPrepaidCustomer).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });

  it('freezes only unpriced lines after the latest tender using the tier re-read under lock', async () => {
    vi.mocked(readPrepaidAccount)
      .mockResolvedValueOnce(account)
      .mockResolvedValueOnce({ ...account, discountBasisPoints: 2000, tierVersionId: 'version-b' });
    const before = line({ id: 'before', createdAt: new Date(at.getTime() - 1) });
    const equal = line({ id: 'equal' });
    const after = line({ id: 'after', createdAt: new Date(at.getTime() + 1) });
    const approved = line({
      id: 'approved',
      createdAt: new Date(at.getTime() + 2),
      approvalPolicy: 'existing-policy',
      approvedByUserId: 'existing-author',
      discountKind: 'VOUCHER',
    });
    const frozen = line({
      id: 'frozen',
      createdAt: new Date(at.getTime() + 3),
      tierName: 'Prior tier',
    });
    const input = sale({
      tenders: [{ createdAt: at }, { createdAt: new Date(at.getTime() - 2) }],
      lines: [before, equal, after, approved, frozen],
    });
    const priced = await pricePrepaidSale(db, input, true);

    expect(priced.lines[0]).toBe(before);
    expect(priced.lines[1]).toBe(equal);
    expect(priced.lines[4]).toBe(frozen);
    expect(priced.lines[2]?.discountMinor).toBe(20);
    expect(readPrepaidAccount).toHaveBeenNthCalledWith(2, db, 'business-a', 'customer-a');
    expect(lockPrepaidCustomer).toHaveBeenCalledWith(db, 'business-a', 'customer-a');
    const [firstRead, secondRead] = vi.mocked(readPrepaidAccount).mock.invocationCallOrder;
    const [lock] = vi.mocked(lockPrepaidCustomer).mock.invocationCallOrder;
    expect(firstRead!).toBeLessThan(lock!);
    expect(lock!).toBeLessThan(secondRead!);
    expect(findVersion).toHaveBeenCalledWith({
      where: { id: 'version-b', organizationId: 'business-a' },
      select: { actorId: true },
    });
    expect(update).toHaveBeenCalledTimes(2);
    expect(update).toHaveBeenNthCalledWith(1, {
      where: { organizationId_id: { organizationId: 'business-a', id: 'after' } },
      data: {
        discountMinor: 20,
        tierDiscountMinor: 20,
        tierName: 'Synthetic tier',
        tierAllocationDiscounts: { 'lot-a': 20 },
        discountKind: 'DISCOUNT',
        approvalPolicy: 'prepaid-tier:version-b',
        approvedByUserId: 'author-a',
      },
    });
    expect(update).toHaveBeenNthCalledWith(2, {
      where: { organizationId_id: { organizationId: 'business-a', id: 'approved' } },
      data: {
        discountMinor: 20,
        tierDiscountMinor: 20,
        tierName: 'Synthetic tier',
        tierAllocationDiscounts: { 'lot-a': 20 },
        discountKind: 'VOUCHER',
        approvalPolicy: 'existing-policy',
        approvedByUserId: 'existing-author',
      },
    });
  });

  it('does not freeze a quote if the account is no longer funded once locked', async () => {
    vi.mocked(readPrepaidAccount).mockResolvedValueOnce(account).mockResolvedValueOnce(null);
    const input = sale();
    expect(await pricePrepaidSale(db, input, true)).toBe(input);
    expect(lockPrepaidCustomer).toHaveBeenCalledOnce();
    expect(findVersion).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  });
});
