import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./regulatory', async () => ({
  ...(await vi.importActual<typeof import('./regulatory')>('./regulatory')),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));
vi.mock('@/lib/entitlements', async () => ({
  ...(await vi.importActual<typeof import('@/lib/entitlements')>('@/lib/entitlements')),
  resolveOrganizationEntitlements: vi.fn(async () => ({})),
  hasModule: vi.fn((_view: unknown, key: string) => key === 'pharmacy-crm'),
}));
vi.mock('./stock-ledger', async () => ({
  ...(await vi.importActual<typeof import('./stock-ledger')>('./stock-ledger')),
  allocateForSale: vi.fn(async () => ({
    allocations: [{ inventoryLotId: 'lot-a', stockLocationId: 'location-a', units: 10 }],
    movementIds: ['movement-a'],
  })),
}));

vi.mock('./voucher-scope', async () => ({
  ...(await vi.importActual<typeof import('./voucher-scope')>('./voucher-scope')),
  assertVoucherEligibleLine: vi.fn(),
}));

import { COUNTER_DISCOUNT_NOTICES } from './counter-messages';
import { addSaleLine } from './sales';
import { allocateForSale } from './stock-ledger';

/**
 * #727: the online counter prices a line against the branch's live promotions;
 * the discount is attributed to the promotion and its authorizing manager and
 * flows through the same `discountMinor` that tenders, journals and returns use.
 */
const scope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'cashier-a' };
const NOW = new Date('2026-11-03T10:00:00.000Z');

const promotion = {
  id: 'promo-a',
  organizationId: 'org-a',
  branchId: 'branch-a',
  name: 'Winter week',
  medicineId: null,
  effectiveFrom: new Date('2026-11-01T00:00:00.000Z'),
  effectiveTo: new Date('2026-11-08T00:00:00.000Z'),
  benefitBasisPoints: 1_000,
  benefitMinor: null,
  priority: 0,
  active: true,
  createdByUserId: 'manager-a',
};

// OW3: `branchReach` reads the live user through the same `findFirst` as the member check, but
// selects the role and overrides; a fixture row may carry `reachRole` / `reachOverrides` for it.
type MemberRow = Record<string, unknown> | null;
function memberFindFirst(row: MemberRow) {
  return vi.fn(async (args?: { select?: { permissionOverrides?: unknown } }) =>
    row && args?.select?.permissionOverrides
      ? {
          status: row.status,
          role: row.role,
          organizationRole: row.reachRole ?? null,
          permissionOverrides: row.reachOverrides ?? [],
        }
      : row
  );
}

function counterDb(
  medicine: Record<string, unknown> = {},
  promotions = [promotion],
  creator: Record<string, unknown> | null = {
    id: 'manager-a',
    organizationId: 'org-a',
    status: 'ACTIVE',
    role: 'ADMIN',
  }
) {
  return {
    $queryRaw: vi.fn(async () => []),
    pharmacyBranchAssignment: {
      findMany: vi.fn<(args: unknown) => Promise<{ branchId: string }[]>>(async () => [
        { branchId: 'branch-a' },
      ]),
    },
    user: {
      findFirst: memberFindFirst(creator),
      // The creating manager's `pharmacy:manage` grant is re-checked on every application.
      findUnique: vi.fn(async () => ({
        organizationRole: null,
        permissionOverrides: [{ capability: 'pharmacy:manage', effect: 'ALLOW' }],
      })),
    },
    pharmacySale: {
      findFirst: vi.fn(async () => ({ id: 'sale-a', status: 'OPEN', lines: [] })),
      updateMany: vi.fn(async () => ({ count: 1 })),
    },
    medicine: {
      findFirst: vi.fn(async () => ({
        id: 'medicine-a',
        rx: false,
        restricted: false,
        controlled: false,
        ...medicine,
      })),
    },
    pharmacyInventoryLot: {
      findMany: vi.fn(async () => [
        {
          id: 'lot-a',
          packLevelId: 'pack-a',
          printedMrpMinor: 1_000,
          unitsPerPack: 10,
          unitCostMinor: 50,
          batch: { batchNumber: 'B-1' },
        },
      ]),
    },
    // DEV-830: the stored pack setup the server derives the line multiplier from.
    packLevel: {
      findMany: vi.fn(async () => [
        { id: 'pack-a', level: 'PACK', parentPackLevelId: null, unitsPerParent: 10 },
      ]),
    },
    // DEV-66: no configured discount policy, so the default cost floor applies.
    pharmacyBranch: {
      findFirst: vi.fn<(args: unknown) => Promise<{ discountPolicy: unknown }>>(async () => ({
        discountPolicy: null,
      })),
      // OW3: `branchReach` lists the active branches for an owner or a holder.
      findMany: vi.fn(async () => [{ id: 'branch-a' }]),
    },
    // DEV-66: the owner has set a 10% maximum discount.
    organization: {
      findFirst: vi.fn<(args: unknown) => Promise<{ pharmacyMaxDiscountBps: unknown }>>(
        async () => ({ pharmacyMaxDiscountBps: 1_000 })
      ),
    },
    medicinePackMrp: { findMany: vi.fn(async () => []) },
    pharmacyPromotion: { findMany: vi.fn(async () => promotions) },
    pharmacySaleLine: {
      findFirst: vi.fn<(args: unknown) => Promise<unknown>>(async () => null),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: 'line-a',
        ...data,
      })),
    },
    pharmacySaleLineAllocation: {
      create: vi.fn<(args: { data: Record<string, unknown> }) => Promise<object>>(async () => ({})),
    },
    pharmacySaleEvent: {
      create: vi.fn<(args: { data: Record<string, unknown> }) => Promise<object>>(async () => ({})),
    },
  };
}

const lineInput = {
  saleId: 'sale-a',
  medicineId: 'medicine-a',
  presentationId: 'presentation-a',
  packLevelId: 'pack-a',
  saleUnit: 'PACK' as const,
  quantity: 1,
  canonicalUnitsPerSaleUnit: 10,
  idempotencyKey: 'line-a',
};

beforeEach(() => {
  vi.useFakeTimers({ now: NOW, toFake: ['Date'] });
});
afterEach(() => {
  vi.useRealTimers();
});

describe('addSaleLine counter promotion hook (#727)', () => {
  it('skips a promotion that would breach the branch minimum margin and still sells at full price', async () => {
    // Gross 1000, cost 500, 10% off leaves 900. A 50% minimum margin needs 1000.
    const db = counterDb();
    db.pharmacyBranch.findFirst.mockResolvedValue({ discountPolicy: { minMarginBps: 5_000 } });

    const result = await addSaleLine(db as never, scope, lineInput, {
      applyCounterPromotions: true,
    });
    // Skipped for margin, not for the owner's maximum: no maximum notice.
    expect(result).not.toHaveProperty('promotionNotice');

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      grossMinor: 1_000,
      discountMinor: 0,
    });
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data.promotionId ?? null).toBeNull();
  });

  it("skips a promotion deeper than the owner's maximum and still sells at full price", async () => {
    // 10% off 1000 is within the cost and margin floors, but the owner allows 5%.
    const db = counterDb();
    db.organization.findFirst.mockResolvedValue({ pharmacyMaxDiscountBps: 500 });

    const result = await addSaleLine(db as never, scope, lineInput, {
      applyCounterPromotions: true,
    });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      grossMinor: 1_000,
      discountMinor: 0,
    });
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data.promotionId ?? null).toBeNull();
    // The cashier is told why the offer did not apply.
    expect(result).toMatchObject({ promotionNotice: 'PROMOTION_ABOVE_MAXIMUM' });
    expect(COUNTER_DISCOUNT_NOTICES.PROMOTION_ABOVE_MAXIMUM).toBe(
      "This promotion is above the owner's maximum discount, so the item was added at full price."
    );
  });

  it('applies a promotion within the maximum and gives no notice', async () => {
    const db = counterDb();
    const result = await addSaleLine(db as never, scope, lineInput, {
      applyCounterPromotions: true,
    });
    expect(result).not.toHaveProperty('promotionNotice');
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({ discountMinor: 100 });
  });

  it('prices the line with the live promotion and attributes it', async () => {
    const db = counterDb();

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacyPromotion.findMany).toHaveBeenCalledWith({
      where: {
        organizationId: 'org-a',
        branchId: 'branch-a',
        active: true,
        effectiveFrom: { lte: NOW },
        effectiveTo: { gt: NOW },
        OR: [{ medicineId: null }, { medicineId: 'medicine-a' }],
      },
    });
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      grossMinor: 1_000,
      discountKind: 'PROMOTION',
      discountMinor: 100,
      promotionId: 'promo-a',
      promotionName: 'Winter week',
      approvedByUserId: 'manager-a',
      approvalPolicy: 'pharmacy-promotion:promo-a',
    });
    expect(db.pharmacySaleLineAllocation.create.mock.calls[0]![0]).toMatchObject({
      data: { grossMinor: 1_000, discountMinor: 100 },
    });
    expect(db.pharmacySaleEvent.create.mock.calls[0]![0].data).toMatchObject({
      kind: 'LINE_ADDED',
      payload: {
        saleLineId: 'line-a',
        promotionId: 'promo-a',
        discountMinor: 100,
        approvedByUserId: 'manager-a',
        evaluatedAt: NOW.toISOString(),
      },
    });
  });

  it.each([
    [
      'is deactivated',
      { id: 'manager-a', organizationId: 'org-a', status: 'SUSPENDED', role: 'ADMIN' },
    ],
    ['is gone', null],
  ])('does not apply a promotion whose creator %s (QA-8)', async (_label, change) => {
    const db = counterDb({}, [promotion], change);

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      discountKind: undefined,
      promotionId: undefined,
    });
  });

  it('does not apply a promotion whose creator lost the manage capability (QA-8)', async () => {
    const db = counterDb();
    db.user.findUnique.mockResolvedValue({
      organizationRole: null,
      permissionOverrides: [],
    } as never);

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      promotionId: undefined,
    });
  });

  it('does not apply a promotion whose creator was unassigned from the branch (QA-8)', async () => {
    const db = counterDb({}, [promotion], {
      id: 'manager-a',
      organizationId: 'org-a',
      status: 'ACTIVE',
      role: 'EMPLOYEE',
    });
    db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      promotionId: undefined,
    });
  });

  // OW3: role ADMIN alone no longer crosses branches; only an assignment, the owner or a holder.
  it.each([
    ['a mere administrator creator unassigned from the branch', {}, false],
    [
      'the owner creator unassigned from the branch',
      { reachRole: { key: 'owner', isSystem: true, permissions: [] } },
      true,
    ],
    [
      'a non-owner creator holding the all-branches grant, unassigned',
      { reachOverrides: [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }] },
      true,
    ],
  ])(
    '%s: the promotion applies only when they reach the branch (QA-8)',
    async (_who, extra, applies) => {
      const db = counterDb({}, [promotion], {
        id: 'manager-a',
        organizationId: 'org-a',
        status: 'ACTIVE',
        role: 'ADMIN',
        ...extra,
      });
      db.pharmacyBranchAssignment.findMany.mockResolvedValue([]);

      await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

      const data = db.pharmacySaleLine.create.mock.calls[0]![0].data;
      if (applies) expect(data).toMatchObject({ promotionId: 'promo-a' });
      else expect(data).toMatchObject({ discountMinor: 0, promotionId: undefined });
    }
  );

  it('skips the promotion, never blocks the line, when the creator lookup fails (QA-8)', async () => {
    const db = counterDb();
    db.user.findFirst.mockRejectedValue(new Error('db down'));

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      promotionId: undefined,
    });
  });

  it('keeps the quoted price on paths that do not opt in (offline replay, orders)', async () => {
    const db = counterDb();

    await addSaleLine(db as never, scope, lineInput);

    expect(db.pharmacyPromotion.findMany).not.toHaveBeenCalled();
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      promotionId: undefined,
    });
  });

  it.each([{ rx: true }, { restricted: true }, { controlled: true }])(
    'never applies a promotion to a regulated medicine (%o)',
    async (flags) => {
      const db = counterDb(flags);

      await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

      expect(db.pharmacyPromotion.findMany).not.toHaveBeenCalled();
      expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
        discountMinor: 0,
        discountKind: undefined,
      });
    }
  );

  it('does not stack a promotion on a manual discount', async () => {
    const db = counterDb();

    await addSaleLine(
      db as never,
      scope,
      {
        ...lineInput,
        discountKind: 'DISCOUNT',
        discountMinor: 30,
        approvedByUserId: 'manager-b',
        approvalPolicy: 'manager-pin',
      },
      { applyCounterPromotions: true }
    );

    expect(db.pharmacyPromotion.findMany).not.toHaveBeenCalled();
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountKind: 'DISCOUNT',
      discountMinor: 30,
      approvedByUserId: 'manager-b',
      promotionId: undefined,
    });
  });

  it('does not stack a promotion on a redeemed voucher', async () => {
    const db = {
      ...counterDb(),
      pharmacyBranch: {
        findFirst: vi.fn(async () => ({ id: scope.branchId })),
        findMany: vi.fn(async () => [{ id: scope.branchId }]),
      },
      user: {
        findFirst: memberFindFirst({
          id: 'manager-v',
          organizationId: scope.organizationId,
          status: 'ACTIVE',
          role: 'ADMIN',
        }),
        findUnique: vi.fn(async () => ({ organizationRole: null, permissionOverrides: [] })),
      },
      pharmacyVoucher: {
        findFirst: vi.fn(async () => ({
          id: 'voucher-a',
          discountMinor: 40,
          eligibleCategories: null,
          issuedByUserId: 'manager-v',
          approvedByUserId: 'manager-v',
          approvalPolicy: 'VOUCHER_WITHIN_CAP',
          validUntil: new Date(Date.now() + 86_400_000),
          maxUses: 1,
          usedCount: 0,
          revokedAt: null,
        })),
        updateMany: vi.fn(async () => ({ count: 1 })),
      },
    };

    await addSaleLine(
      db as never,
      scope,
      { ...lineInput, voucherId: 'voucher-a', voucherCashierPinVerified: true },
      { applyCounterPromotions: true }
    );

    expect(db.pharmacyPromotion.findMany).not.toHaveBeenCalled();
    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountKind: 'VOUCHER',
      discountMinor: 40,
      voucherId: 'voucher-a',
      approvedByUserId: 'manager-v',
      approvalPolicy: 'voucher:voucher-a',
      promotionId: undefined,
    });
    expect(db.pharmacyVoucher.updateMany).toHaveBeenCalledWith({
      where: expect.objectContaining({ id: 'voucher-a', usedCount: 0 }),
      data: { usedCount: { increment: 1 } },
    });
  });

  it('sells at full price when the only promotion would go below cost', async () => {
    const db = counterDb({}, [{ ...promotion, benefitBasisPoints: 6_000 }]);

    await addSaleLine(db as never, scope, lineInput, { applyCounterPromotions: true });

    expect(db.pharmacySaleLine.create.mock.calls[0]![0].data).toMatchObject({
      discountMinor: 0,
      promotionId: undefined,
    });
  });
});

describe('[DEF-10] add-line retry (DEV-874)', () => {
  it.each([undefined, 0])(
    'returns the original promoted line with requested discount %s without dispensing twice',
    async (discountMinor) => {
      const db = counterDb();
      const request = { ...lineInput, discountMinor };
      const first = await addSaleLine(db as never, scope, request, {
        applyCounterPromotions: true,
      });
      db.pharmacySaleLine.findFirst.mockResolvedValue({
        ...first.line,
        allocations: [
          {
            inventoryLotId: 'lot-a',
            stockLocationId: 'location-a',
            canonicalUnits: 10,
            stockMovementId: 'movement-a',
          },
        ],
      });
      db.pharmacySaleLine.create.mockRejectedValue(new Error('P2002 duplicate key'));
      const allocationCalls = vi.mocked(allocateForSale).mock.calls.length;

      const replay = await addSaleLine(db as never, scope, request, {
        applyCounterPromotions: true,
      });

      expect(replay).toMatchObject({
        line: first.line,
        replayed: true,
        allocation: {
          movementIds: ['movement-a'],
          allocations: [{ inventoryLotId: 'lot-a', stockLocationId: 'location-a', units: 10 }],
        },
      });
      expect(db.pharmacySaleLine.create).toHaveBeenCalledOnce();
      expect(vi.mocked(allocateForSale).mock.calls.length).toBe(allocationCalls);
      expect(db.pharmacyPromotion.findMany).toHaveBeenCalledOnce();
      expect(db.pharmacySaleEvent.create).toHaveBeenCalledOnce();
      expect(db.pharmacySaleLineAllocation.create).toHaveBeenCalledOnce();
    }
  );

  it('refuses a reused key for a different quantity before stock changes', async () => {
    const db = counterDb();
    const first = await addSaleLine(db as never, scope, lineInput);
    db.pharmacySaleLine.findFirst.mockResolvedValue({ ...first.line, allocations: [] });
    const allocationCalls = vi.mocked(allocateForSale).mock.calls.length;
    await expect(addSaleLine(db as never, scope, { ...lineInput, quantity: 2 })).rejects.toThrow(
      'IDEMPOTENCY_CONFLICT'
    );
    expect(db.pharmacySaleLine.create).toHaveBeenCalledOnce();
    expect(vi.mocked(allocateForSale).mock.calls.length).toBe(allocationCalls);
  });
});

describe('add-line replay discount identity (DEV-874)', () => {
  const saved = (discount: Record<string, unknown>) => ({
    ...lineInput,
    branchId: scope.branchId,
    voucherId: null,
    promotionId: null,
    discountKind: null,
    discountMinor: 0,
    ...discount,
    allocations: [],
  });

  it.each([
    ['omits a saved manual discount', { discountKind: 'DISCOUNT', discountMinor: 50 }, {}],
    [
      'changes a saved manual discount',
      { discountKind: 'DISCOUNT', discountMinor: 50 },
      { discountKind: 'DISCOUNT' as const, discountMinor: 40 },
    ],
    ['adds a discount to an undiscounted line', {}, { discountKind: 'DISCOUNT' as const }],
    [
      'adds a manual discount to a promoted line',
      { promotionId: 'promotion-a', discountKind: 'PROMOTION', discountMinor: 20 },
      { discountKind: 'DISCOUNT' as const, discountMinor: 20 },
    ],
  ])('refuses a retry that %s', async (_change, stored, requested) => {
    const db = counterDb();
    db.pharmacySaleLine.findFirst.mockResolvedValue(saved(stored));
    await expect(addSaleLine(db as never, scope, { ...lineInput, ...requested })).rejects.toThrow(
      'IDEMPOTENCY_CONFLICT'
    );
    expect(db.pharmacySaleLine.create).not.toHaveBeenCalled();
  });

  it('replays the same manual discount', async () => {
    const db = counterDb();
    db.pharmacySaleLine.findFirst.mockResolvedValue(
      saved({ discountKind: 'DISCOUNT', discountMinor: 50 })
    );
    await expect(
      addSaleLine(db as never, scope, { ...lineInput, discountKind: 'DISCOUNT', discountMinor: 50 })
    ).resolves.toMatchObject({ replayed: true, line: { discountMinor: 50 } });
    expect(db.pharmacySaleLine.create).not.toHaveBeenCalled();
  });
});

describe('add-line replay scope (DEV-874)', () => {
  it.each([
    ['branch', { branchId: 'other-branch' }],
    ['sale', { saleId: 'other-sale' }],
    ['medicine', { medicineId: 'other-medicine' }],
    ['presentation', { presentationId: 'other-presentation' }],
    ['pack', { packLevelId: 'other-pack' }],
    ['unit', { saleUnit: 'UNIT' }],
    ['conversion', { canonicalUnitsPerSaleUnit: 1 }],
    ['voucher', { voucherId: 'other-voucher' }],
  ])('does not return a stored line with a different %s', async (_field, change) => {
    const db = counterDb();
    db.pharmacySaleLine.findFirst.mockResolvedValue({
      ...lineInput,
      branchId: scope.branchId,
      voucherId: null,
      ...change,
      allocations: [],
    });
    await expect(addSaleLine(db as never, scope, lineInput)).rejects.toThrow(
      'IDEMPOTENCY_CONFLICT'
    );
    expect(db.pharmacySaleLine.create).not.toHaveBeenCalled();
    expect(db.pharmacySale.updateMany).not.toHaveBeenCalled();
  });
});
