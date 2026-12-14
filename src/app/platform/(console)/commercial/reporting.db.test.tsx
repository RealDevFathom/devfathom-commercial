// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import type { ComponentProps } from 'react';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { withPlatformDb } from '@/lib/tenancy/scoped-db';
import PlatformOverviewPage from '../page';
import CommercialPage from './page';

vi.mock('@/lib/platform/page-access', () => ({
  requirePlatformRead: vi.fn().mockResolvedValue({ role: 'SUPER_ADMIN' }),
}));
vi.mock('next/link', () => ({
  default: (props: ComponentProps<'a'>) => <a {...props} />,
}));
vi.mock('@/components/platform/platform-command-form', () => ({
  PlatformCommandButton: () => null,
  PlatformCommandForm: () => null,
}));

const testDatabaseUrl = process.env.TEST_DATABASE_URL;
if (testDatabaseUrl) process.env.DATABASE_URL = testDatabaseUrl;

afterEach(cleanup);

function card(label: string, container: 'article' | 'section' = 'article') {
  return within(screen.getByText(label).closest(container)!);
}

function invoiceRow(number: string) {
  return within(screen.getByRole('row', { name: new RegExp(number) }));
}

describe.skipIf(!testDatabaseUrl)('Platform commercial reporting against PostgreSQL', () => {
  it('reconciles ledger rows and scoped totals across currencies, from empty to fully settled', async () => {
    const key = `pl05-${randomUUID()}`;
    const issuedAt = new Date();
    const dueAt = new Date(issuedAt.getTime() + 14 * 86_400_000);
    const orgId = (currency: string) => `${key}-${currency}`;
    const invoiceId = (currency: string) => `${orgId(currency)}-invoice`;
    const number = (currency: string) => `Invoice-${orgId(currency)}`;

    await withPlatformDb(async (db) => {
      const [role] = await db.$queryRaw<{ restricted: boolean }[]>`
        SELECT NOT rolsuper AND NOT rolbypassrls AS restricted
        FROM pg_roles WHERE rolname = current_user
      `;
      expect(role.restricted).toBe(true);
    });

    try {
      render(await CommercialPage());
      expect.soft(card('Open receivables').queryByText('No collectible balance')).not.toBeNull();
      cleanup();
      render(await PlatformOverviewPage());
      expect
        .soft(card('Cash collection', 'section').queryByText('No collectible balance'))
        .not.toBeNull();
      cleanup();

      await withPlatformDb(async (db) => {
        for (const { currency, value, total, proposedValue } of [
          { currency: 'USD', value: '4100', total: '3000.50', proposedValue: '4200' },
          { currency: 'PKR', value: '100000', total: '50000.75', proposedValue: '110000' },
        ]) {
          const organizationId = orgId(currency);
          await db.organization.create({
            data: {
              id: organizationId,
              slug: organizationId.toLowerCase(),
              legalName: `Synthetic PL05 ${currency}`,
              displayName: `Synthetic PL05 ${currency}`,
              deploymentMode: 'SHARED',
              status: 'ACTIVE',
              currency: currency === 'USD' ? 'PKR' : 'USD',
            },
          });
          const contract = await db.platformContract.create({
            data: {
              organizationId,
              number: `Contract-${organizationId}`,
              title: 'Synthetic PL05 contract',
              status: 'ACTIVE',
              startDate: issuedAt,
              endDate: dueAt,
              currency,
              value,
            },
          });
          await db.platformRenewal.create({
            data: { organizationId, contractId: contract.id, dueAt, proposedValue },
          });
          await db.platformInvoice.create({
            data: {
              id: invoiceId(currency),
              organizationId,
              contractId: contract.id,
              number: number(currency),
              status: 'OVERDUE',
              currency,
              subtotal: total,
              total,
              dueAt,
              issuedAt,
              lineItems: [],
            },
          });
        }
        for (const status of ['DRAFT', 'VOID'] as const) {
          await db.platformInvoice.create({
            data: {
              organizationId: orgId('USD'),
              number: `Invoice-${key}-${status}`,
              currency: 'USD',
              status,
              subtotal: '100',
              total: '100',
              dueAt,
              lineItems: [],
            },
          });
        }
      });

      render(await CommercialPage());
      for (const [currency, amount] of [
        ['USD', 'USD 3,000.50'],
        ['PKR', 'PKR 50,000.75'],
      ]) {
        expect.soft(card('Open receivables').queryByText(amount)).not.toBeNull();
        expect.soft(invoiceRow(number(currency)).queryAllByText(amount)).toHaveLength(2);
      }
      cleanup();
      render(await PlatformOverviewPage());
      expect.soft(card('Cash collection', 'section').queryByText('USD 3,000.50')).not.toBeNull();
      expect.soft(card('Cash collection', 'section').queryByText('PKR 50,000.75')).not.toBeNull();
      cleanup();

      await withPlatformDb(async (db) => {
        await db.platformInvoice.updateMany({
          where: { id: { in: [invoiceId('USD'), invoiceId('PKR')] } },
          data: { status: 'PARTIALLY_PAID' },
        });
        await db.platformPayment.createMany({
          data: (
            [
              { amount: '600.25', currency: 'USD', status: 'SUCCEEDED' },
              { amount: '800.00', currency: 'USD', status: 'PENDING' },
              { amount: '900.00', currency: 'USD', status: 'FAILED' },
              { amount: '100.00', currency: 'USD', status: 'REFUNDED' },
              { amount: '200.00', currency: 'PKR', status: 'SUCCEEDED' },
            ] as const
          ).map((payment) => ({
            ...payment,
            organizationId: orgId('USD'),
            invoiceId: invoiceId('USD'),
          })),
        });
        await db.platformPayment.create({
          data: {
            organizationId: orgId('PKR'),
            invoiceId: invoiceId('PKR'),
            currency: 'PKR',
            status: 'SUCCEEDED',
            amount: '10000.50',
          },
        });
      });

      render(await CommercialPage());
      expect.soft(card('Open receivables').queryByText('USD 2,400.25')).not.toBeNull();
      expect.soft(card('Open receivables').queryByText('PKR 40,000.25')).not.toBeNull();
      expect.soft(card('Open receivables').queryByText('2 invoices')).not.toBeNull();
      expect.soft(card('Active contracted value').queryByText('USD 4,100.00')).not.toBeNull();
      expect.soft(card('Active contracted value').queryByText('PKR 100,000.00')).not.toBeNull();
      expect.soft(invoiceRow(number('USD')).queryByText('USD 3,000.50')).not.toBeNull();
      expect.soft(invoiceRow(number('USD')).queryByText('USD 2,400.25')).not.toBeNull();
      expect.soft(invoiceRow(number('PKR')).queryByText('PKR 50,000.75')).not.toBeNull();
      expect.soft(invoiceRow(number('PKR')).queryByText('PKR 40,000.25')).not.toBeNull();
      expect.soft(card('Renewals', 'section').queryByText('USD 4,200.00')).not.toBeNull();
      expect.soft(card('Renewals', 'section').queryByText('PKR 110,000.00')).not.toBeNull();
      cleanup();

      render(await PlatformOverviewPage());
      expect.soft(card('Contracted value').queryByText('USD 4,100.00')).not.toBeNull();
      expect.soft(card('Contracted value').queryByText('PKR 100,000.00')).not.toBeNull();
      expect.soft(card('Cash collection', 'section').queryByText('USD 2,400.25')).not.toBeNull();
      expect.soft(card('Cash collection', 'section').queryByText('PKR 40,000.25')).not.toBeNull();
      expect.soft(card('Renewal watch', 'section').queryByText('USD 4,100.00')).not.toBeNull();
      expect.soft(card('Renewal watch', 'section').queryByText('PKR 100,000.00')).not.toBeNull();
      cleanup();

      await withPlatformDb(async (db) => {
        await db.platformPayment.createMany({
          data: [
            { currency: 'USD', amount: '2400.25' },
            { currency: 'PKR', amount: '40000.25' },
          ].map((payment) => ({
            ...payment,
            organizationId: orgId(payment.currency),
            invoiceId: invoiceId(payment.currency),
            status: 'SUCCEEDED',
          })),
        });
        await db.platformInvoice.update({
          where: { id: invoiceId('USD') },
          data: { status: 'PAID', paidAt: issuedAt },
        });
        // Leave the PKR invoice marked PARTIALLY_PAID to check that a zero
        // balance cannot inflate totals even if the status is stale.
      });

      render(await CommercialPage());
      expect.soft(invoiceRow(number('USD')).queryByText('USD 0.00')).not.toBeNull();
      expect.soft(invoiceRow(number('PKR')).queryByText('PKR 0.00')).not.toBeNull();
      expect.soft(card('Open receivables').queryByText('No collectible balance')).not.toBeNull();
      expect.soft(card('Open receivables').queryByText('0 invoices')).not.toBeNull();
      cleanup();
      render(await PlatformOverviewPage());
      expect
        .soft(card('Cash collection', 'section').queryByText('No collectible balance'))
        .not.toBeNull();
      expect
        .soft(card('Cash collection', 'section').queryByText(/Across 0 overdue/))
        .not.toBeNull();
    } finally {
      await withPlatformDb(async (db) => {
        const where = { organizationId: { in: [orgId('USD'), orgId('PKR')] } };
        await db.platformPayment.deleteMany({ where });
        await db.platformInvoice.deleteMany({ where });
        await db.platformRenewal.deleteMany({ where });
        await db.platformContract.deleteMany({ where });
        await db.organization.deleteMany({ where: { id: where.organizationId } });
      });
    }
  }, 30_000);
});
