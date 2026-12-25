import { describe, expect, it, vi } from 'vitest';

import { readCounterCart, renderStrengthValue } from './counter';

describe('readCounterCart split tender rows (#722)', () => {
  it('does not apply prepaid pricing or advertise a wallet balance on a shop bill', async () => {
    const db = {
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({
          id: 'sale',
          customerId: 'buyer',
          customerOrder: { shopOrder: { id: 'request' } },
          status: 'OPEN',
          lines: [],
          tenders: [],
        }),
      },
    };
    const cart = await readCounterCart(
      db as never,
      { organizationId: 'org', branchId: 'branch' } as never,
      'sale'
    );
    expect(cart.prepaidBalanceMinor).toBe(0);
    expect(cart.hasLinkedCustomer).toBe(true);
  });
  it.each([null, 'private-customer'])(
    '#2397 reports whether a bill has a linked customer without exposing their ID (%s)',
    async (customerId) => {
      const db = {
        pharmacySale: {
          findFirst: vi.fn().mockResolvedValue({
            id: 'sale-a',
            customerId,
            status: 'OPEN',
            receiptNumber: null,
            lines: [],
            tenders: [],
          }),
        },
        pharmacyCustomer: { findFirst: vi.fn().mockResolvedValue(null) },
      };
      const cart = await readCounterCart(
        db as never,
        { organizationId: 'org-a', branchId: 'branch-a' } as never,
        'sale-a'
      );
      expect(cart.hasLinkedCustomer).toBe(customerId !== null);
      expect(JSON.stringify(cart)).not.toContain('private-customer');
    }
  );

  it('returns ordered, allowlisted tender rows from the tenant and branch scoped sale', async () => {
    const findFirst = vi.fn().mockResolvedValue({
      id: 'sale-a',
      status: 'OPEN',
      receiptNumber: null,
      lines: [],
      tenders: [
        { id: 'cash-a', type: 'CASH', amountMinor: 60000, actorId: 'private-actor' },
        { id: 'credit-a', type: 'CREDIT', amountMinor: 40000, providerRef: 'private-ref' },
        {
          id: 'bank-a',
          type: 'BANK_TRANSFER',
          amountMinor: 25000,
          paymentPhoto: { id: 'private-photo' },
        },
      ],
    });
    const cart = await readCounterCart(
      { pharmacySale: { findFirst } } as never,
      { organizationId: 'org-a', branchId: 'branch-a' } as never,
      'sale-a'
    );
    expect(findFirst).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 'sale-a', organizationId: 'org-a', branchId: 'branch-a' },
        include: expect.objectContaining({
          tenders: {
            include: { paymentPhoto: { select: { id: true } } },
            orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
          },
        }),
      })
    );
    expect(cart.tenders).toStrictEqual([
      { tenderId: 'cash-a', type: 'CASH', amountMinor: 60000 },
      { tenderId: 'credit-a', type: 'CREDIT', amountMinor: 40000 },
      { tenderId: 'bank-a', type: 'BANK_TRANSFER', amountMinor: 25000 },
    ]);
    expect(JSON.stringify(cart)).not.toMatch(/private-(actor|ref|photo)/);
    expect(cart.totals.tenderedMinor).toBe(125000);
  });
});

describe('readCounterCart batch evidence', () => {
  const scope = { organizationId: 'org-a', branchId: 'branch-a' };
  const saleId = 'sale-a';
  const choice = { branchId: scope.branchId, selectedLotId: 'B', recommendedLotId: 'A' };

  function allocation(id: string, inventoryLotId: string, expiresAt: Date | null = null) {
    return {
      stockMovementId: 'private-debit-' + id,
      inventoryLotId,
      stockLocationId: 'private-shelf',
      canonicalUnits: 10,
      lot: { batch: { batchNumber: inventoryLotId, expiresAt } },
    };
  }

  function debit(part: ReturnType<typeof allocation>, override: typeof choice | null = null) {
    return {
      id: part.stockMovementId,
      inventoryLotId: part.inventoryLotId,
      stockLocationId: part.stockLocationId,
      allocationOverrideId: override ? 'private-choice' : null,
      override,
    };
  }

  function line(id: string, ...allocations: ReturnType<typeof allocation>[]) {
    const quantity = allocations.length || 1;
    return {
      id,
      medicineId: 'medicine',
      medicine: { productName: 'Tablets', controlled: false, strengths: [] },
      presentation: { presentation: 'Tablets' },
      saleUnit: 'PACK',
      quantity,
      canonicalUnitsPerSaleUnit: 10,
      canonicalUnits: quantity * 10,
      unitPriceMinor: 2000,
      grossMinor: quantity * 2000,
      discountMinor: 0,
      allocations,
    };
  }

  async function read(
    rows: ReturnType<typeof line>[],
    debits: ReturnType<typeof debit>[],
    serialIds: string[] = [],
    status: 'OPEN' | 'COMPLETED' = 'OPEN'
  ) {
    const movements = vi.fn().mockResolvedValue(debits);
    const packs = serialIds.map((saleLineId) => ({ saleLineId, serialNumber: 'private-serial' }));
    const serials = vi.fn().mockResolvedValue(packs);
    const db = {
      pharmacySale: {
        findFirst: vi.fn().mockResolvedValue({ id: saleId, status, lines: rows, tenders: [] }),
      },
      pharmacyStockLocation: { findMany: vi.fn().mockResolvedValue([]) },
      pharmacyStockMovement: { findMany: movements },
      pharmacySoldPackSerial: { findMany: serials },
    };
    const cart = await readCounterCart(db as never, scope, saleId);
    expect(JSON.stringify(cart)).not.toMatch(
      /private-|stockMovementId|allocationOverrideId|selectedLotId|recommendedLotId|serialNumber/
    );
    return { lines: new Map(cart.lines.map((row) => [row.saleLineId, row])), movements, serials };
  }

  it('skips both evidence reads for an empty open bill', async () => {
    const { movements, serials } = await read([], []);
    expect(movements).not.toHaveBeenCalled();
    expect(serials).not.toHaveBeenCalled();
  });

  it('batches scoped reads and flags automatic and selected serials without dates', async () => {
    const plain = allocation('plain', 'B');
    const automatic = allocation('automatic', 'A');
    const selected = allocation('selected', 'B');
    const { lines, movements, serials } = await read(
      [line('plain', plain), line('automatic', automatic), line('selected', selected)],
      [debit(selected, choice), debit(plain), debit(automatic)],
      ['selected', 'automatic']
    );
    expect(lines.get('selected')).toMatchObject({
      hasSoldPackSerial: true,
      allocations: [{ expiresAt: null, overridden: true }],
    });
    expect(lines.get('automatic')).toMatchObject({
      hasSoldPackSerial: true,
      allocations: [{ expiresAt: null, overridden: false }],
    });
    expect(lines.get('plain')).not.toHaveProperty('hasSoldPackSerial');
    expect(lines.get('plain')?.allocations[0]?.overridden).toBe(false);
    for (const row of lines.values()) expect(row.batchSelectionUnverified).not.toBe(true);

    const ids = [plain, automatic, selected].map((part) => part.stockMovementId);
    expect(movements).toHaveBeenCalledExactlyOnceWith({
      where: { ...scope, kind: 'SALE', id: { in: expect.arrayContaining(ids) } },
      select: {
        id: true,
        inventoryLotId: true,
        stockLocationId: true,
        allocationOverrideId: true,
        override: { select: { branchId: true, selectedLotId: true, recommendedLotId: true } },
      },
    });
    expect(movements.mock.calls[0]![0].where.id.in).toHaveLength(ids.length);
    expect(serials).toHaveBeenCalledExactlyOnceWith({
      where: { ...scope, saleId, saleLineId: { in: expect.arrayContaining([...lines.keys()]) } },
      select: { saleLineId: true },
    });
    expect(serials.mock.calls[0]![0].where.saleLineId.in).toHaveLength(lines.size);
  });

  const expiry = new Date('2031-01-01T00:00:00Z');
  const a = allocation('a', 'A', expiry);
  const b = allocation('b', 'B', expiry);
  const remainder = debit(a, choice);
  const chosen = debit(b, choice);

  it('marks only the selected lot on equal dates and skips closed bill serials', async () => {
    const { lines, serials } = await read(
      [line('split', a, b)],
      [chosen, remainder],
      [],
      'COMPLETED'
    );
    const split = lines.get('split')!;
    expect(split.allocations).toHaveLength(2);
    expect(split.allocations.find((part) => part.inventoryLotId === 'B')?.overridden).toBe(true);
    expect(split.allocations.find((part) => part.inventoryLotId === 'A')?.overridden).toBe(false);
    expect(split.batchSelectionUnverified).not.toBe(true);
    expect(serials).not.toHaveBeenCalled();
  });

  it('cannot verify a line without allocations', async () => {
    const { lines, movements } = await read([line('empty')], []);
    expect(lines.get('empty')).toMatchObject({ batchSelectionUnverified: true });
    expect(movements).not.toHaveBeenCalled();
  });

  const absent = { ...choice, selectedLotId: 'C' };
  it.each<[string, ReturnType<typeof debit>[]]>([
    ['missing debit', [chosen]],
    ['wrong lot', [chosen, { ...remainder, inventoryLotId: 'C' }]],
    ['wrong location', [chosen, { ...remainder, stockLocationId: 'other' }]],
    ['missing override', [chosen, { ...remainder, override: null }]],
    ['unlinked override', [debit(b), { ...debit(a), override: choice }]],
    ['foreign branch', [chosen, debit(a, { ...choice, branchId: 'other' })]],
    ['recommendation selected', [chosen, debit(a, { ...choice, recommendedLotId: 'B' })]],
    ['selected lot absent', [debit(b, absent), debit(a, absent)]],
    ['different overrides', [chosen, { ...remainder, allocationOverrideId: 'other' }]],
    ['different selections', [chosen, debit(a, absent)]],
    ['partial override', [chosen, debit(a)]],
  ])('withholds the whole selection for %s', async (_reason, debits) => {
    const { lines } = await read([line('split', b, a)], debits);
    expect(lines.get('split')).toMatchObject({
      batchSelectionUnverified: true,
      allocations: [{ overridden: false }, { overridden: false }],
    });
  });
});

describe('renderStrengthValue (POS-02 strength display)', () => {
  it('never trims a trailing zero that carries magnitude', () => {
    // The defect this guards: a positional trailing-zero trim turns 500 into 5,
    // a hundredfold strength error on the field a pharmacist reads back.
    expect(renderStrengthValue('500')).toBe('500');
    expect(renderStrengthValue('50')).toBe('50');
    expect(renderStrengthValue('1000')).toBe('1000');
    expect(renderStrengthValue(500)).toBe('500');
  });

  it('trims only fractional trailing zeros, as a Decimal renders them', () => {
    expect(renderStrengthValue('500.000000')).toBe('500');
    expect(renderStrengthValue('2.500000')).toBe('2.5');
    expect(renderStrengthValue('0.125000')).toBe('0.125');
    expect(renderStrengthValue('10.00')).toBe('10');
  });

  it('leaves a value with no trailing zeros untouched', () => {
    expect(renderStrengthValue('2.5')).toBe('2.5');
    expect(renderStrengthValue('125')).toBe('125');
  });
});
