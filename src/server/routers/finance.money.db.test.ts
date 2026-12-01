/**
 * @vitest-environment node
 *
 * Agency finance money against a real, migrated PostgreSQL database. Fixtures are
 * written by the owner role; every router call runs as the restricted runtime role
 * (NOSUPERUSER, NOBYPASSRLS) through the tenant-scoped client, so forced RLS applies.
 */
import { randomUUID } from 'node:crypto';

import { Pool } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/abac', async () => ({
  ...(await vi.importActual<typeof import('@/lib/abac')>('@/lib/abac')),
  can: vi.fn(async () => true),
}));
vi.mock('@/lib/entitlements', () => ({ hasModule: vi.fn(() => true) }));
vi.mock('../activity', () => ({ logActivity: vi.fn() }));
vi.mock('@/lib/webhooks', () => ({ emitEvent: vi.fn() }));
vi.mock('../audit', () => ({
  annotateAudit: vi.fn(),
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));

const ownerUrl = process.env.OWNER_DATABASE_URL;
const runtimeUrl = process.env.RUNTIME_DATABASE_URL;
const run = ownerUrl && runtimeUrl ? describe : describe.skip;
const originalDatabaseUrl = process.env.DATABASE_URL;
const owner = ownerUrl ? new Pool({ connectionString: ownerUrl }) : null;
const suffix = `fin_money_${process.pid}_${Date.now()}`;
const created: string[] = [];

async function ownerSql(sql: string, values: unknown[] = [], organizationId = '') {
  const client = await owner!.connect();
  try {
    await client.query('BEGIN');
    await client.query(
      `SELECT set_config('app.is_platform_admin', 'true', true),
              set_config('app.current_organization_id', $1, true)`,
      [organizationId]
    );
    const result = await client.query(sql, values);
    await client.query('COMMIT');
    return result.rows;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

async function organization(label: string) {
  const id = `${suffix}_${label}`;
  created.push(id);
  await ownerSql(
    `INSERT INTO organizations (id, slug, "legalName", "displayName", status, "deploymentMode", timezone, "updatedAt")
     VALUES ($1, $1, 'Finance money', 'Finance money', 'ACTIVE', 'SHARED', 'UTC', now())`,
    [id]
  );
  await ownerSql(
    `INSERT INTO clients (id, "organizationId", name, "updatedAt") VALUES ($1, $2, 'Client', now())`,
    [`${id}_client`, id]
  );
  return id;
}

async function sentInvoice(orgId: string, total: number, currency = 'USD') {
  const id = `${orgId}_inv_${randomUUID()}`;
  await ownerSql(
    `INSERT INTO invoices (id, "organizationId", "invoiceNumber", "clientId", items, subtotal, total, currency, status, "dueDate", "updatedAt")
     VALUES ($1, $2, $1, $3, '[]', $4, $4, $5::"Currency", 'SENT', now(), now())`,
    [id, orgId, `${orgId}_client`, total, currency]
  );
  return id;
}

async function count(table: string, orgId: string, extra = '') {
  const rows = await ownerSql(
    `SELECT count(*)::int AS n FROM ${table} WHERE "organizationId" = $1 ${extra}`,
    [orgId]
  );
  return (rows[0] as { n: number }).n;
}

async function caller(orgId: string) {
  const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
  const { financeRouter } = await import('./finance');
  const userId = `${orgId}_admin`;
  return financeRouter.createCaller({
    db: createTenantDb(orgId, userId),
    entitlements: { organizationId: orgId, enabledModules: [], modules: [], limits: {} },
    session: {
      expires: 'later',
      user: { id: userId, role: 'ADMIN', status: 'ACTIVE', organizationId: orgId },
    },
    organization: { id: orgId, timezone: 'UTC' },
    support: null,
    requestMeta: { ip: null, userAgent: null },
    audit: { detail: {} },
  } as never);
}

run('agency finance money (PostgreSQL, restricted runtime role)', () => {
  beforeAll(async () => {
    process.env.DATABASE_URL = runtimeUrl;
    const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
    await withTenantDb(`${suffix}_probe`, async (tx) => {
      expect(
        await tx.$queryRaw`SELECT rolsuper, rolbypassrls FROM pg_roles WHERE rolname = current_user`
      ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
    });
  });

  beforeEach(() => {
    vi.useRealTimers();
  });

  afterAll(async () => {
    if (owner && created.length) {
      const ids = created;
      await ownerSql(`DELETE FROM transactions WHERE "organizationId" = ANY($1)`, [ids]);
      await ownerSql(`DELETE FROM payments WHERE "organizationId" = ANY($1)`, [ids]);
      await ownerSql(`DELETE FROM invoices WHERE "organizationId" = ANY($1)`, [ids]);
      // This table's policy admits only the row's own workspace, not platform admin.
      for (const id of ids) {
        await ownerSql(
          `DELETE FROM recurring_expense_postings WHERE "organizationId" = $1`,
          [id],
          id
        );
      }
      await ownerSql(`DELETE FROM recurring_expenses WHERE "organizationId" = ANY($1)`, [ids]);
      await ownerSql(`DELETE FROM projects WHERE "organizationId" = ANY($1)`, [ids]);
      await ownerSql(`DELETE FROM clients WHERE "organizationId" = ANY($1)`, [ids]);
      await ownerSql(`DELETE FROM organizations WHERE id = ANY($1)`, [ids]);
    }
    await owner?.end();
    const { db } = await import('@/lib/db');
    await db.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  });

  // N9.8: Decimal(12,2) silently rounds a sub-cent input; 0.001 became a 0.00 row.
  it('refuses sub-cent amounts instead of storing them as zero', async () => {
    const orgId = await organization('subcent');
    const api = await caller(orgId);
    await expect(
      api.createTransaction({
        type: 'EXPENSE',
        amount: 0.001,
        currency: 'USD',
        description: 'Sub-cent',
        date: new Date(),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    await expect(
      api.createRecurringExpense({
        name: 'Sub-cent subscription',
        amount: 0.004,
        currency: 'USD',
        category: 'SOFTWARE',
        interval: 'monthly',
        nextDueDate: new Date(),
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    const invoiceId = await sentInvoice(orgId, 10);
    await expect(
      api.addPayment({ invoiceId, amount: 1.005, idempotencyKey: randomUUID() })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

    expect(await count('transactions', orgId)).toBe(0);
    expect(await count('recurring_expenses', orgId)).toBe(0);
    expect(await count('payments', orgId)).toBe(0);

    const stored = await api.createTransaction({
      type: 'EXPENSE',
      amount: 12.34,
      currency: 'USD',
      description: 'Whole cents',
      date: new Date(),
    });
    expect(Number(stored.amount)).toBe(12.34);
  });

  // N9.1: a retried partial payment (lost response, double click) was recorded twice.
  it('records a retried partial payment once', async () => {
    const orgId = await organization('retry');
    const invoiceId = await sentInvoice(orgId, 100);
    const api = await caller(orgId);
    const idempotencyKey = randomUUID();

    const first = await api.addPayment({ invoiceId, amount: 40, idempotencyKey });
    const retry = await api.addPayment({ invoiceId, amount: 40, idempotencyKey });

    expect(retry.payment.id).toBe(first.payment.id);
    expect(retry).toMatchObject({ amountPaid: 40, balance: 60, status: 'SENT' });
    expect(await count('payments', orgId)).toBe(1);
    expect(await count('transactions', orgId, `AND type = 'INCOME'`)).toBe(1);

    // Concurrent duplicates serialize on the invoice row and still record once.
    const concurrentKey = randomUUID();
    const results = await Promise.all([
      api.addPayment({ invoiceId, amount: 10, idempotencyKey: concurrentKey }),
      api.addPayment({ invoiceId, amount: 10, idempotencyKey: concurrentKey }),
    ]);
    expect(results[0].payment.id).toBe(results[1].payment.id);
    expect(await count('payments', orgId)).toBe(2);
    expect(await count('transactions', orgId, `AND type = 'INCOME'`)).toBe(2);

    // A different payment needs a different key.
    await api.addPayment({ invoiceId, amount: 10, idempotencyKey: randomUUID() });
    expect(await count('payments', orgId)).toBe(3);
  });

  it('replays a retry of the payment that settled the invoice', async () => {
    const orgId = await organization('settle');
    const invoiceId = await sentInvoice(orgId, 50);
    const api = await caller(orgId);
    const idempotencyKey = randomUUID();

    const first = await api.addPayment({ invoiceId, amount: 50, idempotencyKey });
    expect(first.status).toBe('PAID');
    const retry = await api.addPayment({ invoiceId, amount: 50, idempotencyKey });
    expect(retry).toMatchObject({ amountPaid: 50, balance: 0, status: 'PAID' });
    expect(retry.payment.id).toBe(first.payment.id);
    expect(await count('payments', orgId)).toBe(1);
  });

  it('refuses to reuse a key for a different payment', async () => {
    const orgId = await organization('conflict');
    const invoiceId = await sentInvoice(orgId, 100);
    const otherInvoiceId = await sentInvoice(orgId, 100);
    const api = await caller(orgId);
    const idempotencyKey = randomUUID();

    await api.addPayment({ invoiceId, amount: 30, idempotencyKey });
    await expect(api.addPayment({ invoiceId, amount: 31, idempotencyKey })).rejects.toMatchObject({
      code: 'CONFLICT',
    });
    await expect(
      api.addPayment({ invoiceId: otherInvoiceId, amount: 30, idempotencyKey })
    ).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(await count('payments', orgId)).toBe(1);
    expect(await count('transactions', orgId)).toBe(1);
  });

  it('scopes idempotency keys to the workspace', async () => {
    const orgA = await organization('key_a');
    const orgB = await organization('key_b');
    const invoiceA = await sentInvoice(orgA, 100);
    const invoiceB = await sentInvoice(orgB, 100);
    const idempotencyKey = randomUUID();

    const a = await (
      await caller(orgA)
    ).addPayment({ invoiceId: invoiceA, amount: 5, idempotencyKey });
    const b = await (
      await caller(orgB)
    ).addPayment({ invoiceId: invoiceB, amount: 5, idempotencyKey });
    expect(b.payment.id).not.toBe(a.payment.id);
    expect(await count('payments', orgA)).toBe(1);
    expect(await count('payments', orgB)).toBe(1);
  });

  // N9.3: a posted cycle is an EXPENSE transaction; the summary also added the
  // subscription's run-rate on top, so the same charge was counted twice.
  it('counts a posted recurring expense once in the summary', async () => {
    const orgId = await organization('summary');
    const api = await caller(orgId);
    const today = new Date().toISOString().slice(0, 10);
    await api.createRecurringExpense({
      name: 'Hosting',
      amount: 50,
      currency: 'USD',
      category: 'HOSTING',
      interval: 'monthly',
      nextDueDate: new Date(`${today}T00:00:00Z`),
    });
    await api.createRecurringExpense({
      name: 'Design tool',
      amount: 3000,
      currency: 'PKR',
      category: 'SOFTWARE',
      interval: 'monthly',
      nextDueDate: new Date(Date.now() + 40 * 86_400_000),
    });

    const before = await api.getFinancialSummary();
    expect(before.monthlyExpense).toEqual(
      expect.arrayContaining([
        { currency: 'USD', amount: 50 },
        { currency: 'PKR', amount: 3000 },
      ])
    );

    const posted = await api.postDueRecurringExpenses();
    expect(posted.posted).toBe(1);
    expect(await count('transactions', orgId, `AND type = 'EXPENSE'`)).toBe(1);

    const after = await api.getFinancialSummary();
    expect(after.monthlyExpense).toHaveLength(2);
    expect(after.monthlyExpense).toEqual(
      expect.arrayContaining([
        { currency: 'USD', amount: 50 },
        { currency: 'PKR', amount: 3000 },
      ])
    );
    // A year of a monthly charge is twelve cycles, whether or not some were posted.
    expect(after.yearlyExpense).toEqual(
      expect.arrayContaining([
        { currency: 'USD', amount: 600 },
        { currency: 'PKR', amount: 36000 },
      ])
    );

    // The posting claim stays when its ledger row is edited or deleted, so only the
    // amount still in the ledger may come off the run-rate.
    const [{ id: postedId }] = (await ownerSql(
      `SELECT id FROM transactions WHERE "organizationId" = $1 AND type = 'EXPENSE'`,
      [orgId]
    )) as Array<{ id: string }>;
    await api.updateTransaction({ id: postedId!, amount: 20 });
    const reduced = await api.getFinancialSummary();
    expect(reduced.monthlyExpense).toEqual(
      expect.arrayContaining([{ currency: 'USD', amount: 50 }])
    );
    expect(reduced.yearlyExpense).toEqual(
      expect.arrayContaining([{ currency: 'USD', amount: 600 }])
    );

    await api.deleteTransaction({ id: postedId! });
    const deleted = await api.getFinancialSummary();
    expect(deleted.monthlyExpense).toEqual(
      expect.arrayContaining([{ currency: 'USD', amount: 50 }])
    );
    expect(deleted.yearlyExpense).toEqual(
      expect.arrayContaining([{ currency: 'USD', amount: 600 }])
    );
  });

  // N9.4: budgets added USD and PKR spend into one figure.
  it('never adds spend in different currencies against a budget', async () => {
    const orgId = await organization('budget');
    const projectId = `${orgId}_project`;
    await ownerSql(
      `INSERT INTO projects (id, "organizationId", name, type, budget, "updatedAt")
       VALUES ($1, $2, 'Website', 'CLIENT', 1000, now())`,
      [projectId, orgId]
    );
    const api = await caller(orgId);
    for (const [amount, currency] of [
      [400, 'USD'],
      [20000, 'PKR'],
    ] as const) {
      await api.createTransaction({
        type: 'EXPENSE',
        amount,
        currency,
        description: 'Project spend',
        projectId,
        date: new Date(),
      });
    }

    const [row] = await api.getBudgetVsActuals();
    expect(row).toMatchObject({ projectId, budget: 1000 });
    expect(row!.spent).toEqual(
      expect.arrayContaining([
        { currency: 'USD', amount: 400, pct: 40, overBudget: false },
        { currency: 'PKR', amount: 20000, pct: 2000, overBudget: true },
      ])
    );
    expect(row!.spent).toHaveLength(2);
    // No single cross-currency figure exists to report.
    expect(row!.totalSpent).toBeNull();
    expect(row!.pct).toBeNull();
    expect(row!.overBudget).toBe(true);
  });
});
