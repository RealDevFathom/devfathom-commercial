// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { PlatformInvoiceStatus, PlatformPaymentStatus } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import type { PlatformIdentity } from '@/lib/platform/auth';
import { withPlatformDb } from '@/lib/tenancy/scoped-db';

import { executePlatformCommand } from './commands';

const url = process.env.TEST_DATABASE_URL;
const suite = url ? describe : describe.skip;
const action = 'commercial.payment.record';
const organizationId = `pl05-${randomUUID()}`;
const issuedAt = new Date('2026-12-01T12:00:00Z');
const dueAt = new Date('2026-12-30T12:00:00Z');
const historicalPaidAt = new Date('2026-12-03T12:00:00Z');

function actor(role: PlatformIdentity['role']): PlatformIdentity {
  return {
    id: `${organizationId}-${role}`,
    role,
    sessionId: `session-${role}`,
    name: 'PL05 test operator',
    email: 'pl05@example.test',
    expiresAt: new Date('2099-01-01T00:00:00Z'),
    mfaEnabled: true,
  };
}

function createInvoice({
  status = 'ISSUED',
  currency = 'USD',
  total = '1000.00',
  paidAt = null,
}: {
  status?: PlatformInvoiceStatus;
  currency?: string;
  total?: string;
  paidAt?: Date | null;
} = {}) {
  return withPlatformDb((tx) =>
    tx.platformInvoice.create({
      data: {
        organizationId,
        number: `PL05-${randomUUID()}`,
        status,
        currency,
        subtotal: total,
        total,
        lineItems: [],
        issuedAt,
        dueAt,
        paidAt,
      },
    })
  );
}

function recordPayment(
  invoiceId: string,
  payment: Partial<{
    amount: string;
    currency: string;
    status: PlatformPaymentStatus;
    idempotencyKey: string;
  }> = {},
  role: PlatformIdentity['role'] = 'FINANCE'
) {
  return executePlatformCommand(
    actor(role),
    action,
    {
      invoiceId,
      amount: '1000.00',
      currency: 'USD',
      method: 'Synthetic bank transfer',
      idempotencyKey: randomUUID(),
      ...payment,
    },
    new Request('https://platform.example.test/api/platform/control', { method: 'POST' })
  );
}

function readSettlement(invoiceId: string) {
  return withPlatformDb(async (tx) => {
    const invoice = await tx.platformInvoice.findUniqueOrThrow({ where: { id: invoiceId } });
    const payments = await tx.platformPayment.findMany({ where: { invoiceId } });
    const settledAmount = payments
      .filter((payment) => payment.status === 'SUCCEEDED' && payment.currency === invoice.currency)
      .reduce((total, payment) => total.plus(payment.amount), invoice.total.minus(invoice.total));
    return { invoice, payments, settledAmount: settledAmount.toFixed(2) };
  });
}

suite('commercial payment settlement on restricted PostgreSQL', () => {
  beforeAll(async () => {
    const target = new URL(url!);
    if (
      !['postgres:', 'postgresql:'].includes(target.protocol) ||
      !['localhost', '127.0.0.1', '[::1]'].includes(target.hostname) ||
      !/(?:^|[_-])(?:test|disposable)(?:$|[_-])/i.test(target.pathname.slice(1)) ||
      target.search
    ) {
      throw new Error('Payment settlement tests require a disposable loopback TEST_DATABASE_URL.');
    }
    process.env.DATABASE_URL = url;
    const [role] = await db.$queryRaw<{ restricted: boolean }[]>`
      SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) AND NOT EXISTS (
        SELECT FROM pg_roles privileged
        WHERE (privileged.rolsuper OR privileged.rolbypassrls)
          AND pg_has_role(current_user, privileged.oid, 'MEMBER')
      ) AS restricted
      FROM pg_roles WHERE rolname = current_user
    `;
    expect(role?.restricted).toBe(true);

    await withPlatformDb((tx) =>
      tx.organization.create({
        data: {
          id: organizationId,
          slug: organizationId,
          legalName: 'PL05 settlement test',
          displayName: 'PL05 settlement test',
        },
      })
    );
  });

  afterAll(async () => {
    // Successful command audit rows are append-only; keep the unique fixtures in the test DB.
    if (process.env.DATABASE_URL === url) await db.$disconnect();
  });

  it('records exact same-currency partial and full settlements only once per key', async () => {
    const invoice = await createInvoice({ currency: 'PKR', total: '0.30' });
    const partial = { amount: '0.10', currency: ' pkr ', idempotencyKey: randomUUID() };
    const final = { amount: '0.20', currency: 'PKR', idempotencyKey: randomUUID() };

    await recordPayment(invoice.id, partial);
    const partiallyPaid = await readSettlement(invoice.id);
    expect(partiallyPaid).toMatchObject({
      invoice: { status: 'PARTIALLY_PAID', paidAt: null, issuedAt },
      payments: [{ status: 'SUCCEEDED', currency: 'PKR', idempotencyKey: partial.idempotencyKey }],
      settledAmount: '0.10',
    });
    await expect(recordPayment(invoice.id, partial)).rejects.toMatchObject({ code: 'P2002' });
    expect(await readSettlement(invoice.id)).toEqual(partiallyPaid);

    await recordPayment(invoice.id, final);
    const fullyPaid = await readSettlement(invoice.id);
    expect(fullyPaid.invoice).toMatchObject({ status: 'PAID', paidAt: expect.any(Date), issuedAt });
    expect(fullyPaid.settledAmount).toBe('0.30');
    expect(fullyPaid.payments).toHaveLength(2);
    await expect(recordPayment(invoice.id, final)).rejects.toMatchObject({ code: 'P2002' });
    expect(await readSettlement(invoice.id)).toEqual(fullyPaid);
  });

  it.each(['SUCCEEDED', 'FAILED', 'PENDING', 'REFUNDED'] as const)(
    'rejects a wrong-currency %s attempt without a payment or invoice write',
    async (status) => {
      const invoice = await createInvoice();

      await expect(recordPayment(invoice.id, { currency: 'PKR', status })).rejects.toMatchObject({
        status: 400,
      });
      expect(await readSettlement(invoice.id)).toEqual({
        invoice,
        payments: [],
        settledAmount: '0.00',
      });
    }
  );

  it.each(['ISSUED', 'OVERDUE', 'PARTIALLY_PAID', 'PAID'] as const)(
    'records unsuccessful attempts without changing a %s invoice, its paid date, or settlement',
    async (status) => {
      const invoice = await createInvoice({
        status,
        paidAt: status === 'PAID' ? historicalPaidAt : null,
      });
      if (status === 'PARTIALLY_PAID' || status === 'PAID') {
        await withPlatformDb((tx) =>
          tx.platformPayment.create({
            data: {
              organizationId,
              invoiceId: invoice.id,
              amount: status === 'PAID' ? '1000.00' : '600.00',
              currency: 'USD',
              status: 'SUCCEEDED',
              paidAt: historicalPaidAt,
            },
          })
        );
      }
      const before = await readSettlement(invoice.id);

      for (const attempt of ['FAILED', 'PENDING', 'REFUNDED'] as const) {
        const key = randomUUID();
        await recordPayment(invoice.id, { status: attempt, idempotencyKey: key });
        const result = await readSettlement(invoice.id);
        expect(result.payments.find((payment) => payment.idempotencyKey === key)).toMatchObject({
          status: attempt,
          paidAt: null,
        });
        expect(result.invoice).toEqual(before.invoice);
        expect(result.settledAmount).toBe(before.settledAmount);
      }
      expect((await readSettlement(invoice.id)).payments).toHaveLength(before.payments.length + 3);
    }
  );

  it('does not count a historical wrong-currency success toward a new settlement', async () => {
    const invoice = await createInvoice();
    await withPlatformDb((tx) =>
      tx.platformPayment.create({
        data: {
          organizationId,
          invoiceId: invoice.id,
          amount: '1000.00',
          currency: 'PKR',
          status: 'SUCCEEDED',
          paidAt: historicalPaidAt,
        },
      })
    );
    await recordPayment(invoice.id, { amount: '600.00' });
    expect(await readSettlement(invoice.id)).toMatchObject({
      invoice: { status: 'PARTIALLY_PAID', paidAt: null },
      settledAmount: '600.00',
    });
  });

  it('does not mark a zero settled amount as partial', async () => {
    const invoice = await createInvoice();
    await recordPayment(invoice.id, { amount: '0.00' });
    expect(await readSettlement(invoice.id)).toMatchObject({ invoice, settledAmount: '0.00' });
  });

  it('reconciles simultaneous same-currency payments against the same invoice', async () => {
    const invoice = await createInvoice({ total: '0.30' });
    await Promise.all([
      recordPayment(invoice.id, { amount: '0.10' }),
      recordPayment(invoice.id, { amount: '0.20' }),
    ]);
    expect(await readSettlement(invoice.id)).toMatchObject({
      invoice: { status: 'PAID', paidAt: expect.any(Date) },
      settledAmount: '0.30',
    });
  });

  it.each(['OPERATIONS', 'SUPPORT', 'AUDITOR'] as const)(
    'keeps the %s role from writing a payment or changing the invoice',
    async (role) => {
      const invoice = await createInvoice();
      await expect(recordPayment(invoice.id, {}, role)).rejects.toMatchObject({ status: 403 });
      expect(await readSettlement(invoice.id)).toEqual({
        invoice,
        payments: [],
        settledAmount: '0.00',
      });
    }
  );
});
