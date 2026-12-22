// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { withTenantDb } from '@/lib/tenancy/scoped-db';
import { ALL_VERTICALS } from '@/lib/vertical-catalog';
import { router, type TRPCContext } from '../trpc';
import { financeRouter } from './finance';

vi.mock('../activity', () => ({ logActivity: vi.fn() }));
vi.mock('../audit', () => ({
  ipFromHeaders: vi.fn(() => null),
  isAuditExcludedPath: vi.fn(() => true),
  recordTrpcAudit: vi.fn(),
}));
vi.mock('@/lib/webhooks', () => ({ emitEvent: vi.fn() }));
const { sendEmail } = vi.hoisted(() => ({ sendEmail: vi.fn() }));
vi.mock('@/lib/email', () => ({
  appUrl: () => 'https://example.test',
  templates: { invoiceIssued: vi.fn(() => ({ subject: 'Invoice', html: '', text: '' })) },
  sendEmail,
}));

const app = router({ finance: financeRouter });
const url = process.env.TEST_DATABASE_URL;
describe.runIf(url && url === process.env.DATABASE_URL)(
  'Finance without Clients or Projects',
  () => {
    it.each(ALL_VERTICALS)('supports the invoice lifecycle for %s', async (vertical) => {
      const id = 'standalone_' + randomUUID();
      await withTenantDb(id, async (db) => {
        await db.organization.create({
          data: { id, slug: id, vertical, displayName: vertical, legalName: vertical },
        });
        await db.organizationDepartment.create({
          data: { organizationId: id, key: 'FINANCE', name: 'Finance' },
        });
        for (const role of ['ADMIN', 'EMPLOYEE'] as const) {
          await db.user.create({
            data: {
              id: id + role,
              organizationId: id,
              name: role,
              email: role.toLowerCase() + '@example.test',
              role,
              department: 'FINANCE',
              title: role,
            },
          });
        }
        const caller = (enabledModules = ['finance'], role = 'ADMIN') =>
          app.createCaller({
            db,
            session: {
              expires: 'later',
              user: { id: id + role, name: role, role, status: 'ACTIVE', organizationId: id },
            },
            organization: { id, vertical, timezone: 'UTC' },
            entitlements: { organizationId: id, vertical, enabledModules, modules: [], limits: {} },
            support: null,
            requestMeta: { ip: null, userAgent: null },
            audit: { detail: {} },
          } as unknown as TRPCContext).finance;
        const api = caller();
        const draft = {
          billingName: 'Registrar',
          currency: 'PKR' as const,
          items: [{ description: 'Service', quantity: 1, rate: 100, amount: 100 }],
          subtotal: 100,
          total: 100,
          dueDate: new Date('2026-12-31T00:00:00Z'),
        };
        await expect(caller([]).getInvoices()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(caller(['finance'], 'EMPLOYEE').getInvoices()).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        await expect(api.getBudgetVsActuals()).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(
          api.createInvoice({ ...draft, billingName: undefined, clientId: 'other' })
        ).rejects.toMatchObject({ code: 'FORBIDDEN' });
        await expect(api.createInvoice({ ...draft, projectId: 'other' })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        const invoice = await api.createInvoice(draft);
        expect(invoice.clientId).toBeNull();
        expect(await db.client.count()).toBe(0);
        await expect(api.sendInvoiceEmail({ id: invoice.id })).rejects.toMatchObject({
          code: 'BAD_REQUEST',
        });
        await api.updateInvoice({
          id: invoice.id,
          items: draft.items,
          billingEmail: 'recipient@example.test',
        });
        await expect(api.sendInvoiceEmail({ id: invoice.id })).resolves.toMatchObject({
          sentTo: 'recipient@example.test',
          status: 'SENT',
        });
        expect(sendEmail).toHaveBeenCalledWith(
          expect.objectContaining({ to: { name: 'Registrar', email: 'recipient@example.test' } })
        );
        const partial = { invoiceId: invoice.id, amount: 45, idempotencyKey: randomUUID() };
        await api.addPayment(partial);
        await api.addPayment(partial);
        const detail = await api.getInvoiceById({ id: invoice.id });
        expect(detail).toMatchObject({
          billingName: 'Registrar',
          issuer: { legalName: vertical },
          balance: 55,
        });
        expect(detail).not.toHaveProperty('client');
        expect(detail).not.toHaveProperty('project');
        expect((await api.getFinancialSummary()).totalOutstanding).toEqual([
          { currency: 'PKR', amount: 55 },
        ]);
        await api.addPayment({ invoiceId: invoice.id, amount: 55, idempotencyKey: randomUUID() });
        const invoices = await api.getInvoices();
        expect(invoices[0]).toMatchObject({ status: 'PAID', balance: 0, standalone: true });
        expect(await api.getTransactions({})).toHaveLength(2);
        expect((await api.getFinancialSummary()).monthlyIncome).toEqual([
          { currency: 'PKR', amount: 100 },
        ]);

        // A CRM link can be added by enabling Clients. Later edits and revocation must
        // neither rename the historical bill nor expose the live CRM record to Finance.
        const client = await db.client.create({ data: { name: 'Original name' } });
        const primary = { name: 'Accounts', email: 'accounts@example.test' };
        await db.clientContact.createMany({
          data: [
            { clientId: client.id, name: 'Office', email: 'office@example.test' },
            { clientId: client.id, ...primary, isPrimary: true },
          ],
        });
        const connected = caller(['finance', 'clients']);
        const linked = await connected.createInvoice({
          ...draft,
          billingName: undefined,
          clientId: client.id,
        });
        const live = await connected.getInvoiceById({ id: linked.id });
        expect(live?.client).toEqual({ name: 'Original name', contacts: [primary] });
        await expect(connected.sendInvoiceEmail({ id: linked.id })).resolves.toMatchObject({
          sentTo: primary.email,
        });
        expect(sendEmail).toHaveBeenLastCalledWith(expect.objectContaining({ to: primary }));
        await db.client.update({ where: { id: client.id }, data: { name: 'Private new name' } });
        const archived = await api.getInvoiceById({ id: linked.id });
        expect(archived).toMatchObject({ billingName: 'Original name', billingEmail: null });
        expect(archived).not.toHaveProperty('clientId');
        expect(archived).not.toHaveProperty('client');
        await expect(api.sendInvoiceEmail({ id: linked.id })).rejects.toMatchObject({
          code: 'FORBIDDEN',
        });
        await expect(
          api.updateInvoice({
            id: linked.id,
            items: draft.items,
            billingEmail: 'other@example.test',
          })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        await db.invoice.delete({ where: { id: linked.id } });
        await db.client.delete({ where: { id: client.id } });
        await db.invoice.delete({ where: { id: invoice.id } });
        await db.user.deleteMany({ where: { organizationId: id } });
        await db.organization.delete({ where: { id } });
      });
    });
  }
);
