import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  can: vi.fn(async () => true),
  logActivity: vi.fn(),
  emitEvent: vi.fn(),
  invoiceFindUnique: vi.fn(),
  invoiceUpdate: vi.fn(),
  paymentAggregate: vi.fn(),
  paymentCreate: vi.fn(),
  paymentFindFirst: vi.fn(async (): Promise<unknown> => null),
  ledgerCreate: vi.fn(),
  queryRaw: vi.fn(),
  transaction: vi.fn(),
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

function transactionClient() {
  return {
    $queryRaw: mocks.queryRaw,
    invoice: { findUnique: mocks.invoiceFindUnique, update: mocks.invoiceUpdate },
    payment: {
      aggregate: mocks.paymentAggregate,
      create: mocks.paymentCreate,
      findFirst: mocks.paymentFindFirst,
    },
    transaction: { create: mocks.ledgerCreate },
  };
}

function caller() {
  return financeRouter.createCaller({
    db: {
      $transaction: mocks.transaction,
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

describe('finance.addPayment', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.can.mockResolvedValue(true);
    mocks.invoiceFindUnique.mockResolvedValue({
      id: 'invoice-1',
      invoiceNumber: 'INV-1',
      status: 'SENT',
      total: 100,
      currency: 'USD',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 40 } });
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-1', amount: 60 });
    mocks.invoiceUpdate.mockResolvedValue({});
    mocks.ledgerCreate.mockResolvedValue({ id: 'transaction-1' });
    mocks.queryRaw.mockResolvedValue([{ id: 'invoice-1' }]);
    mocks.transaction.mockImplementation(
      async (callback: (transaction: ReturnType<typeof transactionClient>) => unknown) =>
        callback(transactionClient())
    );
  });

  it.each(['SENT', 'OVERDUE'] as const)(
    'logs invoice_paid when a payment covers the outstanding balance of a %s invoice',
    async (status) => {
      mocks.invoiceFindUnique.mockResolvedValue({
        id: 'invoice-1',
        invoiceNumber: 'INV-1',
        status,
        total: 100,
        currency: 'USD',
        clientId: 'client-1',
      });

      const result = await caller().addPayment({
        invoiceId: 'invoice-1',
        amount: 60,
        idempotencyKey: KEY,
      });

      expect(result).toEqual({
        payment: { id: 'payment-1', amount: 60 },
        amountPaid: 100,
        balance: 0,
        status: 'PAID',
      });
      expect(mocks.invoiceFindUnique).toHaveBeenCalledWith(
        expect.objectContaining({
          select: expect.objectContaining({ invoiceNumber: true }),
        })
      );
      expect(mocks.invoiceUpdate).toHaveBeenCalledOnce();
      expect(mocks.logActivity).toHaveBeenCalledOnce();
      expect(mocks.logActivity).toHaveBeenCalledWith(expect.anything(), 'admin-1', {
        type: 'invoice_paid',
        message: 'marked invoice INV-1 as paid (USD 100.00)',
        entityType: 'Invoice',
        entityId: 'invoice-1',
      });
      expect(mocks.emitEvent).toHaveBeenCalledOnce();
      expect(mocks.emitEvent).toHaveBeenCalledWith(
        expect.anything(),
        expect.anything(),
        'invoice.paid',
        {
          invoiceId: 'invoice-1',
          total: 100,
          currency: 'USD',
          clientId: 'client-1',
        }
      );
    }
  );

  it('locks the invoice row before settling and logs a single full payment', async () => {
    mocks.invoiceFindUnique.mockResolvedValue({
      id: 'invoice-1',
      invoiceNumber: 'INV-1',
      status: 'SENT',
      total: 250,
      currency: 'PKR',
      clientId: 'client-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: null } });
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-1', amount: 250 });

    const result = await caller().addPayment({
      invoiceId: 'invoice-1',
      amount: 250,
      idempotencyKey: KEY,
    });

    expect(result).toMatchObject({ amountPaid: 250, balance: 0, status: 'PAID' });
    expect(mocks.queryRaw).toHaveBeenCalledOnce();
    expect(mocks.queryRaw.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.invoiceFindUnique.mock.invocationCallOrder[0]
    );
    expect(mocks.paymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 250, currency: 'PKR' }),
    });
    expect(mocks.logActivity).toHaveBeenCalledWith(expect.anything(), 'admin-1', {
      type: 'invoice_paid',
      message: 'marked invoice INV-1 as paid (PKR 250.00)',
      entityType: 'Invoice',
      entityId: 'invoice-1',
    });
  });

  it('does not log invoice_paid for a partial payment', async () => {
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-1', amount: 50 });

    const result = await caller().addPayment({
      invoiceId: 'invoice-1',
      amount: 50,
      idempotencyKey: KEY,
    });

    expect(result).toEqual({
      payment: { id: 'payment-1', amount: 50 },
      amountPaid: 90,
      balance: 10,
      status: 'SENT',
    });
    expect(mocks.paymentCreate).toHaveBeenCalledOnce();
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  // DEV-166: Finance "Monthly revenue" reads INCOME transactions, so a paid
  // invoice must post its payment to the ledger or revenue stays at $0.
  it('posts a paid $100 invoice as INCOME so monthly revenue includes it', async () => {
    const paidAt = new Date('2026-10-22T14:50:00.000Z');
    mocks.invoiceFindUnique.mockResolvedValue({
      id: 'invoice-6',
      invoiceNumber: 'INV-2026-006',
      status: 'SENT',
      total: 100,
      currency: 'USD',
      clientId: 'client-1',
      projectId: 'project-1',
    });
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: null } });
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-6', amount: 100, paidAt });

    const result = await caller().addPayment({
      invoiceId: 'invoice-6',
      amount: 100,
      idempotencyKey: KEY,
    });

    expect(result).toMatchObject({ amountPaid: 100, balance: 0, status: 'PAID' });
    expect(mocks.ledgerCreate).toHaveBeenCalledOnce();
    expect(mocks.ledgerCreate).toHaveBeenCalledWith({
      data: {
        type: 'INCOME',
        amount: 100,
        currency: 'USD',
        description: 'Payment for INV-2026-006',
        clientId: 'client-1',
        projectId: 'project-1',
        paymentId: 'payment-6',
        date: paidAt,
      },
    });
    expect(mocks.paymentCreate.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.ledgerCreate.mock.invocationCallOrder[0]
    );
  });

  it('posts each partial payment as INCOME for the amount received', async () => {
    mocks.paymentCreate.mockResolvedValue({ id: 'payment-2', amount: 50 });

    await caller().addPayment({ invoiceId: 'invoice-1', amount: 50, idempotencyKey: KEY });

    expect(mocks.ledgerCreate).toHaveBeenCalledOnce();
    expect(mocks.ledgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        type: 'INCOME',
        amount: 50,
        currency: 'USD',
        paymentId: 'payment-2',
        projectId: null,
        date: expect.any(Date),
      }),
    });
  });

  it('does not post revenue when an overpayment is rejected', async () => {
    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 61, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it.each(['DRAFT', 'PAID', 'CANCELLED'] as const)(
    'does not log invoice_paid when the invoice is %s',
    async (status) => {
      mocks.invoiceFindUnique.mockResolvedValue({
        id: 'invoice-1',
        invoiceNumber: 'INV-1',
        status,
        total: 100,
        currency: 'USD',
        clientId: 'client-1',
      });

      await expect(
        caller().addPayment({ invoiceId: 'invoice-1', amount: 60, idempotencyKey: KEY })
      ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

      expect(mocks.paymentCreate).not.toHaveBeenCalled();
      expect(mocks.logActivity).not.toHaveBeenCalled();
      expect(mocks.emitEvent).not.toHaveBeenCalled();
    }
  );

  it('does not log invoice_paid when an overpayment is rejected', async () => {
    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 61, idempotencyKey: KEY })
    ).rejects.toMatchObject({
      code: 'BAD_REQUEST',
    });

    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  it('does not log invoice_paid when the payment transaction fails to commit', async () => {
    mocks.transaction.mockImplementation(
      async (callback: (transaction: ReturnType<typeof transactionClient>) => unknown) => {
        await callback(transactionClient());
        throw new Error('commit failed');
      }
    );

    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 60, idempotencyKey: KEY })
    ).rejects.toThrow('commit failed');

    expect(mocks.invoiceUpdate).toHaveBeenCalledOnce();
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  it('logs invoice_paid only after the payment transaction commits', async () => {
    mocks.transaction.mockImplementation(
      async (callback: (transaction: ReturnType<typeof transactionClient>) => unknown) => {
        const result = await callback(transactionClient());

        expect(mocks.logActivity).not.toHaveBeenCalled();
        expect(mocks.emitEvent).not.toHaveBeenCalled();

        return result;
      }
    );

    await caller().addPayment({ invoiceId: 'invoice-1', amount: 60, idempotencyKey: KEY });

    expect(mocks.logActivity).toHaveBeenCalledOnce();
    expect(mocks.emitEvent).toHaveBeenCalledOnce();
  });

  // N9.1: a retry carries the same key and must not record a second payment.
  it('requires an idempotency key', async () => {
    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 60 } as never)
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });

  it('replays a retried payment without recording it again', async () => {
    mocks.invoiceFindUnique.mockResolvedValue({
      id: 'invoice-1',
      invoiceNumber: 'INV-1',
      status: 'PAID',
      total: 100,
      currency: 'USD',
      clientId: 'client-1',
    });
    const recorded = {
      id: 'payment-1',
      invoiceId: 'invoice-1',
      amount: 60,
      note: null,
      method: null,
    };
    mocks.paymentFindFirst.mockResolvedValueOnce(recorded);
    mocks.paymentAggregate.mockResolvedValue({ _sum: { amount: 100 } });

    const result = await caller().addPayment({
      invoiceId: 'invoice-1',
      amount: 60,
      idempotencyKey: KEY,
    });

    expect(mocks.paymentFindFirst).toHaveBeenCalledWith({
      where: { organizationId: 'org-1', idempotencyKey: KEY },
    });
    expect(result).toEqual({ payment: recorded, amountPaid: 100, balance: 0, status: 'PAID' });
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
    expect(mocks.invoiceUpdate).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
    expect(mocks.emitEvent).not.toHaveBeenCalled();
  });

  it.each([
    ['a different method', { invoiceId: 'invoice-1', amount: 60, method: 'Wire', note: null }],
    ['a different note', { invoiceId: 'invoice-1', amount: 60, method: null, note: 'One' }],
    ['a different amount', { invoiceId: 'invoice-1', amount: 59 }],
    ['a different invoice', { invoiceId: 'invoice-2', amount: 60 }],
  ])('refuses a key already used for %s', async (_label, recorded) => {
    mocks.paymentFindFirst.mockResolvedValueOnce({ id: 'payment-1', ...recorded });

    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount: 60, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(mocks.paymentCreate).not.toHaveBeenCalled();
    expect(mocks.ledgerCreate).not.toHaveBeenCalled();
  });

  it('stores the key on the payment it records', async () => {
    await caller().addPayment({ invoiceId: 'invoice-1', amount: 60, idempotencyKey: KEY });
    expect(mocks.paymentCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ amount: 60, idempotencyKey: KEY }),
    });
  });

  // N9.8: Decimal(12,2) would round a fraction of a cent away.
  it.each([0.001, 0.005, 60.001])('refuses %s instead of rounding it', async (amount) => {
    await expect(
      caller().addPayment({ invoiceId: 'invoice-1', amount, idempotencyKey: KEY })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(mocks.transaction).not.toHaveBeenCalled();
  });
});
