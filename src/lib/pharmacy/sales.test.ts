import { describe, expect, it, vi } from 'vitest';

import {
  addSaleLine,
  addRestockInterest,
  captureSafeRestockArrival,
  changeSaleStatus,
  demandAggregate,
  linkRestockRecoveries,
  PharmacySaleError,
  priceFromLot,
  recoverDemandWithAlternate,
  recoverRestockInterest,
  returnSaleLine,
  validateDiscount,
} from './sales';

// The persisted regulatory gate has its own suites (regulatory.test.ts, sale-regulatory-gate.test.ts).
vi.mock('./regulatory', async () => ({
  ...(await vi.importActual<typeof import('./regulatory')>('./regulatory')),
  assertStoredPharmacyMayOperate: vi.fn(async () => undefined),
}));
// DEV-842: the CRM licence is resolved per test through `crmLicensed`.
const crmLicensed = vi.hoisted(() => ({ value: true }));
vi.mock('@/lib/entitlements', async () => ({
  ...(await vi.importActual<typeof import('@/lib/entitlements')>('@/lib/entitlements')),
  resolveOrganizationEntitlements: vi.fn(async () => ({})),
  hasModule: vi.fn((_view: unknown, key: string) => key === 'pharmacy-crm' && crmLicensed.value),
}));
// Finance posting is outside these physical return-disposition assertions.
vi.mock('./finance-postings', async () => ({
  ...(await vi.importActual<typeof import('./finance-postings')>('./finance-postings')),
  postSaleReturnEntry: vi.fn(async () => undefined),
}));

const scope = { organizationId: 'org-a', branchId: 'branch-a', actorId: 'user-a' };
// DEV-821: these void suites run as a manager; bill ownership has its own cases below.
const manager = { kind: 'COUNTER', actorIsManager: true } as const;

describe('POS sale voiding', () => {
  it('restores exact allocated canonical units once with append-only reversals', async () => {
    let status = 'OPEN';
    const originals = [
      {
        id: 'sale-movement-a',
        inventoryLotId: 'lot-a',
        stockLocationId: 'shelf-a',
        disposition: 'AVAILABLE',
        quantityUnits: -7,
        sealedPackDelta: 0,
        looseUnitDelta: -7,
        idempotencyKey: 'sale:line-a:0',
      },
      {
        id: 'sale-movement-b',
        inventoryLotId: 'lot-b',
        stockLocationId: 'shelf-b',
        disposition: 'AVAILABLE',
        quantityUnits: -5,
        sealedPackDelta: -1,
        looseUnitDelta: 0,
        idempotencyKey: 'sale:line-a:1',
      },
    ];
    const reversals: Array<Record<string, unknown>> = [];
    let allocationQuery: Record<string, unknown> | undefined;
    const db = {
      // DEV-825: reversals lock their balance rows first.
      $queryRaw: async () => [],
      // A void also releases the bill's prescription fills (none in these bills).
      $executeRaw: async () => 0,
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-a', status, lines: [] }),
        // Keeps this regression runnable against the original implementation:
        // baseline reaches reversal assertions and fails on missing behavior,
        // rather than failing because its former update method is absent.
        update: async ({ data }: { data: { status: string } }) => {
          status = data.status;
          return { id: 'sale-a', status };
        },
        updateMany: async ({
          where,
          data,
        }: {
          where: { status: string };
          data: { status: string };
        }) => {
          if (status !== where.status) return { count: 0 };
          status = data.status;
          return { count: 1 };
        },
      },
      pharmacySaleLineAllocation: {
        findMany: async (query: Record<string, unknown>) => {
          allocationQuery = query;
          return originals.map((movement) => ({ stockMovementId: movement.id }));
        },
      },
      pharmacyStockMovement: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          originals.find((movement) => movement.id === where.id) ?? null,
        findMany: async () => originals,
        create: async ({ data }: { data: Record<string, unknown> }) => {
          reversals.push(data);
          return { id: `reversal-${reversals.length}`, ...data };
        },
      },
      pharmacyControlledRegisterEntry: { findMany: async () => [] },
      // DEV-92: a void releases any pack serial the bill claimed.
      pharmacySoldPackSerial: { updateMany: vi.fn(async () => ({ count: 0 })) },
      pharmacySaleEvent: { create: async ({ data }: { data: Record<string, unknown> }) => data },
      // DEV-623: no money was taken on this bill.
      pharmacyTender: { findMany: async () => [] },
    };

    await changeSaleStatus(db as never, scope, 'sale-a', 'void', manager, 'Customer cancelled');
    expect(db.pharmacySoldPackSerial.updateMany).toHaveBeenCalledTimes(1);

    expect(allocationQuery).toMatchObject({
      where: {
        organizationId: 'org-a',
        branchId: 'branch-a',
        saleLine: { saleId: 'sale-a' },
      },
      select: { stockMovementId: true },
    });
    expect(originals.map((movement) => movement.quantityUnits)).toEqual([-7, -5]);
    expect(reversals).toEqual([
      expect.objectContaining({
        reversesMovementId: 'sale-movement-a',
        quantityUnits: 7,
        looseUnitDelta: 7,
      }),
      expect.objectContaining({
        reversesMovementId: 'sale-movement-b',
        quantityUnits: 5,
        sealedPackDelta: 1,
      }),
    ]);
    expect(Math.abs(Number(reversals[0]?.sealedPackDelta))).toBe(0);
    expect(Math.abs(Number(reversals[1]?.looseUnitDelta))).toBe(0);
    expect(reversals.reduce((units, movement) => units + Number(movement.quantityUnits), 0)).toBe(
      12
    );

    await expect(changeSaleStatus(db as never, scope, 'sale-a', 'void', manager)).rejects.toThrow(
      'INVALID_STATE'
    );
    expect(reversals).toHaveLength(2);
  });

  it('voids a HELD bill directly and puts its stock back (DEV-623)', async () => {
    let status = 'HELD';
    const original = {
      id: 'held-movement',
      inventoryLotId: 'lot-a',
      stockLocationId: 'shelf-a',
      disposition: 'AVAILABLE',
      quantityUnits: -20,
      sealedPackDelta: -2,
      looseUnitDelta: 0,
      idempotencyKey: 'sale:held-line:0',
    };
    const reversals: Array<Record<string, unknown>> = [];
    const events: Array<Record<string, unknown>> = [];
    const claims: Array<Record<string, unknown>> = [];
    const db = {
      // DEV-825: reversals lock their balance rows first.
      $queryRaw: async () => [],
      // A void also releases the bill's prescription fills (none in these bills).
      $executeRaw: async () => 0,
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-held', status, lines: [] }),
        updateMany: async ({
          where,
          data,
        }: {
          where: { status: string };
          data: { status: string };
        }) => {
          claims.push(where);
          if (status !== where.status) return { count: 0 };
          status = data.status;
          return { count: 1 };
        },
      },
      pharmacySaleLineAllocation: {
        findMany: async () => [{ stockMovementId: original.id }],
      },
      pharmacyStockMovement: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === original.id ? original : null,
        findMany: async () => [original],
        create: async ({ data }: { data: Record<string, unknown> }) => {
          reversals.push(data);
          return { id: `reversal-${reversals.length}`, ...data };
        },
      },
      pharmacyControlledRegisterEntry: { findMany: async () => [] },
      pharmacySaleEvent: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          events.push(data);
          return data;
        },
      },
      // A part payment that was refunded in full no longer blocks the void.
      pharmacyTender: {
        findMany: async () => [{ amountMinor: 500, refunds: [{ amountMinor: 500 }] }],
      },
      // DEV-92: a void releases any pack serial the bill claimed.
      pharmacySoldPackSerial: { updateMany: async () => ({ count: 0 }) },
    };

    await changeSaleStatus(db as never, scope, 'sale-held', 'void', manager, 'Lost to a reload');

    expect(status).toBe('VOID');
    // The claim is conditional on the status read, so a concurrent resume loses.
    expect(claims).toEqual([expect.objectContaining({ id: 'sale-held', status: 'HELD' })]);
    expect(reversals).toEqual([
      expect.objectContaining({ reversesMovementId: 'held-movement', quantityUnits: 20 }),
    ]);
    expect(events).toEqual([expect.objectContaining({ kind: 'VOIDED' })]);
  });

  it('keeps the void reason text and code on the void event and its reversals (DEV-508)', async () => {
    let status = 'HELD';
    const original = {
      id: 'held-movement',
      inventoryLotId: 'lot-a',
      stockLocationId: 'shelf-a',
      disposition: 'AVAILABLE',
      quantityUnits: -20,
      sealedPackDelta: -2,
      looseUnitDelta: 0,
      idempotencyKey: 'sale:held-line:0',
    };
    const reversals: Array<Record<string, unknown>> = [];
    const events: Array<Record<string, unknown>> = [];
    const claims: Array<Record<string, unknown>> = [];
    const db = {
      // DEV-825: reversals lock their balance rows first.
      $queryRaw: async () => [],
      // A void also releases the bill's prescription fills (none in these bills).
      $executeRaw: async () => 0,
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-held', status, lines: [] }),
        updateMany: async ({
          where,
          data,
        }: {
          where: { status: string };
          data: { status: string };
        }) => {
          claims.push(where);
          if (status !== where.status) return { count: 0 };
          status = data.status;
          return { count: 1 };
        },
      },
      pharmacySaleLineAllocation: {
        findMany: async () => [{ stockMovementId: original.id }],
      },
      pharmacyStockMovement: {
        findFirst: async ({ where }: { where: { id: string } }) =>
          where.id === original.id ? original : null,
        findMany: async () => [original],
        create: async ({ data }: { data: Record<string, unknown> }) => {
          reversals.push(data);
          return { id: `reversal-${reversals.length}`, ...data };
        },
      },
      pharmacyControlledRegisterEntry: { findMany: async () => [] },
      pharmacySaleEvent: {
        create: async ({ data }: { data: Record<string, unknown> }) => {
          events.push(data);
          return data;
        },
      },
      // A part payment that was refunded in full no longer blocks the void.
      pharmacyTender: {
        findMany: async () => [{ amountMinor: 500, refunds: [{ amountMinor: 500 }] }],
      },
      // DEV-92: a void releases any pack serial the bill claimed.
      pharmacySoldPackSerial: { updateMany: async () => ({ count: 0 }) },
    };

    await changeSaleStatus(
      db as never,
      scope,
      'sale-held',
      'void',
      manager,
      'Duplicate bill',
      undefined,
      { voidReasonCode: 'DUPLICATE_BILL' }
    );

    expect(status).toBe('VOID');
    expect(reversals).toEqual([
      expect.objectContaining({ reversesMovementId: 'held-movement', reason: 'Duplicate bill' }),
    ]);
    expect(events).toEqual([
      expect.objectContaining({
        kind: 'VOIDED',
        actorId: 'user-a',
        reason: 'Duplicate bill',
        payload: { voidReasonCode: 'DUPLICATE_BILL' },
      }),
    ]);
  });

  it.each(['OPEN', 'HELD'])(
    'refuses to void a %s bill that still holds unrefunded payment (DEV-623)',
    async (current) => {
      let status = current;
      const tenderQueries: unknown[] = [];
      const allocationReads = vi.fn();
      const stockWrites = vi.fn();
      const events = vi.fn();
      const db = {
        pharmacySale: {
          findFirst: async () => ({ id: 'sale-a', status, lines: [] }),
          updateMany: async ({ data }: { data: { status: string } }) => {
            status = data.status;
            return { count: 1 };
          },
        },
        pharmacyTender: {
          findMany: async (query: unknown) => {
            tenderQueries.push(query);
            // A split payment: one tender part-refunded, one untouched.
            return [
              { amountMinor: 1000, refunds: [{ amountMinor: 400 }] },
              { amountMinor: 300, refunds: [] },
            ];
          },
        },
        pharmacySaleLineAllocation: { findMany: allocationReads },
        pharmacyStockMovement: { create: stockWrites },
        pharmacySaleEvent: { create: events },
      };

      await expect(changeSaleStatus(db as never, scope, 'sale-a', 'void', manager)).rejects.toThrow(
        'BILL_HAS_PAYMENTS'
      );
      expect(tenderQueries).toEqual([
        {
          // DEV-764: points tenders are released by the void, not refunded before it.
          where: {
            organizationId: 'org-a',
            branchId: 'branch-a',
            saleId: 'sale-a',
            type: { not: 'LOYALTY' },
          },
          select: {
            id: true,
            type: true,
            provider: true,
            amountMinor: true,
            refunds: { select: { id: true, amountMinor: true } },
          },
        },
      ]);
      // Refused before any stock is reversed or event recorded; the transaction
      // rolls the status claim back.
      expect(allocationReads).not.toHaveBeenCalled();
      expect(stockWrites).not.toHaveBeenCalled();
      expect(events).not.toHaveBeenCalled();
    }
  );

  // DEV-743: a card-terminal charge goes back through the provider, so the void says so.
  it('refuses to void a bill paid on the card terminal, naming the provider refund', async () => {
    const attemptCounts: unknown[] = [];
    const allocationReads = vi.fn();
    const db = {
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-a', status: 'OPEN', lines: [] }),
        updateMany: async () => ({ count: 1 }),
      },
      pharmacyTender: {
        findMany: async () => [
          // A refunded cash part and a manual card part are never terminal tenders.
          { id: 'cash-1', type: 'CASH', provider: null, amountMinor: 200, refunds: [] },
          {
            id: 'manual-1',
            type: 'CARD',
            provider: 'MANUAL_TERMINAL',
            amountMinor: 100,
            refunds: [],
          },
          {
            id: 'terminal-1',
            type: 'CARD',
            provider: 'FAKE_TERMINAL',
            amountMinor: 700,
            refunds: [],
          },
        ],
      },
      pharmacyCardTerminalAttempt: {
        count: async (query: unknown) => {
          attemptCounts.push(query);
          return 1;
        },
      },
      pharmacySaleLineAllocation: { findMany: allocationReads },
    };

    await expect(changeSaleStatus(db as never, scope, 'sale-a', 'void', manager)).rejects.toThrow(
      'BILL_HAS_CARD_TERMINAL_PAYMENT'
    );
    expect(attemptCounts).toEqual([
      {
        where: { organizationId: 'org-a', branchId: 'branch-a', tenderId: { in: ['terminal-1'] } },
      },
    ]);
    expect(allocationReads).not.toHaveBeenCalled();
  });

  // DEV-821: a void releases the bill's stock, so another counter user cannot do it.
  it.each(['OPEN', 'HELD'])(
    "refuses a cashier voiding another cashier's %s bill before claiming it",
    async (current) => {
      const updateMany = vi.fn();
      const stockWrites = vi.fn();
      const db = {
        pharmacySale: {
          findFirst: async () => ({
            id: 'sale-a',
            status: current,
            createdByUserId: 'user-b',
            lines: [],
          }),
          updateMany,
        },
        pharmacyStockMovement: { create: stockWrites },
      };
      await expect(
        changeSaleStatus(db as never, scope, 'sale-a', 'void', {
          kind: 'COUNTER',
          actorIsManager: false,
        })
      ).rejects.toThrow('NOT_BILL_OWNER');
      expect(updateMany).not.toHaveBeenCalled();
      expect(stockWrites).not.toHaveBeenCalled();
    }
  );

  it('fails closed when a caller supplies no void authority', async () => {
    const updateMany = vi.fn();
    const db = {
      pharmacySale: {
        findFirst: async () => ({
          id: 'sale-a',
          status: 'HELD',
          createdByUserId: 'user-a',
          lines: [],
        }),
        updateMany,
      },
    };
    await expect(
      changeSaleStatus(db as never, scope, 'sale-a', 'void', undefined as never)
    ).rejects.toThrow('NOT_BILL_OWNER');
    expect(updateMany).not.toHaveBeenCalled();
  });

  it.each([
    ['the cashier who opened it', 'user-a', false],
    ['a manager or owner', 'user-b', true],
  ])('lets %s void a held bill', async (_who, createdByUserId, actorIsManager) => {
    let status = 'HELD';
    const db = {
      // A void also releases the bill's prescription fills (none in this bill).
      $executeRaw: async () => 0,
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-a', status, createdByUserId, lines: [] }),
        updateMany: async ({ data }: { data: { status: string } }) => {
          status = data.status;
          return { count: 1 };
        },
      },
      pharmacyTender: { findMany: async () => [] },
      pharmacySaleLineAllocation: { findMany: async () => [] },
      pharmacyStockMovement: { findMany: async () => [] },
      pharmacyControlledRegisterEntry: { findMany: async () => [] },
      pharmacySaleEvent: { create: async ({ data }: { data: unknown }) => data },
      // DEV-92: a void releases any pack serial the bill claimed.
      pharmacySoldPackSerial: { updateMany: async () => ({ count: 0 }) },
    };
    await changeSaleStatus(db as never, scope, 'sale-a', 'void', {
      kind: 'COUNTER',
      actorIsManager,
    });
    expect(status).toBe('VOID');
  });

  it.each(['QUOTATION', 'COMPLETED', 'VOID'])(
    'still refuses to void a %s sale',
    async (current) => {
      const updateMany = vi.fn();
      const db = {
        pharmacySale: {
          findFirst: async () => ({ id: 'sale-a', status: current, lines: [] }),
          updateMany,
        },
      };
      await expect(changeSaleStatus(db as never, scope, 'sale-a', 'void', manager)).rejects.toThrow(
        'INVALID_STATE'
      );
      expect(updateMany).not.toHaveBeenCalled();
    }
  );

  it('stops a losing add-line race before stock allocation', async () => {
    let medicineReads = 0;
    const db = {
      $queryRaw: vi.fn(async () => []),
      // A void also releases the bill's prescription fills (none in these bills).
      $executeRaw: vi.fn(async () => 0),
      pharmacySaleLine: { findFirst: vi.fn(async () => null) },
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-a', status: 'OPEN' }),
        updateMany: async () => ({ count: 0 }),
      },
      medicine: {
        findFirst: async () => {
          medicineReads += 1;
          return null;
        },
      },
    };

    await expect(
      addSaleLine(db as never, scope, {
        saleId: 'sale-a',
        medicineId: 'medicine-a',
        presentationId: 'presentation-a',
        packLevelId: 'pack-level-a',
        saleUnit: 'UNIT',
        quantity: 1,
        canonicalUnitsPerSaleUnit: 1,
        idempotencyKey: 'line-a',
      })
    ).rejects.toThrow('INVALID_STATE');
    expect(medicineReads).toBe(0);
  });
});

describe('DEV-819 voucher uses on a voided bill', () => {
  it('gives back the voucher uses taken by an unpaid bill when it is voided', async () => {
    let status = 'OPEN';
    const released: unknown[] = [];
    const db = {
      // A void also releases the bill's prescription fills (none in this bill).
      $executeRaw: async () => 0,
      pharmacySale: {
        findFirst: async () => ({
          id: 'sale-a',
          status,
          lines: [
            { voucherId: 'voucher-a', medicine: { controlled: false } },
            { voucherId: 'voucher-a', medicine: { controlled: false } },
            { voucherId: null, medicine: { controlled: false } },
          ],
        }),
        updateMany: async ({
          where,
          data,
        }: {
          where: { status: string };
          data: { status: string };
        }) => {
          if (status !== where.status) return { count: 0 };
          status = data.status;
          return { count: 1 };
        },
      },
      pharmacyVoucher: {
        updateMany: async (args: unknown) => {
          released.push(args);
          return { count: 1 };
        },
      },
      pharmacySaleLineAllocation: { findMany: async () => [] },
      pharmacyStockMovement: {
        findFirst: async () => null,
        findMany: async () => [],
        create: async () => ({}),
      },
      pharmacyControlledRegisterEntry: { findMany: async () => [] },
      pharmacySaleEvent: { create: async ({ data }: { data: Record<string, unknown> }) => data },
      pharmacyTender: { findMany: async () => [] },
      // DEV-92: a void releases any pack serial the bill claimed.
      pharmacySoldPackSerial: { updateMany: async () => ({ count: 0 }) },
    };

    await changeSaleStatus(db as never, scope, 'sale-a', 'void', manager, 'Wrong bill');

    expect(released).toEqual([
      {
        where: {
          id: 'voucher-a',
          organizationId: 'org-a',
          branchId: 'branch-a',
          usedCount: { gte: 2 },
        },
        data: { usedCount: { decrement: 2 } },
      },
    ]);
  });
});

describe('DEV-27 voucher scoping at the POS', () => {
  const storedVoucher = {
    id: 'voucher-a',
    discountMinor: 100,
    eligibleCategories: ['NON_DRUG'],
    issuedByUserId: 'owner-a',
    approvedByUserId: 'owner-a' as string | null,
    approvalPolicy: 'VOUCHER_WITHIN_CAP' as string | null,
    validUntil: new Date(Date.now() + 86_400_000) as Date | null,
    maxUses: 5,
    usedCount: 0,
    revokedAt: null as Date | null,
  };
  const issuer = {
    id: 'owner-a',
    organizationId: 'org-a',
    status: 'ACTIVE',
    role: 'ADMIN',
    department: null,
  };
  function voucherDb(
    medicine: Record<string, unknown>,
    voucher: typeof storedVoucher | null = storedVoucher,
    options: {
      issuer?: Record<string, unknown> | null;
      taken?: number;
      branchActive?: boolean;
      assigned?: boolean;
      reachRole?: { key: string; isSystem: boolean; permissions: never[] };
      reachOverrides?: { capability: string; effect: string }[];
    } = {}
  ) {
    const state = {
      allocations: 0,
      voucherReads: 0,
      voucherWhere: undefined as unknown,
      useWhere: undefined as unknown,
    };
    const issuerRow = options.issuer === undefined ? issuer : options.issuer;
    return {
      state,
      $queryRaw: vi.fn(async () => []),
      pharmacySaleLine: { findFirst: vi.fn(async () => null) },
      pharmacySale: {
        findFirst: async () => ({ id: 'sale-a', status: 'OPEN' }),
        updateMany: async () => ({ count: 1 }),
      },
      medicine: { findFirst: async () => ({ id: 'medicine-a', saleable: true, ...medicine }) },
      pharmacyBranch: {
        findFirst: async () => (options.branchActive === false ? null : { id: 'branch-a' }),
        findMany: async () => [{ id: 'branch-a' }],
      },
      // OW3: the issuer reaches the branch by an assignment unless the test says otherwise.
      pharmacyBranchAssignment: {
        findMany: async () => (options.assigned === false ? [] : [{ branchId: 'branch-a' }]),
      },
      // DEV-830: the stored pack setup the server derives the line multiplier from.
      packLevel: {
        findMany: async () => [
          { id: 'pack-level-a', level: 'UNIT', parentPackLevelId: null, unitsPerParent: 1 },
        ],
      },
      user: {
        // `branchReach` selects the role and overrides; the member check selects neither.
        findFirst: async (args?: { select?: { permissionOverrides?: unknown } }) =>
          issuerRow && args?.select?.permissionOverrides
            ? {
                status: issuerRow.status,
                role: issuerRow.role,
                organizationRole: options.reachRole ?? null,
                permissionOverrides: options.reachOverrides ?? [],
              }
            : issuerRow,
        findUnique: async () =>
          issuerRow ? { organizationRole: null, permissionOverrides: [] } : null,
      },
      pharmacyVoucher: {
        findFirst: async (args: { where: unknown }) => {
          state.voucherReads += 1;
          state.voucherWhere = args.where;
          return voucher;
        },
        updateMany: async (args: { where: unknown }) => {
          state.useWhere = args.where;
          return { count: options.taken ?? 1 };
        },
      },
      pharmacyInventoryLot: {
        findMany: async () => {
          state.allocations += 1;
          return [];
        },
      },
    };
  }
  const line = {
    saleId: 'sale-a',
    medicineId: 'medicine-a',
    presentationId: 'presentation-a',
    packLevelId: 'pack-level-a',
    saleUnit: 'UNIT' as const,
    quantity: 1,
    canonicalUnitsPerSaleUnit: 1,
    voucherId: 'voucher-a',
    voucherCashierPinVerified: true as const,
    idempotencyKey: 'line-a',
  };
  const flags = { rx: false, otc: false, restricted: false, controlled: false };

  it.each([
    ['Rx', { ...flags, rx: true, productFamily: 'PHARMACEUTICAL' }],
    ['OTC drug', { ...flags, otc: true, productFamily: 'PHARMACEUTICAL' }],
    ['supplement', { ...flags, productFamily: 'ALTERNATIVE' }],
    ['medical device', { ...flags, productFamily: 'DEVICE' }],
  ])('refuses a stored voucher on a %s line before allocating stock', async (_label, medicine) => {
    const db = voucherDb(medicine);
    await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_CATEGORY_REFUSED')
    );
    expect(db.state.allocations).toBe(0);
    expect(db.state.voucherWhere).toEqual({
      id: 'voucher-a',
      organizationId: 'org-a',
      branchId: 'branch-a',
      active: true,
      revokedAt: null,
      validUntil: { gt: expect.any(Date) },
    });
  });

  it('enforces the allowlist stored on the voucher, not one sent by the caller', async () => {
    const db = voucherDb(
      { ...flags, otc: true, productFamily: 'PHARMACEUTICAL' },
      { ...storedVoucher, eligibleCategories: ['OTC_DRUG'] }
    );
    await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_CATEGORY_REFUSED')
    );
  });

  it('refuses a missing, expired or caller-priced voucher', async () => {
    const frontShop = { ...flags, productFamily: 'FRONT_SHOP' };
    for (const [db, input] of [
      [voucherDb(frontShop, null), line],
      [voucherDb(frontShop, { ...storedVoucher, validUntil: new Date(Date.now() - 1000) }), line],
      [voucherDb(frontShop), { ...line, discountMinor: 5000 }],
      [voucherDb(frontShop), { ...line, discountKind: 'DISCOUNT' as const }],
      [voucherDb(frontShop), { ...line, approvedByUserId: 'cashier-a' }],
    ] as const) {
      await expect(addSaleLine(db as never, scope, input)).rejects.toThrow(
        new PharmacySaleError('VOUCHER_INVALID')
      );
      expect(db.state.allocations).toBe(0);
    }
  });

  const frontShop = { ...flags, productFamily: 'FRONT_SHOP' };

  it('DEV-819: refuses a voucher line without the cashier PIN before reading the voucher', async () => {
    const db = voucherDb(frontShop);
    const withoutPin: Omit<typeof line, 'voucherCashierPinVerified'> &
      Partial<Pick<typeof line, 'voucherCashierPinVerified'>> = { ...line };
    delete withoutPin.voucherCashierPinVerified;
    await expect(addSaleLine(db as never, scope, withoutPin)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_PIN_REQUIRED')
    );
    expect(db.state.voucherReads).toBe(0);
    expect(db.state.allocations).toBe(0);
  });

  it('DEV-819: refuses a used-up, revoked or never-expiring voucher', async () => {
    for (const voucher of [
      { ...storedVoucher, usedCount: 5 },
      { ...storedVoucher, revokedAt: new Date() },
      { ...storedVoucher, validUntil: null },
    ]) {
      const db = voucherDb(frontShop, voucher);
      await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
        new PharmacySaleError('VOUCHER_INVALID')
      );
      expect(db.state.useWhere).toBeUndefined();
      expect(db.state.allocations).toBe(0);
    }
  });

  it('DEV-842: refuses redemption once the branch is inactive or the CRM module is unlicensed', async () => {
    const inactive = voucherDb(frontShop, storedVoucher, { branchActive: false });
    await expect(addSaleLine(inactive as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_INVALID')
    );
    expect(inactive.state.useWhere).toBeUndefined();
    crmLicensed.value = false;
    try {
      const unlicensed = voucherDb(frontShop);
      await expect(addSaleLine(unlicensed as never, scope, line)).rejects.toThrow(
        new PharmacySaleError('VOUCHER_INVALID')
      );
      expect(unlicensed.state.useWhere).toBeUndefined();
      expect(unlicensed.state.allocations).toBe(0);
    } finally {
      crmLicensed.value = true;
    }
  });

  it("DEV-819: re-checks the issuer's owner rights when the voucher is redeemed", async () => {
    for (const issuerRow of [
      null,
      { ...issuer, role: 'EMPLOYEE' },
      { ...issuer, status: 'SUSPENDED' },
      { ...issuer, organizationId: 'org-b' },
    ]) {
      const db = voucherDb(frontShop, storedVoucher, { issuer: issuerRow });
      await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
        new PharmacySaleError('VOUCHER_INVALID')
      );
      expect(db.state.useWhere).toBeUndefined();
      expect(db.state.allocations).toBe(0);
    }
  });

  // OW3: the issuer must reach the branch; role ADMIN alone does not cross branches.
  it('refuses a voucher whose mere administrator issuer is not assigned to the branch', async () => {
    const db = voucherDb(frontShop, storedVoucher, { assigned: false });
    await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_INVALID')
    );
    expect(db.state.useWhere).toBeUndefined();
    expect(db.state.allocations).toBe(0);
  });

  it.each([
    ['owner', { reachRole: { key: 'owner', isSystem: true, permissions: [] } }],
    [
      'non-owner holder of the all-branches grant',
      { reachOverrides: [{ capability: 'pharmacy:all-branches', effect: 'ALLOW' }] },
    ],
  ])('passes the issuer check for the %s without an assignment', async (_who, reach) => {
    const db = voucherDb(frontShop, storedVoucher, { assigned: false, ...reach });
    await addSaleLine(db as never, scope, line).catch(() => undefined);
    expect(db.state.useWhere).toBeDefined();
  });

  it('DEV-819: refuses a voucher above the value cap that the issuer approved alone', async () => {
    const db = voucherDb(frontShop, { ...storedVoucher, discountMinor: 150_000 });
    await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_INVALID')
    );
    expect(db.state.allocations).toBe(0);
  });

  it('DEV-819: takes one use with a compare-and-set and refuses a lost race', async () => {
    const db = voucherDb(frontShop, { ...storedVoucher, usedCount: 4 }, { taken: 0 });
    await expect(addSaleLine(db as never, scope, line)).rejects.toThrow(
      new PharmacySaleError('VOUCHER_INVALID')
    );
    expect(db.state.useWhere).toEqual({
      id: 'voucher-a',
      organizationId: 'org-a',
      branchId: 'branch-a',
      active: true,
      revokedAt: null,
      usedCount: 4,
    });
    expect(db.state.allocations).toBe(0);
  });
});

describe('POS-03 lot-derived pack/strip/unit pricing', () => {
  it('charges a full pack at its exact printed MRP without compounding loose-unit floors', () => {
    expect(
      priceFromLot({
        printedMrpMinor: 1_000,
        canonicalUnitsInPack: 3,
        canonicalUnitsPerSaleUnit: 3,
      })
    ).toEqual({ unitPriceMinor: 1_000, proRataCeilingMinor: 1_000 });
  });

  it('derives a strip price from the allocated lot printed MRP', () => {
    expect(
      priceFromLot({
        printedMrpMinor: 1_003,
        canonicalUnitsInPack: 20,
        canonicalUnitsPerSaleUnit: 10,
        roundingIncrementMinor: 1,
      })
    ).toEqual({ unitPriceMinor: 501, proRataCeilingMinor: 501 });
  });

  it('rounds down and never exceeds the pro-rata ceiling', () => {
    const price = priceFromLot({
      printedMrpMinor: 1_000,
      canonicalUnitsInPack: 3,
      canonicalUnitsPerSaleUnit: 1,
      roundingIncrementMinor: 5,
    });
    expect(price).toEqual({ unitPriceMinor: 330, proRataCeilingMinor: 333 });
    expect(price.unitPriceMinor).toBeLessThanOrEqual(price.proRataCeilingMinor);
  });

  it('rounds once at the partial sale-unit level', () => {
    expect(
      priceFromLot({
        printedMrpMinor: 1_000,
        canonicalUnitsInPack: 3,
        canonicalUnitsPerSaleUnit: 2,
        roundingIncrementMinor: 5,
      })
    ).toEqual({ unitPriceMinor: 665, proRataCeilingMinor: 666 });
  });
});

describe('DEM-03 restock interest', () => {
  it('refuses a contact when current reminders consent is not granted', async () => {
    const db = {
      unfulfilledDemandEvent: { findFirst: async () => ({ id: 'demand-a' }) },
      patientConsent: { findFirst: async () => ({ granted: false, revokedAt: null }) },
    };
    await expect(
      addRestockInterest(db as never, scope, {
        demandEventId: 'demand-a',
        patientId: 'patient-a',
        channel: 'WHATSAPP',
        quantityUnits: 2,
      })
    ).rejects.toThrow('CONSENT_REQUIRED');
  });

  it.each([
    {
      receivedAt: new Date(),
      state: 'ACTIVE',
      expiresAt: new Date('2026-01-01'),
      disposition: 'AVAILABLE',
    },
    {
      receivedAt: new Date(),
      state: 'ACTIVE',
      expiresAt: new Date('2027-01-01'),
      disposition: 'QUARANTINE',
    },
  ])(
    'does not queue for expired or quarantined arrivals',
    async ({ receivedAt, state, expiresAt, disposition }) => {
      let notifications = 0;
      const db = {
        pharmacyInventoryLot: {
          findFirst: async () => ({
            id: 'lot-a',
            receivedAt,
            batch: { medicineId: 'med-a', state, expiresAt },
            balances: disposition === 'AVAILABLE' ? [{ stockLocationId: 'shelf-a' }] : [],
          }),
        },
        pharmacyRestockNotification: {
          create: async () => {
            notifications += 1;
          },
        },
      };
      await expect(
        captureSafeRestockArrival(db as never, scope, {
          inventoryLotId: 'lot-a',
          at: new Date('2026-06-01'),
        })
      ).rejects.toThrow('UNSAFE_STOCK');
      expect(notifications).toBe(0);
    }
  );

  // DEV-845: refill-cycle and order holds are settled only by their own lifecycle.
  it.each(['refill-cycle:cycle-1', 'order:order-1', '  Refill-Cycle:cycle-1'])(
    'refuses a counter interest carrying the reserved campaign key %s',
    async (campaignKey) => {
      const findFirst = vi.fn(async () => ({ id: 'demand-a' }));
      const create = vi.fn(async () => ({ id: 'interest-a' }));
      const db = {
        unfulfilledDemandEvent: { findFirst },
        pharmacyRestockInterest: { create },
      };
      await expect(
        addRestockInterest(db as never, scope, {
          demandEventId: 'demand-a',
          quantityUnits: 1,
          campaignKey,
        })
      ).rejects.toThrow('INVALID_STATE');
      expect(findFirst).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
    }
  );

  it('keeps an ordinary campaign key on a counter interest', async () => {
    const create = vi.fn(async (args: { data: Record<string, unknown> }) => ({
      id: 'interest-a',
      ...args.data,
    }));
    const db = {
      unfulfilledDemandEvent: { findFirst: async () => ({ id: 'demand-a' }) },
      pharmacyRestockInterest: { create },
    };
    await expect(
      addRestockInterest(db as never, scope, {
        demandEventId: 'demand-a',
        quantityUnits: 1,
        campaignKey: 'winter-flu-2026',
      })
    ).resolves.toMatchObject({ campaignKey: 'winter-flu-2026' });
  });

  // DEV-845: the arrival response never carries the customer's phone.
  it('returns each queued notification without its destination phone', async () => {
    const phone = '03001234567';
    const created: Array<Record<string, unknown>> = [];
    const db = {
      // The restock tables bind the branch for row-level security first.
      $queryRaw: async () => [],
      pharmacyInventoryLot: {
        findFirst: async () => ({
          id: 'lot-a',
          receivedAt: new Date('2026-05-01'),
          batch: { medicineId: 'med-a', state: 'ACTIVE', expiresAt: new Date('2027-01-01') },
          balances: [{ stockLocationId: 'shelf-a' }],
        }),
      },
      pharmacyRestockInterest: {
        findMany: async () => [
          {
            id: 'interest-a',
            status: 'OPEN',
            // Waiting inside the back-in-stock window, as the stored row would be.
            createdAt: new Date('2026-05-31T23:00:00.000Z'),
            patientId: 'patient-a',
            channel: 'WHATSAPP',
            reserveOnArrival: false,
            quantityUnits: 1,
            patient: { phone },
          },
        ],
        update: async () => ({}),
      },
      patientConsent: {
        findFirst: async () => ({ id: 'consent-a', granted: true, revokedAt: null }),
      },
      pharmacyRestockNotification: {
        // Prisma returns only the selected fields; without a select, the whole row.
        create: async (args: { data: Record<string, unknown>; select?: Record<string, true> }) => {
          created.push(args.data);
          const row: Record<string, unknown> = {
            id: 'notification-a',
            status: 'CAPTURED',
            ...args.data,
          };
          return args.select
            ? Object.fromEntries(Object.keys(args.select).map((key) => [key, row[key]]))
            : row;
        },
      },
    };
    const result = await captureSafeRestockArrival(db as never, scope, {
      inventoryLotId: 'lot-a',
      at: new Date('2026-06-01'),
    });
    // The sender still gets the number, on the server.
    expect(created).toEqual([expect.objectContaining({ destination: phone })]);
    expect(result).toEqual([
      {
        interestId: 'interest-a',
        reservation: null,
        notification: { id: 'notification-a', status: 'CAPTURED', hasContact: true },
      },
    ]);
    expect(JSON.stringify(result)).not.toContain(phone);
  });

  it('attributes the completed receipt to the originating event and interest', async () => {
    const writes: Array<Record<string, unknown>> = [];
    const db = {
      pharmacyRestockInterest: {
        findFirst: async () => ({
          id: 'interest-a',
          demandEventId: 'demand-a',
          demandEvent: { requestedMedicineId: 'med-a' },
          notifications: [{ id: 'notice-a' }],
        }),
        update: async (args: { data: Record<string, unknown> }) => {
          writes.push(args.data);
          return { ...args.data, recoveredSale: { receiptNumber: 42 } };
        },
      },
      pharmacySaleLine: {
        findFirst: async () => ({
          id: 'line-a',
          saleId: 'sale-a',
          medicineId: 'med-a',
          sale: {
            status: 'COMPLETED',
            receiptNumber: 42,
            completedAt: new Date('2026-06-02T00:00:00Z'),
          },
        }),
      },
      pharmacyMessageLog: {
        findMany: async () => [
          { dedupeKey: 'back-in-stock:notice-a', updatedAt: new Date('2026-06-01T00:00:00Z') },
        ],
      },
      unfulfilledDemandEvent: {
        update: async (args: { data: Record<string, unknown> }) => {
          writes.push(args.data);
          return args;
        },
      },
      pharmacyRestockReservation: { updateMany: async () => ({ count: 1 }) },
    };
    const result = await recoverRestockInterest(db as never, scope, {
      interestId: 'interest-a',
      saleLineId: 'line-a',
    });
    expect(writes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ status: 'RECOVERED', recoveredSaleLineId: 'line-a' }),
        expect.objectContaining({
          status: 'RECOVERED',
          recoveredSaleId: 'sale-a',
          recoveredSaleLineId: 'line-a',
        }),
      ])
    );
    expect(result).toMatchObject({ recoveredSale: { receiptNumber: 42 } });
  });
});

describe('DEV-79 back-in-stock capture and recovery', () => {
  const DAY = 86_400_000;
  const AT = new Date('2026-11-15T10:00:00.000Z');
  const ago = (days: number) => new Date(AT.getTime() - days * DAY);
  const policy = { requestExpiryDays: 14, recoveryWindowDays: 7 };

  function arrivalDb(interests: Array<Record<string, unknown>>, consentGranted = true) {
    const notified: string[] = [];
    let interestWhere: Record<string, unknown> | undefined;
    const db = {
      $queryRaw: async () => [],
      pharmacyInventoryLot: {
        findFirst: async () => ({
          id: 'lot-a',
          receivedAt: ago(0),
          batch: { medicineId: 'med-a', state: 'ACTIVE', expiresAt: new Date('2028-01-01') },
          balances: [{ stockLocationId: 'shelf-a' }],
        }),
      },
      pharmacyRestockInterest: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          interestWhere = args.where;
          return interests;
        },
        update: async () => ({}),
      },
      patientConsent: {
        findFirst: async () => ({ id: 'consent-a', granted: consentGranted, revokedAt: null }),
      },
      pharmacyRestockNotification: {
        create: async ({ data }: { data: { interestId: string } }) => {
          notified.push(data.interestId);
          return { id: `notice-${data.interestId}` };
        },
      },
    };
    return { db, notified, where: () => interestWhere };
  }
  const interest = (id: string, days: number) => ({
    id,
    status: 'OPEN',
    createdAt: ago(days),
    patientId: `patient-${id}`,
    channel: 'WHATSAPP',
    reserveOnArrival: false,
    quantityUnits: 1,
    patient: { phone: '03001234567' },
  });

  it('notifies waiting requests first-in, first-out and never after 14 days', async () => {
    const { db, notified, where } = arrivalDb([
      interest('newer', 2),
      interest('expired', 15),
      interest('oldest', 10),
    ]);
    await captureSafeRestockArrival(db as never, scope, {
      inventoryLotId: 'lot-a',
      at: AT,
      policy,
    });
    expect(notified).toEqual(['oldest', 'newer']);
    expect(where()).toMatchObject({ status: 'OPEN', createdAt: { gt: ago(14) } });
  });

  it('skips a customer whose consent was withdrawn without failing the rest', async () => {
    const { db, notified } = arrivalDb([interest('a', 1)], false);
    const result = await captureSafeRestockArrival(db as never, scope, {
      inventoryLotId: 'lot-a',
      at: AT,
      policy,
    });
    expect(notified).toEqual([]);
    expect(result).toEqual([{ interestId: 'a', reservation: null, notification: null }]);
  });

  function recoveryDb(
    lines: Array<{ id: string; medicineId: string; completedAt: Date; patientId: string | null }>,
    usedLineIds: string[] = [],
    /** When the provider accepted the notice; null when it was never sent. */
    sentAt: Date | null = ago(10)
  ) {
    const recovered: Array<{ interestId: string; saleLineId: string }> = [];
    let current = '';
    let logWhere: Record<string, unknown> | undefined;
    const db = {
      $queryRaw: async () => [],
      pharmacyMessageLog: {
        findMany: async (args: { where: Record<string, unknown> }) => {
          logWhere = args.where;
          return sentAt ? [{ dedupeKey: 'back-in-stock:notice-a', updatedAt: sentAt }] : [];
        },
      },
      pharmacyRestockInterest: {
        findMany: async (args: { where: Record<string, unknown> }) =>
          'recoveredSaleLineId' in args.where
            ? usedLineIds.map((id) => ({ recoveredSaleLineId: id }))
            : [
                {
                  id: 'interest-a',
                  patientId: 'patient-a',
                  demandEvent: { requestedMedicineId: 'med-a' },
                  notifications: [{ id: 'notice-a' }],
                },
              ],
        findFirst: async ({ where }: { where: { id: string } }) => {
          current = where.id;
          return {
            id: where.id,
            demandEventId: 'demand-a',
            demandEvent: { requestedMedicineId: 'med-a' },
            notifications: [{ id: 'notice-a' }],
          };
        },
        update: async ({ data }: { data: { recoveredSaleLineId: string } }) => {
          recovered.push({ interestId: current, saleLineId: data.recoveredSaleLineId });
          return { ...data, recoveredSale: null };
        },
      },
      pharmacySaleLine: {
        findMany: async () =>
          lines.map((line) => ({
            id: line.id,
            saleId: `sale-${line.id}`,
            medicineId: line.medicineId,
            sale: {
              completedAt: line.completedAt,
              customer: line.patientId ? { patientId: line.patientId } : null,
            },
          })),
        findFirst: async ({ where }: { where: { id: string } }) => {
          const line = lines.find((row) => row.id === where.id)!;
          return {
            id: line.id,
            saleId: `sale-${line.id}`,
            medicineId: line.medicineId,
            sale: { status: 'COMPLETED', receiptNumber: 7, completedAt: line.completedAt },
          };
        },
      },
      unfulfilledDemandEvent: { update: async () => ({}) },
      pharmacyRestockReservation: { updateMany: async () => ({ count: 0 }) },
    };
    return { db, recovered, logWhere: () => logWhere };
  }

  it('links a sale of the same SKU within 7 days of the notice, preferring the customer', async () => {
    const { db, recovered } = recoveryDb([
      { id: 'walk-in', medicineId: 'med-a', completedAt: ago(9), patientId: null },
      { id: 'customer', medicineId: 'med-a', completedAt: ago(5), patientId: 'patient-a' },
    ]);
    const linked = await linkRestockRecoveries(db as never, scope, { now: AT, policy });
    expect(recovered).toEqual([{ interestId: 'interest-a', saleLineId: 'customer' }]);
    expect(linked).toMatchObject([{ interestId: 'interest-a', saleId: 'sale-customer' }]);
  });

  it('opens the window only when the notice was actually sent, from the send time', async () => {
    const sale = [{ id: 'sale', medicineId: 'med-a', completedAt: ago(4), patientId: 'patient-a' }];
    const unsent = recoveryDb(sale, [], null);
    expect(await linkRestockRecoveries(unsent.db as never, scope, { now: AT, policy })).toEqual([]);
    expect(unsent.recovered).toEqual([]);
    expect(unsent.logWhere()).toMatchObject({
      kind: 'BACK_IN_STOCK',
      status: 'SENT',
      dedupeKey: { in: ['back-in-stock:notice-a'] },
    });
    // Queued ten days ago but sent five days ago: a sale four days ago is within 7 days of sending.
    const sentLate = recoveryDb(sale, [], ago(5));
    expect(
      await linkRestockRecoveries(sentLate.db as never, scope, { now: AT, policy })
    ).toHaveLength(1);
    // Sent after the sale: the sale cannot be a recovery.
    const sentAfterSale = recoveryDb(sale, [], ago(3));
    expect(
      await linkRestockRecoveries(sentAfterSale.db as never, scope, { now: AT, policy })
    ).toEqual([]);
  });

  it('manual recovery credits nothing before the notice was sent', async () => {
    const early = [{ id: 'early', medicineId: 'med-a', completedAt: ago(12), patientId: null }];
    const unsent = recoveryDb(early, [], null);
    await expect(
      recoverRestockInterest(unsent.db as never, scope, {
        interestId: 'interest-a',
        saleLineId: 'early',
      })
    ).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    const beforeSend = recoveryDb(early, [], ago(10));
    await expect(
      recoverRestockInterest(beforeSend.db as never, scope, {
        interestId: 'interest-a',
        saleLineId: 'early',
      })
    ).rejects.toMatchObject({ reason: 'INVALID_STATE' });
    expect(beforeSend.recovered).toEqual([]);
    const afterSend = recoveryDb(
      [{ id: 'ok', medicineId: 'med-a', completedAt: ago(5), patientId: null }],
      [],
      ago(10)
    );
    await recoverRestockInterest(afterSend.db as never, scope, {
      interestId: 'interest-a',
      saleLineId: 'ok',
    });
    expect(afterSend.recovered).toEqual([{ interestId: 'interest-a', saleLineId: 'ok' }]);
  });

  it('does not link a sale more than 7 days after the notice or already linked elsewhere', async () => {
    const late = recoveryDb([
      { id: 'late', medicineId: 'med-a', completedAt: ago(2.9), patientId: 'patient-a' },
    ]);
    expect(await linkRestockRecoveries(late.db as never, scope, { now: AT, policy })).toEqual([]);
    const used = recoveryDb(
      [{ id: 'taken', medicineId: 'med-a', completedAt: ago(9), patientId: 'patient-a' }],
      ['taken']
    );
    expect(await linkRestockRecoveries(used.db as never, scope, { now: AT, policy })).toEqual([]);
    expect(late.recovered).toEqual([]);
    expect(used.recovered).toEqual([]);
  });
});

describe('POS-04 discount guardrails', () => {
  it('fails closed for Rx/restricted/controlled medicine', () => {
    expect(() =>
      validateDiscount({
        regulated: true,
        discountMinor: 1,
        grossMinor: 100,
        costMinor: 20,
        maxDiscountBps: 10_000,
        approvedByUserId: 'manager',
        approvalPolicy: 'D06',
      })
    ).toThrow(new PharmacySaleError('REGULATED_DISCOUNT_REFUSED'));
  });

  it('requires attributable approval and refuses below-cost discounting', () => {
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 10,
        grossMinor: 100,
        costMinor: 20,
        maxDiscountBps: 10_000,
      })
    ).toThrow('APPROVAL_REQUIRED');
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 90,
        grossMinor: 100,
        costMinor: 20,
        maxDiscountBps: 10_000,
        approvedByUserId: 'manager',
        approvalPolicy: 'standard',
      })
    ).toThrow('MARGIN_GUARDRAIL');
  });
});

describe('DEV-66 minimum-margin guard', () => {
  const approved = { approvedByUserId: 'manager-a', approvalPolicy: 'MANAGER_PIN' };
  it('refuses a discount that leaves less than the configured minimum margin', () => {
    // Cost 800, 20% minimum margin on price: floor is 1000.
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 250,
        grossMinor: 1_200,
        costMinor: 800,
        maxDiscountBps: 10_000,
        minMarginBps: 2_000,
        ...approved,
      })
    ).toThrow('MARGIN_GUARDRAIL');
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 200,
        grossMinor: 1_200,
        costMinor: 800,
        maxDiscountBps: 10_000,
        minMarginBps: 2_000,
        ...approved,
      })
    ).not.toThrow();
  });

  it('keeps the cost floor when no minimum margin is configured', () => {
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 400,
        grossMinor: 1_200,
        costMinor: 800,
        maxDiscountBps: 10_000,
        ...approved,
      })
    ).not.toThrow();
  });

  it('never blocks an undiscounted line sold at MRP', () => {
    expect(() =>
      validateDiscount({
        regulated: false,
        discountMinor: 0,
        grossMinor: 900,
        costMinor: 800,
        maxDiscountBps: 10_000,
        minMarginBps: 2_000,
      })
    ).not.toThrow();
  });

  it('still refuses any discount on regulated stock', () => {
    expect(() =>
      validateDiscount({
        regulated: true,
        discountMinor: 1,
        grossMinor: 1_200,
        costMinor: 100,
        maxDiscountBps: 10_000,
        minMarginBps: 0,
        ...approved,
      })
    ).toThrow('REGULATED_DISCOUNT_REFUSED');
  });
});

describe("DEV-66 owner's maximum discount", () => {
  const approved = { approvedByUserId: 'manager-a', approvalPolicy: 'MANAGER_PIN' };
  const line = { regulated: false, grossMinor: 1_000, costMinor: 100, ...approved };

  it('refuses a discount above the maximum even with a manager approval', () => {
    expect(() => validateDiscount({ ...line, discountMinor: 101, maxDiscountBps: 1_000 })).toThrow(
      new PharmacySaleError('DISCOUNT_ABOVE_MAXIMUM')
    );
    expect(() =>
      validateDiscount({
        ...line,
        discountMinor: 101,
        maxDiscountBps: 1_000,
        approvalPolicy: 'SOLE_APPROVER_PIN_REAUTH',
      })
    ).toThrow('DISCOUNT_ABOVE_MAXIMUM');
  });

  it('accepts a discount up to the maximum', () => {
    expect(() =>
      validateDiscount({ ...line, discountMinor: 100, maxDiscountBps: 1_000 })
    ).not.toThrow();
  });

  it('refuses every discount when the maximum is zero or unreadable', () => {
    expect(() => validateDiscount({ ...line, discountMinor: 1, maxDiscountBps: 0 })).toThrow(
      'DISCOUNT_ABOVE_MAXIMUM'
    );
    expect(() =>
      validateDiscount({ ...line, discountMinor: 1, maxDiscountBps: Number.NaN })
    ).toThrow('DISCOUNT_ABOVE_MAXIMUM');
  });

  it('keeps the minimum-margin guard on top of the maximum', () => {
    // 10% is within a 50% maximum, but cost 850 with a 10% margin needs 945.
    expect(() =>
      validateDiscount({
        ...line,
        costMinor: 850,
        discountMinor: 100,
        maxDiscountBps: 5_000,
        minMarginBps: 1_000,
      })
    ).toThrow('MARGIN_GUARDRAIL');
  });
});

describe('POS-06 linked returns', () => {
  it('refuses cumulative returns above the quantity sold', async () => {
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      pharmacySaleEvent: { findFirst: vi.fn().mockResolvedValue(null) },
      pharmacySaleLine: {
        findFirst: async () => ({
          id: 'line-a',
          saleId: 'sale-a',
          canonicalUnits: 10,
          sale: { status: 'COMPLETED' },
          medicine: { controlled: false },
          allocations: [{ canonicalUnits: 10 }],
          unidentifiedReturnHolds: [],
          returnLines: [{ canonicalUnits: 7 }],
        }),
      },
    };
    await expect(
      returnSaleLine(db as never, scope, {
        saleLineId: 'line-a',
        canonicalUnits: 4,
        quarantineLocationId: 'quarantine',
        reason: 'customer return',
        integrityDecision: 'seal unknown',
        idempotencyKey: 'return-a',
      })
    ).rejects.toThrow('RETURN_EXCEEDS_SOLD');
  });

  it('posts accepted returns only to QUARANTINE', async () => {
    const created: Array<Record<string, unknown>> = [];
    const holdEntry = vi.fn().mockResolvedValue({});
    const model = {
      create: async ({ data }: { data: Record<string, unknown> }) => {
        created.push(data);
        return {
          id: `new-${created.length}`,
          createdAt: new Date('2026-09-04T10:00:00Z'),
          ...data,
        };
      },
    };
    const db = {
      $queryRaw: vi.fn().mockResolvedValue([]),
      pharmacyStockLocation: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'quarantine',
          organizationId: 'org-a',
          branchId: 'branch-a',
          active: true,
          kind: 'QUARANTINE',
        }),
      },
      pharmacySaleLine: {
        findFirst: async () => ({
          id: 'line-a',
          saleId: 'sale-a',
          canonicalUnits: 10,
          sale: { status: 'COMPLETED' },
          medicine: { controlled: false },
          allocations: [{ id: 'allocation-a', inventoryLotId: 'lot-a', canonicalUnits: 10 }],
          unidentifiedReturnHolds: [],
          returnLines: [],
        }),
      },
      pharmacySaleReturn: model,
      pharmacyStockMovement: model,
      pharmacySaleReturnLine: model,
      pharmacySaleEvent: { ...model, findFirst: vi.fn().mockResolvedValue(null) },
      // DEV-1052: the hold's owner is recorded with the movement that held the units.
      pharmacyStockBalance: { findFirst: vi.fn().mockResolvedValue({ onHandUnits: 2 }) },
      pharmacyRecallQuarantineAction: {
        aggregate: vi.fn().mockResolvedValue({ _sum: { quantityUnits: null } }),
      },
      pharmacyQuarantineHoldEntry: {
        groupBy: vi
          .fn()
          .mockResolvedValue([{ authority: 'INVENTORY', _sum: { quantityUnits: 2 } }]),
        create: holdEntry,
      },
    };
    await returnSaleLine(db as never, scope, {
      saleLineId: 'line-a',
      lotId: 'lot-a',
      canonicalUnits: 2,
      quarantineLocationId: 'quarantine',
      reason: 'customer return',
      integrityDecision: 'seal unknown',
      idempotencyKey: 'return-a',
    });
    expect(created[1]).toMatchObject({
      kind: 'RETURN',
      disposition: 'QUARANTINE',
      quantityUnits: 2,
      stockLocationId: 'quarantine',
    });
    // A returned pack set aside for inspection is an inventory hold, placed by the person
    // who took the return; it is never recorded as a safety hold.
    expect(holdEntry).toHaveBeenCalledExactlyOnceWith({
      data: expect.objectContaining({
        authority: 'INVENTORY',
        origin: 'CUSTOMER_RETURN',
        quantityUnits: 2,
        inventoryLotId: 'lot-a',
        stockLocationId: 'quarantine',
        movementId: 'new-2',
        actorId: scope.actorId,
      }),
    });
  });
});

describe('POS-10 recovered alternate', () => {
  it('closes an explicit event only when the alternate belongs to the same sale', async () => {
    let update: unknown;
    const db = {
      unfulfilledDemandEvent: {
        findFirst: async () => ({ id: 'demand-a', saleId: 'sale-a' }),
        update: async (args: unknown) => {
          update = args;
          return args;
        },
      },
      pharmacySaleLine: { findFirst: async () => ({ id: 'line-a', saleId: 'sale-a' }) },
    };
    await recoverDemandWithAlternate(db as never, scope, 'demand-a', 'line-a');
    expect(update).toMatchObject({ data: { status: 'RECOVERED', recoveredSaleLineId: 'line-a' } });
  });
});

describe('QA pack 05: lost-demand report wording', () => {
  it('describes the method and confidence in plain sentences, with no requirement codes', async () => {
    const db = {
      unfulfilledDemandEvent: { groupBy: vi.fn(async () => []) },
      medicine: { findMany: vi.fn(async () => []) },
    };
    const report = await demandAggregate(
      db as never,
      { organizationId: 'org-1', branchId: 'branch-1' },
      new Date('2026-11-01T00:00:00Z'),
      new Date('2026-12-01T00:00:00Z')
    );
    for (const text of [report.method, report.confidence]) {
      expect(text).not.toMatch(/POS-\d+|observed-events-only/);
      expect(text).toMatch(/\s/);
    }
  });
});
