import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(async () => true),
  create: vi.fn(),
  findUnique: vi.fn(),
  update: vi.fn(),
  queryRaw: vi.fn(),
  paymentFindUnique: vi.fn(),
  paymentDelete: vi.fn(),
  paymentAggregate: vi.fn(),
  paymentCreate: vi.fn(),
  paymentFindFirst: vi.fn(async (): Promise<unknown> => null),
  logActivity: vi.fn(),
  emitEvent: vi.fn(),
}));

vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: mocks.can,
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: vi.fn(() => true) }));
vi.mock('../activity', () => ({ logActivity: mocks.logActivity }));
vi.mock('@/lib/webhooks', () => ({ emitEvent: mocks.emitEvent }));
vi.mock('../audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

import type { TRPCContext } from '../trpc';
import { financeRouter } from './finance';

const KEY = '00000000-0000-4000-8000-000000000001';

/** Answers the statements allocateInvoiceNumber sends: tenant, lock, latest sequence. */
async function invoiceNumberingQuery(query: { sql: string }) {
  if (query.sql.includes('current_setting')) return [{ organizationId: 'org-1' }];
  if (query.sql.includes('pg_advisory_xact_lock')) return [];
  return [{ sequence: null }];
}

function caller() {
  const db = {
    client: { findMany: vi.fn().mockResolvedValue([{ id: 'client-1' }]) },
    project: { findMany: vi.fn() },
    invoice: {
      create: mocks.create,
      findUnique: mocks.findUnique,
      update: mocks.update,
    },
    payment: {
      findUnique: mocks.paymentFindUnique,
      delete: mocks.paymentDelete,
      aggregate: mocks.paymentAggregate,
      create: mocks.paymentCreate,
      findFirst: mocks.paymentFindFirst,
    },
    transaction: { create: vi.fn().mockResolvedValue({ id: 'transaction-1' }) },
    $queryRaw: mocks.queryRaw,
  };
  return financeRouter.createCaller({
    db: {
      ...db,
      $transaction: vi.fn(async (work: (tx: typeof db) => Promise<unknown>) => work(db)),
    },
    entitlements: { organizationId: 'org-1', enabledModules: [], modules: [] },
    session: {
      expires: 'later',
      user: { id: 'admin-1', role: 'ADMIN', status: 'ACTIVE', organizationId: 'org-1' },
    },
    organization: { id: 'org-1' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

describe('finance.createInvoice money calculation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.queryRaw.mockImplementation(invoiceNumberingQuery);
    mocks.create.mockResolvedValue({
      id: 'invoice-1',
      invoiceNumber: 'INV-2026-001',
      total: 2.03,
      client: { name: 'Acme' },
    });
  });

  it('rounds each half-cent line and the tax half up before persisting totals', async () => {
    await caller().createInvoice({
      clientId: 'client-1',
      items: [
        { description: 'First', quantity: 1, rate: 1.005, amount: 0 },
        { description: 'Second', quantity: 3, rate: 0.335, amount: 0 },
      ],
      subtotal: 0,
      tax: 0.005,
      total: 0,
      currency: 'USD',
      dueDate: new Date('2026-11-30T00:00:00.000Z'),
    });

    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceNumber: `INV-${new Date().getFullYear()}-001`,
          items: [
            { description: 'First', quantity: 1, rate: 1.005, amount: 1.01 },
            { description: 'Second', quantity: 3, rate: 0.335, amount: 1.01 },
          ],
          subtotal: 2.02,
          tax: 0.01,
          discount: 0,
          total: 2.03,
        }),
      })
    );
  });

  it.each([
    ['line amount', [{ description: 'Too large', quantity: 2, rate: 9_999_999_999.99 }], 0],
    [
      'subtotal',
      [
        { description: 'First', quantity: 1, rate: 5_000_000_000 },
        { description: 'Second', quantity: 1, rate: 5_000_000_000 },
      ],
      0,
    ],
    ['total', [{ description: 'At limit', quantity: 1, rate: 9_999_999_999.99 }], 0.01],
  ])('rejects a derived %s overflow before persistence', async (_kind, items, tax) => {
    await expect(
      caller().createInvoice({
        clientId: 'client-1',
        items: items.map((item) => ({ ...item, amount: 0 })),
        subtotal: 0,
        tax,
        total: 0,
        currency: 'USD',
        dueDate: new Date('2026-11-30T00:00:00.000Z'),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.create).not.toHaveBeenCalled();
  });
});

describe('finance.updateInvoice money calculation and settlement serialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.queryRaw.mockResolvedValue([{ id: 'invoice-1' }]);
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: null } });
  });

  it('rounds updated line items and tax half up before persisting totals', async () => {
    mocks.findUnique.mockResolvedValue({ status: 'DRAFT' });
    mocks.update.mockResolvedValue({
      id: 'invoice-1',
      total: 2.03,
      payments: [],
    });

    await caller().updateInvoice({
      id: 'invoice-1',
      items: [
        { description: 'First', quantity: 1, rate: 1.005 },
        { description: 'Second', quantity: 3, rate: 0.335 },
      ],
      tax: 0.005,
    });

    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: {
          items: [
            { description: 'First', quantity: 1, rate: 1.005, amount: 1.01 },
            { description: 'Second', quantity: 3, rate: 0.335, amount: 1.01 },
          ],
          subtotal: 2.02,
          tax: 0.01,
          discount: 0,
          total: 2.03,
        },
      })
    );
  });

  it('checks the adjusted total against all payments under the invoice lock', async () => {
    mocks.findUnique.mockResolvedValue({ status: 'SENT', tax: '0.01', discount: '0.02' });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: '1000.00' } });

    await expect(
      caller().updateInvoice({
        id: 'invoice-1',
        items: [{ description: 'Work', quantity: 1, rate: 1_000 }],
        notes: 'Should not persist',
        status: 'DRAFT',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST', message: expect.stringContaining('1000.00') });

    expect(mocks.queryRaw).toHaveBeenCalledWith(
      ['SELECT id FROM invoices WHERE id = ', ' FOR UPDATE'],
      'invoice-1'
    );
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.paymentAggregate.mock.invocationCallOrder[0]
    );
    expect(mocks.paymentAggregate).toHaveBeenCalledWith({
      where: { invoiceId: 'invoice-1' },
      _sum: { amount: true },
    });
    expect(mocks.update).not.toHaveBeenCalled();
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.paymentDelete).not.toHaveBeenCalled();
  });

  it.each([0, 0.01])('accepts a rounded total leaving a balance of %s', async (balance) => {
    mocks.findUnique.mockResolvedValue({ status: 'SENT' });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: '1.01' } });
    mocks.update.mockResolvedValue({
      id: 'invoice-1',
      total: 1.01 + balance,
      payments: [{ amount: '0.20' }, { amount: '0.81' }],
    });

    const result = await caller().updateInvoice({
      id: 'invoice-1',
      items: [{ description: 'Work', quantity: 1, rate: 1.005 }],
      tax: balance,
    });

    expect(result).toMatchObject({ amountPaid: 1.01, balance });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ total: 1.01 + balance }) })
    );
  });

  it('rejects an updated line amount overflow before opening a transaction', async () => {
    await expect(
      caller().updateInvoice({
        id: 'invoice-1',
        items: [{ description: 'Too large', quantity: 2, rate: 9_999_999_999.99 }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.queryRaw).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('locks before rechecking status and refuses an invoice settled by a concurrent payment', async () => {
    mocks.findUnique.mockResolvedValue({ status: 'PAID' });

    await expect(
      caller().updateInvoice({
        id: 'invoice-1',
        items: [{ description: 'Work', quantity: 1, rate: 10 }],
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.findUnique.mock.invocationCallOrder[0]
    );
    expect(mocks.update).not.toHaveBeenCalled();
  });
});

describe('invoice payment settlement serialization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.queryRaw.mockResolvedValue([{ id: 'invoice-1' }]);
  });

  it('locks the invoice before adding and aggregating a payment', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'invoice-1',
      status: 'SENT',
      total: 10,
      currency: 'USD',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 0 } });
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-1', amount: 5 });

    await caller().addPayment({ invoiceId: 'invoice-1', amount: 5, idempotencyKey: KEY });

    expect(mocks.queryRaw).toHaveBeenCalledWith(
      ['SELECT id FROM invoices WHERE id = ', ' FOR UPDATE'],
      'invoice-1'
    );
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.findUnique.mock.invocationCallOrder[0]
    );
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.paymentAggregate.mock.invocationCallOrder[0]
    );
  });

  it('resolves the invoice then locks it before deleting and recomputing', async () => {
    mocks.paymentFindUnique.mockResolvedValue({ id: 'payment-1', invoiceId: 'invoice-1' });
    mocks.paymentDelete.mockResolvedValue({ id: 'payment-1' });
    mocks.findUnique.mockResolvedValue({ id: 'invoice-1', status: 'PAID', total: 10 });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 5 } });
    mocks.update.mockResolvedValue({ id: 'invoice-1', status: 'SENT' });

    await caller().deletePayment({ id: 'payment-1' });

    expect(mocks.queryRaw).toHaveBeenCalledWith(
      ['SELECT id FROM invoices WHERE id = ', ' FOR UPDATE'],
      'invoice-1'
    );
    expect(mocks.paymentFindUnique.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.queryRaw.mock.invocationCallOrder[0]
    );
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.paymentDelete.mock.invocationCallOrder[0]
    );
    expect(mocks.paymentDelete.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.findUnique.mock.invocationCallOrder[0]
    );
    expect(mocks.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.paymentAggregate.mock.invocationCallOrder[0]
    );
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: 'invoice-1' },
      data: { status: 'SENT', paidAt: null },
    });
  });

  it('settles using the same rounded cents that are persisted for the payment', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'invoice-1',
      status: 'SENT',
      total: 1.21,
      currency: 'USD',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 0.2 } });
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-1', amount: 1.01 });

    // N9.8: money input is whole cents, so the persisted cents are the input itself.
    const result = await caller().addPayment({
      invoiceId: 'invoice-1',
      amount: 1.01,
      idempotencyKey: KEY,
    });

    expect(mocks.paymentCreate).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ amount: 1.01 }) })
    );
    expect(result).toMatchObject({ amountPaid: 1.21, balance: 0, status: 'PAID' });
    expect(mocks.update).toHaveBeenCalledWith({
      where: { id: 'invoice-1' },
      data: { status: 'PAID', paidAt: expect.any(Date) },
    });
    expect(mocks.emitEvent).toHaveBeenCalledWith(
      expect.anything(),
      expect.anything(),
      'invoice.paid',
      { invoiceId: 'invoice-1', total: 1.21, currency: 'USD', clientId: 'client-1' }
    );
  });

  it('rejects an overpayment when binary addition would hide its last cent', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'invoice-1',
      status: 'SENT',
      total: 1.2,
      currency: 'USD',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 0.2 } });

    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 1.01, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('refuses a fraction of a cent instead of rounding it into the payment', async () => {
    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 1.005, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it('rejects a positive payment that rounds to zero cents', async () => {
    mocks.findUnique.mockResolvedValue({
      id: 'invoice-1',
      status: 'SENT',
      total: 10,
      currency: 'USD',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 0 } });

    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 0.001, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.paymentCreate).not.toHaveBeenCalled();
  });
});

describe('agency invoice discounts', () => {
  const items = [
    { description: 'First', quantity: 1, rate: 1.005, amount: 0 },
    { description: 'Second', quantity: 3, rate: 0.335, amount: 0 },
  ];
  const input = {
    clientId: 'client-1',
    items,
    subtotal: 0,
    total: 0,
    dueDate: new Date('2026-12-01T00:00:00Z'),
  };
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.queryRaw.mockImplementation((query) =>
      Array.isArray(query) ? [] : invoiceNumberingQuery(query)
    );
    mocks.create.mockResolvedValue({
      id: 'invoice-1',
      invoiceNumber: 'INV-1',
      total: 1.02,
      client: { name: 'Acme' },
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: null } });
    mocks.findUnique.mockResolvedValue({ status: 'DRAFT', tax: '0.01', discount: '1.01' });
    mocks.update.mockResolvedValue({ id: 'invoice-1', total: 1.02, payments: [] });
  });

  it('creates from rounded lines and adjustments, ignoring caller totals', async () => {
    await caller().createInvoice({ ...input, tax: 0.005, discount: 1.005 });
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          subtotal: 2.02,
          discount: 1.01,
          tax: 0.01,
          total: 1.02,
          items: [
            { ...items[0], amount: 1.01 },
            { ...items[1], amount: 1.01 },
          ],
        }),
      })
    );
  });

  it.each([-1, -0.001, 2.03, Infinity, NaN, 10_000_000_000])(
    'rejects invalid create discount %s',
    async (discount) => {
      await expect(caller().createInvoice({ ...input, tax: 100, discount })).rejects.toMatchObject({
        code: 'BAD_REQUEST',
      });
      expect(mocks.create).not.toHaveBeenCalled();
    }
  );

  it('allows a full subtotal discount without making tax negative', async () => {
    await caller().createInvoice({ ...input, tax: 0.01, discount: 2.02 });
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ total: 0.01, discount: 2.02 }) })
    );
  });

  it('retains omitted tax and discount while editing line items', async () => {
    await caller().updateInvoice({ id: 'invoice-1', items });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ subtotal: 2.02, tax: 0.01, discount: 1.01, total: 1.02 }),
      })
    );
  });

  it('lets an explicit zero clear both adjustments', async () => {
    await caller().updateInvoice({ id: 'invoice-1', items, tax: 0, discount: 0 });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ tax: 0, discount: 0, total: 2.02 }),
      })
    );
  });

  it('recomputes edits with half-up rounded tax and discount', async () => {
    await caller().updateInvoice({ id: 'invoice-1', items, tax: 0.005, discount: 0.005 });
    expect(mocks.update).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ subtotal: 2.02, tax: 0.01, discount: 0.01, total: 2.02 }),
      })
    );
  });

  it('rejects a retained discount exceeding the reduced subtotal', async () => {
    await expect(
      caller().updateInvoice({
        id: 'invoice-1',
        items: [{ description: 'Reduced', quantity: 1, rate: 1 }],
      })
    ).rejects.toThrow('Discount cannot exceed the subtotal');
    expect(mocks.update).not.toHaveBeenCalled();
  });

  it.each([-1, 2.03, Infinity, NaN, 10_000_000_000])(
    'rejects invalid edit discount %s',
    async (discount) => {
      await expect(
        caller().updateInvoice({ id: 'invoice-1', items, discount })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      expect(mocks.update).not.toHaveBeenCalled();
    }
  );
});
