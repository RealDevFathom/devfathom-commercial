// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  create: vi.fn(),
  logActivity: vi.fn(),
}));

vi.mock('@/lib/api-auth', () => ({
  canIncludeAdminResource: () => true,
  withApiAuth: (_scope: string, handler: unknown) => handler,
}));
vi.mock('@/server/activity', () => ({ logActivity: mocks.logActivity }));

import { POST } from './route';

/** A request-transaction db that answers allocateInvoiceNumber's statements. */
function tenantDb() {
  const db = {
    invoice: { create: mocks.create },
    client: { findFirst: vi.fn().mockResolvedValue({ id: 'client-1' }) },
    project: { findFirst: vi.fn().mockResolvedValue({ id: 'project-1' }) },
    $queryRaw: vi.fn(async (query: { sql: string }) => {
      if (query.sql.includes('current_setting')) return [{ organizationId: 'org-1' }];
      if (query.sql.includes('pg_advisory_xact_lock')) return [];
      return [{ sequence: BigInt(4) }];
    }),
  };
  return { ...db, $transaction: vi.fn(async (work: (tx: typeof db) => unknown) => work(db)) };
}

async function post(body: Record<string, unknown>, db = tenantDb()) {
  const handler = POST as unknown as (authCtx: unknown, request: Request) => Promise<Response>;
  return handler(
    { organizationId: 'org-1', userId: 'user-1', db },
    new Request('https://example.test/api/v1/invoices', {
      method: 'POST',
      body: JSON.stringify({
        clientId: 'client-1',
        items: [{ description: 'Work', quantity: 1, rate: 100 }],
        dueDate: '2026-11-30T00:00:00.000Z',
        ...body,
      }),
    })
  );
}

describe('POST /api/v1/invoices money calculation', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.create.mockImplementation(async ({ data }) => ({
      ...data,
      id: 'invoice-1',
      client: data.clientId ? { name: 'Acme' } : null,
    }));
  });

  it('can issue an independent invoice with no client or project lookup', async () => {
    const db = tenantDb();
    const response = await post(
      { clientId: undefined, billingName: '  Sam  ', billingEmail: 'sam@example.com' },
      db
    );
    expect(response.status).toBe(201);
    expect((await response.json()).data).toMatchObject({
      clientId: null,
      billingName: 'Sam',
      billingEmail: 'sam@example.com',
    });
    expect(db.client.findFirst).not.toHaveBeenCalled();
    expect(db.project.findFirst).not.toHaveBeenCalled();
  });

  it('rounds each half-cent line and the tax half up before persisting totals', async () => {
    const response = await post({
      items: [
        { description: 'First', quantity: 1, rate: 1.005, amount: 0 },
        { description: 'Second', quantity: 3, rate: 0.335, amount: 0 },
      ],
      tax: 0.005,
    });

    expect(response.status).toBe(201);
    expect(mocks.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          invoiceNumber: `INV-${new Date().getFullYear()}-005`,
          items: [
            { description: 'First', quantity: 1, rate: 1.005, amount: 1.01 },
            { description: 'Second', quantity: 3, rate: 0.335, amount: 1.01 },
          ],
          subtotal: 2.02,
          discount: 0,
          currency: 'USD',
          tax: 0.01,
          total: 2.03,
        }),
      })
    );
  });

  it('uses rounded lines and fixed adjustments in the invoice currency, ignoring supplied totals', async () => {
    const response = await post({
      items: [
        { description: 'Pack', quantity: 3, rate: 0.335, amount: 800 },
        { description: 'Third', quantity: 3, rate: 1 / 3 },
      ],
      subtotal: 800,
      total: 800,
      discount: 0.505,
      tax: 0.125,
      currency: 'PKR',
      projectId: 'project-1',
    });

    expect(response.status).toBe(201);
    expect((await response.json()).data).toMatchObject({
      subtotal: 2.01,
      discount: 0.51,
      tax: 0.13,
      total: 1.63,
      currency: 'PKR',
      projectId: 'project-1',
      status: 'DRAFT',
    });
    expect(mocks.logActivity).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      expect.objectContaining({
        type: 'invoice_created',
        message: expect.stringContaining('Rs 1.63'),
      })
    );
  });

  it('allows a full discount before adding tax', async () => {
    const response = await post({ discount: 100, tax: 1.005 });
    expect(response.status).toBe(201);
    expect((await response.json()).data.total).toBe(1.01);
  });

  it.each([
    { discount: -0.001 },
    { tax: -0.01 },
    { discount: 10_000_000_000 },
    { discount: '10' },
    { discount: 100.005, tax: 20 },
  ])('rejects invalid adjustments %j before allocating a number', async (body) => {
    const db = tenantDb();
    const response = await post(body, db);
    expect(response.status).toBe(400);
    expect((await response.json()).details[0].path).toEqual([
      'discount' in body ? 'discount' : 'tax',
    ]);
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.logActivity).not.toHaveBeenCalled();
  });

  it.each(['client', 'project'] as const)(
    'rejects a %s outside the token workspace',
    async (model) => {
      const db = tenantDb();
      db[model].findFirst.mockResolvedValueOnce(null);
      const response = await post({ projectId: 'project-1', organizationId: 'org-2' }, db);
      expect(response.status).toBe(400);
      expect(db[model].findFirst).toHaveBeenCalledWith({
        where: { id: `${model}-1`, organizationId: 'org-1' },
        select: { id: true },
      });
      expect(db.$transaction).not.toHaveBeenCalled();
      expect(mocks.logActivity).not.toHaveBeenCalled();
    }
  );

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
    const response = await post({ items, tax });

    expect(response.status).toBe(400);
    expect(mocks.create).not.toHaveBeenCalled();
  });
});
