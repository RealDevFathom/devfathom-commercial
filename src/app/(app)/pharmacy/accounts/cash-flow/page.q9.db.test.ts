/** Run against a disposable migrated PostgreSQL database via TEST_DATABASE_URL. */
import { randomUUID } from 'node:crypto';
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const url = process.env.TEST_DATABASE_URL;
if (url) process.env.DATABASE_URL = url;
const suite = url ? describe : describe.skip;
const organizationId = `q9_${randomUUID()}`;
const branchId = `${organizationId}_branch`;
const actorId = `${organizationId}_admin`;
const scope = { organizationId, branchId };

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    session: {},
    organization: { id: organizationId, timezone: 'Asia/Karachi' },
  }),
}));
vi.mock('@/server/trpc', () => ({
  createTRPCContext: async () => {
    const { createTenantDb } = await import('@/lib/tenancy/scoped-db');
    return {
      db: createTenantDb(organizationId),
      entitlements: { organizationId },
      session: { user: { id: actorId } },
    };
  },
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: {
    createCaller: ({ db }: { db: ScopedDb }) => ({
      async financialStatements(input: {
        branchId: string;
        from: string;
        to: string;
        page: number;
      }) {
        expect(input.branchId).toBe(branchId);
        const { financialStatements } = await import('@/lib/pharmacy/financial-statements');
        const { accounts } = await financialStatements(db, scope, {
          from: new Date(input.from),
          to: new Date(input.to),
          page: input.page,
        });
        return { scope, accounts };
      },
    }),
  },
}));

afterEach(cleanup);

suite('cash-flow report date window on PostgreSQL', () => {
  it('counts the 23:30 Karachi sale but not the next midnight in the reconciled total', async () => {
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { default: CashFlowPage } = await import('./page');
    await assertRlsEnforcingRole(withPlatformDb);
    await withPlatformDb(
      (db) =>
        db.$executeRaw`
        INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status,
          "deploymentMode", timezone, "createdAt", "updatedAt")
        VALUES (${organizationId}, ${organizationId}, 'Q9 Pharmacy', 'Q9 Pharmacy', 'PHARMACY',
          'ACTIVE', 'SHARED', 'Asia/Karachi', now(), now())
      `
    );
    await withTenantDb(organizationId, async (db) => {
      // OW4: the page offers the branches the person reaches. A role ADMIN works at the branch
      // they are assigned to.
      await db.organizationDepartment.create({
        data: { organizationId, key: 'FINANCE', name: 'Finance' },
      });
      await db.user.create({
        data: {
          id: actorId,
          organizationId,
          name: 'Q9 admin',
          email: `${actorId}@example.invalid`,
          department: 'FINANCE',
          title: 'Accounts',
          role: 'ADMIN',
          status: 'ACTIVE',
        },
      });
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId,
          code: 'Q9',
          name: 'Main branch',
          addressLine: '1 Test Road',
          city: 'Karachi',
          provinceCode: 'SD',
        },
      });
      await db.pharmacyBranchAssignment.create({
        data: { organizationId, branchId, userId: actorId },
      });
      for (const [key, instant, amountMinor] of [
        ['late_sale', '2026-11-30T18:30:00Z', 14525],
        ['next_day', '2026-11-30T19:00:00Z', 90000],
      ] as const) {
        const id = `${organizationId}_${key}`;
        await db.financeJournalEntry.create({
          data: {
            id,
            organizationId,
            sourceKind: 'PHARMACY_TENDER',
            sourceId: id,
            description: key,
            actorId: organizationId,
            occurredAt: new Date(instant),
            currency: 'PKR',
            idempotencyKey: id,
            lines: {
              create: [
                { branchId, accountCode: 'CASH', side: 'DEBIT', amountMinor },
                { branchId, accountCode: 'SALES_CLEARING', side: 'CREDIT', amountMinor },
              ],
            },
          },
        });
      }
    });

    render(
      await CashFlowPage({
        searchParams: Promise.resolve({ branch: branchId, from: '2026-11-01', to: '2026-11-30' }),
      })
    );

    const table = within(screen.getByRole('table'));
    const pkr = table.getByRole('row', { name: /^PKR/ });
    expect(
      within(pkr)
        .getAllByRole('cell')
        .map((cell) => cell.textContent)
    ).toEqual([
      'PKR',
      '0.00',
      '145.25',
      '0.00',
      '0.00',
      '0.00',
      '145.25',
      '145.25',
      '145.25',
      '0.00',
    ]);
    expect(screen.getByText(/Showing 1–1 of 1/)).toBeVisible();
  }, 30_000);
});
