import { describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { calculatePharmacyTax, publishPharmacyTaxProfile } from './tax-profiles';

const scope = {
  organizationId: 'fixture-business',
  branchId: 'fixture-main',
  actorId: 'fixture-actor',
};
const start = new Date('2026-01-01T00:00:00Z');
const end = new Date('2026-02-01T00:00:00Z');
const rule = {
  productClass: 'MEDICINE',
  pctHsCode: '3004',
  priceMode: 'EXCLUSIVE',
  rate: '0.10',
} as const;
const input = {
  name: 'Fixture tax',
  effectiveFrom: start,
  effectiveTo: end,
  approvalReference: 'Fixture approval',
  idempotencyKey: 'fixture-publication',
  rules: [rule],
};
const quote = {
  ...scope,
  at: start,
  productClass: rule.productClass,
  pctHsCode: rule.pctHsCode,
  consideration: '5.05',
};

function fixture() {
  const lock = vi.fn().mockResolvedValue(0);
  const findFirst = vi.fn().mockResolvedValue(null);
  const findMany = vi.fn().mockResolvedValue([]);
  const create = vi.fn().mockResolvedValue({ id: 'new-profile', rules: [] });
  const db = {
    $executeRaw: lock,
    pharmacyTaxProfileVersion: { findFirst, findMany, create },
  } as unknown as ScopedDb;
  return { db, lock, findFirst, findMany, create };
}

describe('publishPharmacyTaxProfile', () => {
  it('locks the branch before reads and publishes version one with approval and rule defaults', async () => {
    const { db, lock, findFirst, create } = fixture();
    const before = Date.now();
    await expect(publishPharmacyTaxProfile(db, scope, input)).resolves.toEqual({
      id: 'new-profile',
      rules: [],
    });
    expect(lock).toHaveBeenCalledExactlyOnceWith(
      expect.arrayContaining([expect.stringContaining('pg_advisory_xact_lock')]),
      'fixture-business:fixture-main:pharmacy-tax'
    );
    expect(lock.mock.invocationCallOrder[0]).toBeLessThan(findFirst.mock.invocationCallOrder[0]!);
    expect(findFirst.mock.calls).toEqual([
      [
        {
          where: { organizationId: scope.organizationId, idempotencyKey: input.idempotencyKey },
          include: { rules: true },
        },
      ],
      [
        {
          where: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            status: 'PUBLISHED',
            effectiveFrom: { lt: end },
            OR: [{ effectiveTo: null }, { effectiveTo: { gt: start } }],
          },
          select: { id: true },
        },
      ],
      [
        {
          where: { organizationId: scope.organizationId, branchId: scope.branchId },
          orderBy: { versionNumber: 'desc' },
          select: { versionNumber: true },
        },
      ],
    ]);
    expect(create).toHaveBeenCalledExactlyOnceWith({
      data: {
        organizationId: scope.organizationId,
        branchId: scope.branchId,
        versionNumber: 1,
        status: 'PUBLISHED',
        name: input.name,
        effectiveFrom: start,
        effectiveTo: end,
        approvalReference: input.approvalReference,
        approvedAt: expect.any(Date),
        approvedByUserId: scope.actorId,
        idempotencyKey: input.idempotencyKey,
        rules: { create: [{ ...rule, sroProvisional: true, roundingScale: 2 }] },
      },
      include: { rules: true },
    });
    const approvedAt = create.mock.calls[0]![0].data.approvedAt.getTime();
    expect(approvedAt).toBeGreaterThanOrEqual(before);
    expect(approvedAt).toBeLessThanOrEqual(Date.now());
  });

  it.each([
    { name: '' },
    { name: ' \t ' },
    { approvalReference: '' },
    { approvalReference: ' \t ' },
    { rules: [] },
    { effectiveTo: start },
    { effectiveTo: new Date(start.getTime() - 1) },
    { effectiveFrom: '2026-01-01', effectiveTo: '2026-01-01' },
  ])('rejects invalid publication fields %j before querying', async (override) => {
    const { db, lock, findFirst, create } = fixture();
    await expect(
      publishPharmacyTaxProfile(db, scope, { ...input, ...override })
    ).rejects.toMatchObject({ name: 'PharmacyTaxProfileError', reason: 'INVALID' });
    expect(lock).not.toHaveBeenCalled();
    expect(findFirst).not.toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
  });

  it('returns the identical replay without checking overlap or creating anything', async () => {
    const { db, findFirst, create } = fixture();
    const replay = { ...input, id: 'original-profile', branchId: scope.branchId };
    findFirst.mockResolvedValueOnce(replay);
    await expect(publishPharmacyTaxProfile(db, scope, input)).resolves.toBe(replay);
    expect(findFirst).toHaveBeenCalledTimes(1);
    expect(create).not.toHaveBeenCalled();
  });

  it('refuses a conflicting publication period', async () => {
    const { db, findFirst, create } = fixture();
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ id: 'existing-profile' });
    await expect(publishPharmacyTaxProfile(db, scope, input)).rejects.toMatchObject({
      reason: 'OVERLAP',
    });
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it.fails('refuses a different publication under an already-used idempotency key', async () => {
    // The replay path returns the saved row without checking whether the requested name changed.
    const { db, findFirst } = fixture();
    findFirst.mockResolvedValueOnce({ ...input, id: 'original-profile', branchId: scope.branchId });
    await expect(
      publishPharmacyTaxProfile(db, scope, { ...input, name: 'Revised fixture tax' })
    ).rejects.toMatchObject({ reason: 'IDEMPOTENCY_CONFLICT' });
  });

  it('uses Karachi midnight for date labels and preserves both approved legacy cutovers', async () => {
    const { db, findFirst, create } = fixture();
    findFirst
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce({ effectiveTo: start })
      .mockResolvedValueOnce({ effectiveFrom: end });
    await publishPharmacyTaxProfile(
      db,
      scope,
      {
        ...input,
        effectiveFrom: '2026-01-01',
        effectiveTo: '2026-02-01',
      },
      'Asia/Karachi'
    );
    const branch = {
      organizationId: scope.organizationId,
      branchId: scope.branchId,
      status: 'PUBLISHED',
    };
    expect(findFirst).toHaveBeenNthCalledWith(2, {
      where: { ...branch, effectiveTo: start },
      select: { effectiveTo: true },
    });
    expect(findFirst).toHaveBeenNthCalledWith(3, {
      where: { ...branch, effectiveFrom: end },
      select: { effectiveFrom: true },
    });
    expect(create.mock.calls[0]![0].data).toMatchObject({ effectiveFrom: start, effectiveTo: end });
  });

  it('rejects a mixed-boundary range that becomes empty after joining the previous end', async () => {
    const { db, findFirst, create } = fixture();
    findFirst.mockResolvedValueOnce(null).mockResolvedValueOnce({ effectiveTo: start });
    await expect(
      publishPharmacyTaxProfile(
        db,
        scope,
        {
          ...input,
          effectiveFrom: '2026-01-01',
          effectiveTo: start,
        },
        'Asia/Karachi'
      )
    ).rejects.toMatchObject({ reason: 'INVALID' });
    expect(findFirst).toHaveBeenCalledTimes(2);
    expect(create).not.toHaveBeenCalled();
  });

  it.each([null, undefined])(
    'publishes an open-ended calendar period with max-sized rule set (%s)',
    async (effectiveTo) => {
      const { db, findFirst, create } = fixture();
      findFirst
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce(null)
        .mockResolvedValueOnce({ versionNumber: 7 });
      const rules = Array.from({ length: 100 }, (_, i) => ({
        ...rule,
        pctHsCode: String(i).padStart(32, '0'),
        roundingScale: i === 0 ? 0 : 4,
        rate: i === 0 ? '0' : '1.000000',
        sroReference: 'S'.repeat(160),
        exemptionCode: 'E'.repeat(80),
      }));
      await publishPharmacyTaxProfile(
        db,
        scope,
        {
          ...input,
          name: 'N'.repeat(160),
          approvalReference: 'A'.repeat(160),
          effectiveFrom: '2026-01-01',
          effectiveTo,
          rules,
        },
        'Asia/Karachi'
      );
      const created = create.mock.calls[0]![0].data;
      expect(created).toMatchObject({
        name: 'N'.repeat(160),
        approvalReference: 'A'.repeat(160),
        versionNumber: 8,
        effectiveFrom: new Date('2025-12-31T19:00:00Z'),
        effectiveTo,
      });
      expect(created.rules.create).toEqual(
        rules.map((value) => ({ ...value, sroProvisional: true }))
      );
      expect(findFirst.mock.calls[2]![0].where.effectiveFrom).toEqual({
        lt: new Date('9999-12-31T23:59:59.999Z'),
      });
    }
  );
});

const mainRule = { ...rule, id: 'main-rule', roundingScale: 2 };
const mainProfile = {
  id: 'main-profile',
  status: 'PUBLISHED',
  effectiveFrom: start,
  effectiveTo: end,
  approvalReference: input.approvalReference,
  approvedAt: start,
  rules: [
    { ...mainRule, id: 'wrong-class', productClass: 'FRONT_SHOP' },
    { ...mainRule, id: 'wrong-code', pctHsCode: '3005' },
    mainRule,
  ],
};

describe('calculatePharmacyTax', () => {
  it('scopes the read and switches versions at the exact exclusive end', async () => {
    const { db, findMany } = fixture();
    findMany.mockResolvedValue([
      mainProfile,
      {
        ...mainProfile,
        id: 'next-profile',
        effectiveFrom: end,
        effectiveTo: null,
        rules: [{ ...mainRule, id: 'next-rule', priceMode: 'INCLUSIVE' }],
      },
    ]);
    for (const at of [start, new Date(end.getTime() - 1)]) {
      const result = await calculatePharmacyTax(db, { ...quote, at });
      expect([result.profileVersionId, result.ruleVersionId]).toEqual([
        'main-profile',
        'main-rule',
      ]);
      expect([result.net, result.tax, result.gross].map(String)).toEqual(['5.05', '0.51', '5.56']);
    }
    const next = await calculatePharmacyTax(db, { ...quote, at: end, consideration: '11.005' });
    expect([next.profileVersionId, next.ruleVersionId]).toEqual(['next-profile', 'next-rule']);
    expect([next.net, next.tax, next.gross].map(String)).toEqual(['10.01', '1', '11.01']);
    expect(findMany).toHaveBeenCalledTimes(3);
    for (const args of findMany.mock.calls) {
      expect(args).toEqual([
        {
          where: {
            organizationId: scope.organizationId,
            branchId: scope.branchId,
            status: 'PUBLISHED',
          },
          include: { rules: true },
        },
      ]);
    }
  });

  it.each([
    ['0', '1', 4, ['0', '0', '0']],
    ['8.25', '0', 2, ['8.25', '0', '8.25']],
    ['1.5', '1', 0, ['2', '2', '4']],
    ['0.0003', '0.5', 4, ['0.0003', '0.0002', '0.0005']],
  ] as const)(
    'calculates %s at rate %s and scale %d',
    async (consideration, rate, roundingScale, expected) => {
      const { db, findMany } = fixture();
      findMany.mockResolvedValue([
        { ...mainProfile, rules: [{ ...mainRule, rate, roundingScale }] },
      ]);
      const result = await calculatePharmacyTax(db, { ...quote, consideration });
      expect([result.net, result.tax, result.gross].map(String)).toEqual(expected);
    }
  );

  it.each([
    ['-0.01', '0.10', 2, /consideration cannot be negative/i],
    ['', '0.10', 2, /invalid argument/i],
    ['NaN', '0.10', 2, /consideration must be finite/i],
    ['5', '-0.01', 2, /rate must be between zero and one/i],
    ['5', '1.000001', 2, /rate must be between zero and one/i],
    ['5', '0.10', -1, /scale must be between 0 and 4/i],
    ['5', '0.10', 5, /scale must be between 0 and 4/i],
    ['5', '0.10', 1.5, /scale must be between 0 and 4/i],
  ] as const)(
    'refuses consideration %j, rate %s, scale %s',
    async (consideration, rate, roundingScale, error) => {
      const { db, findMany } = fixture();
      findMany.mockResolvedValue([
        { ...mainProfile, rules: [{ ...mainRule, rate, roundingScale }] },
      ]);
      await expect(calculatePharmacyTax(db, { ...quote, consideration })).rejects.toThrow(error);
    }
  );

  it.each([
    { productClass: 'FRONT_SHOP', pctHsCode: '3005' },
    { productClass: 'MEDICINE', pctHsCode: '' },
  ] as const)('refuses when no rule matches both fields (%j)', async (override) => {
    const { db, findMany } = fixture();
    findMany.mockResolvedValue([mainProfile]);
    await expect(calculatePharmacyTax(db, { ...quote, ...override })).rejects.toMatchObject({
      reason: 'NOT_FOUND',
    });
  });

  it.each([
    [[], start, 'MISSING'],
    [[mainProfile], new Date(start.getTime() - 1), 'MISSING'],
    [[mainProfile], end, 'EXPIRED'],
    [[mainProfile, { ...mainProfile, id: 'second-profile' }], start, 'AMBIGUOUS'],
  ] as const)('rejects unavailable profile sets at %s %s (%s)', async (profiles, at, reason) => {
    const { db, findMany } = fixture();
    findMany.mockResolvedValue(profiles);
    await expect(calculatePharmacyTax(db, { ...quote, at })).rejects.toMatchObject({ reason });
  });

  it.each([{ status: 'DRAFT' }, { approvalReference: null }, { approvedAt: null }])(
    'refuses profiles without complete approval (%j)',
    async (override) => {
      const { db, findMany } = fixture();
      findMany.mockResolvedValue([{ ...mainProfile, ...override }]);
      await expect(calculatePharmacyTax(db, quote)).rejects.toThrow(/not approved and current/);
    }
  );
});
