// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { type PlatformInvoiceStatus, type PlatformPaymentStatus } from '@/generated/prisma/client';
import { withPlatformDb, type ScopedDb } from '@/lib/tenancy/scoped-db';

import { assertDisposableRlsDatabase } from '../../../tests/disposable-rls-database';
import { readInvoiceBalances, readReceivables } from './commercial-reporting';
import { decodePaidReviewCursor, readHistoricalPaidReview } from './historical-paid-review';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const dueAt = new Date('2286-01-02T00:00:00.000Z');
const paidAt = new Date('2026-01-02T03:04:05.006Z');

async function fixture(run: (db: ScopedDb, tenant: string, other: string) => Promise<void>) {
  assertDisposableRlsDatabase(url!);
  const database = new URL(url!);
  if (
    !['localhost', '127.0.0.1', '[::1]'].includes(database.hostname) ||
    !/(?:^|[_-])(test|e2e|disposable)(?:[_-]|$)/i.test(database.pathname.slice(1))
  ) {
    throw new Error('Historical Paid review fixtures require a disposable loopback database.');
  }
  const tenant = `historic-${randomUUID()}`;
  const other = `${tenant}-other`;
  const rollback = Symbol('rollback synthetic historical payments');
  try {
    await withPlatformDb(async (db) => {
      const [role] = await db.$queryRaw<{ restricted: boolean }[]>`
        SELECT NOT (rolsuper OR rolbypassrls OR rolcreaterole OR rolcreatedb) AS restricted
        FROM pg_roles WHERE rolname = current_user
      `;
      expect(role.restricted).toBe(true);
      await db.organization.createMany({
        data: [tenant, other].map((id) => ({
          id,
          slug: id,
          displayName: 'Synthetic billing review',
          legalName: 'Synthetic billing review',
        })),
      });
      await run(db, tenant, other);
      throw rollback;
    });
  } catch (error) {
    if (error !== rollback) throw error;
  }
}

function invoice(
  db: ScopedDb,
  organizationId: string,
  suffix: string,
  total = '1000.50',
  status: PlatformInvoiceStatus = 'PAID'
) {
  const id = `${organizationId}-${suffix}`;
  return db.platformInvoice.create({
    data: {
      id,
      organizationId,
      number: id,
      status,
      total,
      subtotal: total,
      currency: 'USD',
      dueAt,
      paidAt,
      lineItems: [],
    },
  });
}

function payment(
  db: ScopedDb,
  organizationId: string,
  invoiceId: string,
  currency: string,
  amount: string,
  status: PlatformPaymentStatus = 'SUCCEEDED'
) {
  return db.platformPayment.create({
    data: { organizationId, invoiceId, currency, amount, status },
  });
}

function manualPaid(
  db: ScopedDb,
  organizationId: string,
  invoiceId: string,
  recordedAt = paidAt,
  success = true
) {
  return db.platformAuditLog.create({
    data: {
      organizationId,
      targetType: 'PlatformInvoice',
      targetId: invoiceId,
      action: 'commercial.invoice.status',
      actorPlatformUserId: 'synthetic-private-operator',
      reason: 'Synthetic private audit reason',
      success,
      after: { id: invoiceId, organizationId, status: 'PAID', paidAt: recordedAt.toISOString() },
    },
  });
}

describe.skipIf(!url)('Historical Paid invoice review under restricted PostgreSQL', () => {
  it('uses only successful same-invoice and same-organization payments, and keeps exact-cent totals and audited controls distinct without writes', async () => {
    await fixture(async (db, tenant, other) => {
      const mismatch = await invoice(db, tenant, 'mismatch');
      const settled = await invoice(db, tenant, 'settled', '0.30');
      const audited = await invoice(db, tenant, 'audited');
      const auditedWithoutMismatch = await invoice(db, tenant, 'audited-without-mismatch');
      const stale = await invoice(db, tenant, 'stale-manual-paid');
      const failedAudit = await invoice(db, tenant, 'failed-audit');
      const foreignAudit = await invoice(db, tenant, 'foreign-audit');
      const unsuccessful = await invoice(db, tenant, 'unsuccessful');
      const foreignPayment = await invoice(db, tenant, 'foreign-payment');
      const notPaid = await invoice(db, tenant, 'unpaid', '500', 'ISSUED');

      for (const { id } of [
        mismatch,
        settled,
        audited,
        stale,
        failedAudit,
        foreignAudit,
        notPaid,
      ]) {
        await payment(db, tenant, id, 'PKR', '1000.50');
      }
      await payment(db, tenant, mismatch.id, 'USD', '10.25');
      await payment(db, other, mismatch.id, 'USD', '9000');
      await payment(db, other, foreignPayment.id, 'PKR', '9000');
      for (const status of ['FAILED', 'PENDING', 'REFUNDED'] as const) {
        await payment(db, tenant, unsuccessful.id, 'PKR', '1000.50', status);
        await payment(db, tenant, mismatch.id, 'USD', '1000.50', status);
      }
      await payment(db, tenant, settled.id, 'USD', '0.10');
      await payment(db, tenant, settled.id, 'USD', '0.20');
      await manualPaid(db, tenant, audited.id);
      await manualPaid(db, tenant, auditedWithoutMismatch.id);
      await manualPaid(db, tenant, stale.id, new Date(paidAt.getTime() - 1));
      await manualPaid(db, tenant, failedAudit.id, paidAt, false);
      await manualPaid(db, other, foreignAudit.id);

      const collectibleBalances = () =>
        readInvoiceBalances(db, [mismatch.id, settled.id, audited.id, notPaid.id]);
      const snapshot = async () => ({
        balances: await collectibleBalances(),
        receivables: await readReceivables(db),
        invoices: await db.platformInvoice.findMany({
          where: { organizationId: tenant },
          orderBy: { id: 'asc' },
        }),
        payments: await db.platformPayment.findMany({
          where: { organizationId: { in: [tenant, other] } },
          orderBy: { id: 'asc' },
        }),
        audit: await db.platformAuditLog.findMany({
          where: { organizationId: { in: [tenant, other] } },
          orderBy: { id: 'asc' },
        }),
      });
      const original = await snapshot();
      expect([...original.balances.keys()]).toEqual([notPaid.id]);
      expect(original.balances.get(notPaid.id)?.toFixed(2)).toBe('500.00');
      const findings = await readHistoricalPaidReview(db, 'AUDITOR');
      const ownRows = findings.rows.filter((row) => row.number.startsWith(`${tenant}-`));
      expect(ownRows.map((row) => row.number).sort()).toEqual(
        [
          mismatch.number,
          audited.number,
          stale.number,
          failedAudit.number,
          foreignAudit.number,
        ].sort()
      );
      expect(ownRows.find((row) => row.number === mismatch.number)).toMatchObject({
        currency: 'USD',
        sameCurrencySettlement: expect.anything(),
        auditEvidence: 'not-established',
      });
      expect(
        ownRows.find((row) => row.number === mismatch.number)?.sameCurrencySettlement.toFixed(2)
      ).toBe('10.25');
      expect(ownRows.find((row) => row.number === audited.number)?.auditEvidence).toBe(
        'manual-paid-recorded'
      );
      expect(
        ownRows
          .filter((row) => row.number !== audited.number)
          .every((row) => row.auditEvidence === 'not-established')
      ).toBe(true);
      expect(JSON.stringify(ownRows)).not.toMatch(/private audit reason|private-operator/);

      const finance = await readHistoricalPaidReview(db, 'FINANCE');
      expect(
        finance.rows
          .filter((row) => row.number.startsWith(`${tenant}-`))
          .map((row) => row.auditEvidence)
      ).toEqual(Array(5).fill('unavailable'));
      expect(await snapshot()).toEqual(original);
    });
  });

  it('does not read without Commercial permission or bypass tenant-only database scope', async () => {
    await fixture(async (db, tenant) => {
      const row = await invoice(db, tenant, 'rls');
      await payment(db, tenant, row.id, 'PKR', '1000.50');
      expect(
        (await readHistoricalPaidReview(db, 'SUPER_ADMIN')).rows.some(
          (item) => item.number === row.number
        )
      ).toBe(true);
      await expect(readHistoricalPaidReview(db, 'SUPPORT')).rejects.toMatchObject({ status: 403 });
      await db.$queryRaw`SELECT set_config('app.is_platform_admin', 'false', true), set_config('app.current_organization_id', ${tenant}, true)`;
      expect(await readHistoricalPaidReview(db, 'FINANCE')).toMatchObject({
        rows: [],
        examined: 0,
        nextCursor: null,
      });
    });
  });

  it('reaches a qualifying Paid invoice beyond the ordinary 250 through empty review batches', async () => {
    await fixture(async (db, tenant) => {
      const older = await invoice(db, tenant, '000');
      await payment(db, tenant, older.id, 'PKR', '1000.50');
      const newerDueAt = new Date('2286-01-03T00:00:00.000Z');
      await db.platformInvoice.createMany({
        data: Array.from({ length: 251 }, (_, index) => {
          const id = `${tenant}-${String(index + 1).padStart(3, '0')}`;
          return {
            id,
            organizationId: tenant,
            number: id,
            status: 'PAID',
            total: '1.00',
            subtotal: '1.00',
            currency: 'USD',
            dueAt: newerDueAt,
            paidAt,
            lineItems: [],
          };
        }),
      });
      const ordinary = await db.platformInvoice.findMany({
        orderBy: { dueAt: 'desc' },
        select: { id: true },
        take: 250,
      });
      expect(ordinary).toHaveLength(250);
      expect(ordinary.some(({ id }) => id === older.id)).toBe(false);

      let cursor: ReturnType<typeof decodePaidReviewCursor> | undefined;
      for (let page = 1; page <= 5; page++) {
        const batch = await readHistoricalPaidReview(db, 'FINANCE', cursor);
        expect(batch).toMatchObject({ examined: 50, rows: [] });
        expect(batch.nextCursor).not.toBeNull();
        cursor = decodePaidReviewCursor(batch.nextCursor!);
        expect(cursor.id).toBe(`${tenant}-${String(252 - page * 50).padStart(3, '0')}`);
      }
      const sixth = await readHistoricalPaidReview(db, 'FINANCE', cursor);
      expect(
        sixth.rows.filter((row) => row.number.startsWith(`${tenant}-`)).map((row) => row.number)
      ).toEqual([older.number]);
    });
  });
});
