/** Disposable PostgreSQL fixture: the report reads real scoped journal balances. */
import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { assertRlsEnforcingRole } from '@/lib/testing/rls-role-guard';

const scope = vi.hoisted(() => {
  const id = globalThis.crypto.randomUUID();
  return { organizationId: `q13-${id}`, branchId: `q13-branch-${id}` };
});

vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    organization: { id: scope.organizationId, timezone: 'Asia/Karachi' },
  }),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('../branch-picker', () => ({
  BranchSelect: () => null,
  loadBranchOptions: async () => [],
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: {
    createCaller: () => ({
      financialStatements: async ({
        branchId,
        from,
        to,
        page,
      }: {
        branchId: string;
        from: string;
        to: string;
        page: number;
      }) => {
        const { withTenantDb } = await import('@/lib/tenancy/scoped-db');
        const { financialStatements } = await import('@/lib/pharmacy/financial-statements');
        const reportScope = { organizationId: scope.organizationId, branchId };
        const balances = await withTenantDb(scope.organizationId, (db) =>
          financialStatements(db, reportScope, { from: new Date(from), to: new Date(to), page })
        );
        return { ...balances, scope: reportScope, freshness: { retrievedAt: new Date() } };
      },
    }),
  },
}));

const url = process.env.TEST_DATABASE_URL;
describe.skipIf(!url)('Q13 cash coverage end date on PostgreSQL with RLS', () => {
  it('counts the last posting of the selected workspace day and excludes next midnight', async () => {
    process.env.DATABASE_URL = url;
    const { withPlatformDb, withTenantDb } = await import('@/lib/tenancy/scoped-db');
    const { default: LiquidityKpiPage } = await import('./page');
    await assertRlsEnforcingRole(withPlatformDb);
    const { organizationId, branchId } = scope;
    await withPlatformDb(
      (db) =>
        db.$executeRaw`INSERT INTO organizations (id, slug, "legalName", "displayName", vertical, status, "deploymentMode", "createdAt", "updatedAt") VALUES (${organizationId}, ${organizationId}, 'Q13 fixture', 'Q13 fixture', 'PHARMACY', 'ACTIVE', 'SHARED', now(), now())`
    );
    await withTenantDb(organizationId, async (db) => {
      await db.pharmacyBranch.create({
        data: {
          id: branchId,
          organizationId,
          code: branchId,
          name: 'Demo pharmacy',
          addressLine: '1 Test Road',
          city: 'Lahore',
          provinceCode: 'PB',
        },
      });
      for (const [at, amountMinor] of [
        ['2026-11-30T18:59:59.999Z', 12345],
        ['2026-11-30T19:00:00.000Z', 67890],
      ] as const) {
        const id = randomUUID();
        await db.financeJournalEntry.create({
          data: {
            id,
            organizationId,
            branchId,
            occurredAt: new Date(at),
            currency: 'PKR',
            sourceKind: 'PHARMACY_OPENING_LEDGER',
            sourceId: id,
            idempotencyKey: id,
            description: 'Q13 synthetic cash posting',
            actorId: 'fixture-actor',
            lines: {
              create: [
                { accountCode: 'CASH', side: 'DEBIT', amountMinor, branchId },
                { accountCode: 'OPENING_BALANCE_EQUITY', side: 'CREDIT', amountMinor, branchId },
              ],
            },
          },
        });
      }
    });
    const markup = renderToStaticMarkup(
      await LiquidityKpiPage({
        searchParams: Promise.resolve({ branch: branchId, cutoff: '2026-11-30' }),
      })
    );
    expect(markup).toContain('123.45');
    expect(markup).not.toContain('802.35');
  }, 20_000);
});
