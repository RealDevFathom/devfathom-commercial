/** @vitest-environment node */
import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { createTenantDb, withTenantDb } from '@/lib/tenancy/scoped-db';
import type { TRPCContext } from '../trpc';
import { financeRouter } from './finance';

vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async () => true),
}));
vi.mock('../audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

const ownerUrl = process.env.OWNER_DATABASE_URL;
const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
const run = ownerUrl && runtimeUrl ? describe : describe.skip;
const orgId = `invoice_edit_${randomUUID()}`;
const clientId = `${orgId}_client`;
const owner = new Client({ connectionString: ownerUrl });
const tenant = createTenantDb(orgId);

function caller(scoped = tenant) {
  return financeRouter.createCaller({
    db: scoped,
    entitlements: { organizationId: orgId, enabledModules: ['finance'], modules: [] },
    session: {
      expires: 'later',
      user: { id: `${orgId}_admin`, role: 'ADMIN', status: 'ACTIVE', organizationId: orgId },
    },
    organization: { id: orgId },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as unknown as TRPCContext);
}

const items = (rate: number) => [{ description: 'Work', quantity: 1, rate }];

async function sentInvoice() {
  return tenant.invoice.create({
    data: {
      invoiceNumber: randomUUID(),
      clientId,
      items: items(1500),
      subtotal: 1500,
      total: 1500,
      status: 'SENT',
      dueDate: new Date(),
    },
  });
}

run('agency invoice edits with recorded payments', () => {
  beforeAll(async () => {
    vi.stubEnv('DATABASE_URL', runtimeUrl);
    await owner.connect();
    await owner.query("SELECT set_config('app.is_platform_admin', 'true', false)");
    await owner.query(
      `INSERT INTO organizations (id, slug, "legalName", "displayName", "updatedAt")
       VALUES ($1, $1, 'Invoice edits', 'Invoice edits', now())`,
      [orgId]
    );
    expect(
      await tenant.$queryRaw`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
    ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    await tenant.client.create({ data: { id: clientId, name: 'Client' } });
  });

  afterAll(async () => {
    try {
      await owner.query('DELETE FROM invoices WHERE "organizationId" = $1', [orgId]);
      await owner.query('DELETE FROM clients WHERE "organizationId" = $1', [orgId]);
      await owner.query('DELETE FROM organizations WHERE id = $1', [orgId]);
    } finally {
      await owner.end();
      await db.$disconnect();
      vi.unstubAllEnvs();
    }
  });

  it('preserves the invoice, payments and linked income, including on reload', async () => {
    const { id } = await sentInvoice();
    await caller().addPayment({ idempotencyKey: randomUUID(), invoiceId: id, amount: 400 });
    await caller().addPayment({ idempotencyKey: randomUUID(), invoiceId: id, amount: 600 });
    const read = () =>
      tenant.invoice.findUniqueOrThrow({
        where: { id },
        include: { payments: { include: { transaction: true }, orderBy: { amount: 'asc' } } },
      });
    const before = await read();
    expect(before.payments.map((p) => Number(p.transaction?.amount))).toEqual([400, 600]);

    await expect(
      caller().updateInvoice({ id, items: items(500), notes: 'Rejected edit' })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(await read()).toEqual(before);
    expect(await caller().getInvoiceById({ id })).toMatchObject({
      status: 'SENT',
      amountPaid: 1000,
      balance: 500,
    });

    for (const total of [1100, 1000]) {
      await caller().updateInvoice({ id, items: items(total) });
      const saved = await read();
      expect(Number(saved.total)).toBe(total);
      expect(saved.payments).toEqual(before.payments);
      expect(await caller().getInvoiceById({ id })).toMatchObject({
        amountPaid: 1000,
        balance: total - 1000,
      });
    }
  });

  it('excludes a covered invoice from manual and bulk overdue flags until the payment is reversed', async () => {
    const { id } = await sentInvoice();
    const api = caller();
    const receipt = await api.addPayment({
      invoiceId: id,
      amount: 100,
      idempotencyKey: randomUUID(),
    });
    const updated = await api.updateInvoice({
      id,
      items: items(1500),
      discount: 1400,
      dueDate: new Date('2020-01-01T00:00:00Z'),
    });
    expect(updated.balance).toBe(0);
    await expect(api.updateInvoiceStatus({ id, status: 'OVERDUE' })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    expect(await api.markOverdueInvoices()).toEqual({ count: 0 });
    expect((await api.getInvoiceById({ id }))?.status).toBe('SENT');
    await api.deletePayment({ id: receipt.payment.id });
    expect(await api.markOverdueInvoices()).toEqual({ count: 1 });
    expect((await api.getInvoiceById({ id }))?.status).toBe('OVERDUE');
  });

  it.each(['payment', 'edit'])('serializes a competing %s first', async (first) => {
    const { id } = await sentInvoice();
    const pay = (api: ReturnType<typeof caller>) =>
      api.addPayment({ idempotencyKey: randomUUID(), invoiceId: id, amount: 1000 });
    const edit = (api: ReturnType<typeof caller>) => api.updateInvoice({ id, items: items(500) });
    const [winner, loser] = first === 'payment' ? [pay, edit] : [edit, pay];
    let competing: Promise<unknown>;

    // Hold the winning transaction open until PostgreSQL sees the other
    // request blocked on its lock. No timing assumptions about which runs first.
    await withTenantDb(orgId, async (tx) => {
      const [row] = await tx.$queryRaw<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      await winner(caller(tx));
      competing = loser(caller()).catch((error: unknown) => error);
      await vi.waitFor(
        async () => {
          const { rows } = await owner.query(
            'SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))',
            [row.pid]
          );
          expect(rows).toHaveLength(1);
        },
        { timeout: 3000 }
      );
    });

    expect(await competing!).toMatchObject({ code: 'BAD_REQUEST' });
    const paymentWon = first === 'payment';
    const saved = await caller().getInvoiceById({ id });
    expect(Number(saved?.total)).toBe(paymentWon ? 1500 : 500);
    expect(saved).toMatchObject({ amountPaid: paymentWon ? 1000 : 0, balance: 500 });
    expect(await tenant.transaction.count({ where: { payment: { invoiceId: id } } })).toBe(
      paymentWon ? 1 : 0
    );
  });
});
