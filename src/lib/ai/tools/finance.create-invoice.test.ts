import { describe, expect, it, vi } from 'vitest';
import type { AssistantHelpers } from '@/lib/ai/context';

vi.mock('server-only', () => ({}));

import { buildFinanceTools } from './finance';

// DEV-258: the assistant numbers invoices the same way as the routers, inside
// one transaction that holds the organization's numbering lock.
function setup(enabledModules = ['finance', 'clients']) {
  const tx = {
    $queryRaw: vi.fn(async (query: { sql: string }) => {
      if (query.sql.includes('current_setting')) return [{ organizationId: 'org-1' }];
      if (query.sql.includes('pg_advisory_xact_lock')) return [];
      return [{ sequence: BigInt(11) }];
    }),
    invoice: {
      create: vi.fn(
        async ({
          data,
        }: {
          data: { invoiceNumber: string; billingName?: string; clientId: string | null };
        }) => ({
          id: 'invoice-1',
          invoiceNumber: data.invoiceNumber,
          total: 300,
          status: 'DRAFT',
          dueDate: new Date('2026-12-31T00:00:00Z'),
          billingName: data.billingName,
          client: data.clientId ? { name: 'Acme' } : null,
        })
      ),
    },
  };
  const db = {
    client: { findMany: vi.fn().mockResolvedValue([{ id: 'client-1', name: 'Acme' }]) },
    // Numbering and insert must not run on the per-operation client.
    invoice: { count: vi.fn(), create: vi.fn() },
    $transaction: vi.fn(async (work: (inner: typeof tx) => unknown) => work(tx)),
  };
  const helpers = {
    db,
    isAdmin: true,
    ctx: { userId: 'admin-1', vertical: 'HOSPITALITY', enabledModules },
    now: () => new Date('2026-10-21T00:00:00Z'),
    resolveNamed: (_query: string, rows: { id: string; name: string }[]) => ({
      kind: 'resolved',
      value: rows[0],
    }),
    activity: vi.fn(),
    audit: vi.fn(),
    notifyUsers: vi.fn(),
  } as unknown as AssistantHelpers;
  const tool = buildFinanceTools(helpers).createInvoice as unknown as {
    execute(input: Record<string, unknown>): Promise<{ invoiceNumber?: string; error?: string }>;
  };
  return { db, tx, tool };
}

describe('assistant createInvoice numbering', () => {
  it('allocates the next number and inserts in the same transaction', async () => {
    const { db, tx, tool } = setup();
    const year = new Date().getFullYear();

    const result = await tool.execute({
      clientName: 'Acme',
      items: [{ description: 'Retainer', quantity: 3, unitPrice: 100 }],
      dueDate: '2026-12-31',
    });

    expect(result.invoiceNumber).toBe(`INV-${year}-012`);
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ invoiceNumber: `INV-${year}-012` }),
      })
    );
    expect(tx.$queryRaw.mock.invocationCallOrder.at(-1)).toBeLessThan(
      tx.invoice.create.mock.invocationCallOrder[0]!
    );
    expect(db.invoice.count).not.toHaveBeenCalled();
    expect(db.invoice.create).not.toHaveBeenCalled();
  });
});

describe('assistant invoice adjustments', () => {
  it('persists and returns tax and discount using the sum of rounded line amounts', async () => {
    const { tx, tool } = setup();
    const result = await tool.execute({
      clientName: 'Acme',
      items: [
        { description: 'First', quantity: 1, unitPrice: 1.005 },
        { description: 'Second', quantity: 3, unitPrice: 0.335 },
      ],
      tax: 0.005,
      discount: 1.005,
      dueDate: '2026-12-31',
    });
    const expected = { subtotal: 2.02, tax: 0.01, discount: 1.01, total: 1.02 };
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining(expected) })
    );
    expect(result).toMatchObject(expected);
  });

  it.each([2.03, 10_000_000_000])(
    'refuses an excessive discount %s without inserting',
    async (discount) => {
      const { tx, tool } = setup();
      expect(
        await tool.execute({
          clientName: 'Acme',
          items: [{ description: 'Work', quantity: 1, unitPrice: 2.02 }],
          tax: 100,
          discount,
          dueDate: '2026-12-31',
        })
      ).toHaveProperty('error');
      expect(tx.invoice.create).not.toHaveBeenCalled();
    }
  );

  it('defaults an omitted discount to zero', async () => {
    const { tx, tool } = setup();
    await tool.execute({
      clientName: 'Acme',
      items: [{ description: 'Work', quantity: 1, unitPrice: 10 }],
      dueDate: '2026-12-31',
    });
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ discount: 0, total: 10 }) })
    );
  });
});

describe('assistant standalone invoice recipients', () => {
  const draft = {
    items: [{ description: 'Room hire', quantity: 1, unitPrice: 300 }],
    dueDate: '2026-12-31',
  };

  it('creates a draft using the billing recipient without querying Clients', async () => {
    const { db, tx, tool } = setup(['finance']);
    const result = await tool.execute({
      ...draft,
      billingName: '  Desk hire  ',
      billingEmail: 'bookings@example.com',
    });
    expect(result).toMatchObject({ client: 'Desk hire', status: 'DRAFT', total: 300 });
    expect(tx.invoice.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          clientId: null,
          billingName: 'Desk hire',
          billingEmail: 'bookings@example.com',
        }),
        include: { client: false },
      })
    );
    expect(db.client.findMany).not.toHaveBeenCalled();
  });

  it.each([
    { clientName: 'Acme' },
    { billingName: 'Desk hire', projectName: 'Forbidden' },
    { billingName: 'Desk hire', billingEmail: 'bad' },
    { billingName: '   ' },
    {},
  ])(
    'refuses invalid or unlicensed recipient references %j before creating a draft',
    async (recipient) => {
      const { db, tx, tool } = setup(['finance']);
      expect(await tool.execute({ ...draft, ...recipient })).toHaveProperty('error');
      expect(db.client.findMany).not.toHaveBeenCalled();
      expect(tx.invoice.create).not.toHaveBeenCalled();
    }
  );

  it('rejects mixed linked and standalone recipients', async () => {
    const { tool, tx } = setup();
    expect(
      await tool.execute({ ...draft, clientName: 'Acme', billingName: 'Somebody else' })
    ).toHaveProperty('error');
    expect(tx.invoice.create).not.toHaveBeenCalled();
  });
});
