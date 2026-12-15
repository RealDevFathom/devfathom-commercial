// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { Client, types } from 'pg';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { Prisma } from '@/generated/prisma/client';
import { financialStatements } from '@/lib/pharmacy/financial-statements';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';
import { assertDisposableRlsDatabase } from '../../../../../../tests/disposable-rls-database';
import TrialBalanceControlPage from './page';

const { readStatements } = vi.hoisted(() => ({ readStatements: vi.fn() }));
vi.mock('@/lib/tenancy/tenant-actor', () => ({
  resolveTenantActor: async () => ({
    session: { user: { role: 'ADMIN' } },
    organization: { id: 'q14-org', timezone: 'Asia/Karachi' },
    support: null,
  }),
}));
vi.mock('@/server/trpc', () => ({ createTRPCContext: async () => ({}) }));
vi.mock('../branch-picker', () => ({
  loadBranchOptions: async () => [],
  BranchSelect: () => null,
}));
vi.mock('@/server/routers/pharmacy-finance', () => ({
  pharmacyFinanceRouter: { createCaller: () => ({ financialStatements: readStatements }) },
}));

const ownerUrl = process.env.TEST_DATABASE_OWNER_URL;
const runtimeUrl = process.env.TEST_DATABASE_URL;
const suite = ownerUrl && runtimeUrl ? describe : describe.skip;

suite('Q14 trial balance on PostgreSQL 16', () => {
  const schema = `q14_${randomUUID().replaceAll('-', '')}`;
  let owner: Client;
  let runtime: Client;

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl!);
    assertDisposableRlsDatabase(runtimeUrl!);
    owner = new Client({ connectionString: ownerUrl });
    runtime = new Client({ connectionString: runtimeUrl });
    await Promise.all([owner.connect(), runtime.connect()]);
    for (const client of [owner, runtime]) {
      const { rows } = await client.query<{
        name: string;
        version: number;
        super: boolean;
        bypass: boolean;
      }>(
        "SELECT current_user AS name, current_setting('server_version_num')::int AS version, rolsuper AS super, rolbypassrls AS bypass FROM pg_roles WHERE rolname = current_user"
      );
      expect(rows).toEqual([
        { name: expect.any(String), version: expect.any(Number), super: false, bypass: false },
      ]);
      expect(Math.floor(rows[0]!.version / 10000)).toBe(16);
    }
    const runtimeRole = new URL(runtimeUrl!).username;
    expect(runtimeRole).not.toBe(new URL(ownerUrl!).username);
    // Quote the role as an SQL identifier, not as a value.
    const role = '"' + decodeURIComponent(runtimeRole).replaceAll('"', '""') + '"';
    await owner.query(`
      CREATE SCHEMA ${schema};
      SET search_path TO ${schema};
      CREATE TABLE finance_journal_entries (
        id text PRIMARY KEY, "organizationId" text, currency text,
        "occurredAt" timestamp, "sourceKind" text
      );
      CREATE TABLE finance_journal_lines (
        "entryId" text, "organizationId" text, "branchId" text,
        "accountCode" text, side text, "amountMinor" bigint
      );
      INSERT INTO finance_journal_entries VALUES
        ('opening', 'q14-org', 'PKR', '2026-02-01 18:59:59', 'TEST'),
        ('last-evening', 'q14-org', 'PKR', '2026-02-03 18:30:00', 'TEST'),
        ('next-midnight', 'q14-org', 'PKR', '2026-02-03 19:00:00', 'TEST');
      INSERT INTO finance_journal_lines
      SELECT id, "organizationId", 'q14-branch', a.code, a.side,
        CASE id WHEN 'opening' THEN 100 WHEN 'last-evening' THEN 84217 ELSE 90102 END
      FROM finance_journal_entries
      CROSS JOIN (VALUES ('CASH','DEBIT'), ('SALES_REVENUE','CREDIT')) a(code, side);
      ALTER TABLE finance_journal_entries ENABLE ROW LEVEL SECURITY;
      ALTER TABLE finance_journal_entries FORCE ROW LEVEL SECURITY;
      ALTER TABLE finance_journal_lines ENABLE ROW LEVEL SECURITY;
      ALTER TABLE finance_journal_lines FORCE ROW LEVEL SECURITY;
      CREATE POLICY q14_scope ON finance_journal_entries FOR SELECT USING ("organizationId" = 'q14-org');
      CREATE POLICY q14_scope ON finance_journal_lines FOR SELECT USING ("organizationId" = 'q14-org');
      GRANT USAGE ON SCHEMA ${schema} TO ${role};
      GRANT SELECT ON ALL TABLES IN SCHEMA ${schema} TO ${role};
    `);
    await runtime.query(`SET search_path TO ${schema}`);
  });

  afterAll(async () => {
    await runtime?.end();
    if (owner) {
      try {
        await owner.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      } finally {
        await owner.end();
      }
    }
  });

  it.each(['2026-02-02', '2026-02-03'])(
    'includes 23:30 PKT on To, excludes next midnight, and preserves opening (From %s)',
    async (fromDay) => {
      readStatements.mockClear();
      const db = {
        $queryRaw: async (statement: Prisma.Sql) =>
          (
            await runtime.query({
              text: statement.text,
              values: statement.values,
              types: { getTypeParser: (oid) => (oid === 20 ? BigInt : types.getTypeParser(oid)) },
            })
          ).rows,
        // Trial balance uses only the real SQL aggregates, not the separate paged journal.
        financeJournalEntry: { findMany: async () => [], count: async () => 0 },
      } as unknown as ScopedDb;
      readStatements.mockImplementation(async ({ from, to, page }) => {
        const scope = { organizationId: 'q14-org', branchId: 'q14-branch' };
        const report = await financialStatements(db, scope, {
          from: new Date(from),
          to: new Date(to),
          page,
        });
        return { ...report, scope, freshness: { retrievedAt: new Date('2026-02-04T00:00:00Z') } };
      });

      const output = renderToStaticMarkup(
        await TrialBalanceControlPage({
          searchParams: Promise.resolve({
            branch: 'q14-branch',
            from: fromDay,
            to: '2026-02-03',
          }),
        })
      );

      const report = await readStatements.mock.results[0]?.value;
      expect(report?.accounts).toContainEqual({
        accountCode: 'CASH',
        currency: 'PKR',
        openingMinor: '100',
        debitMinor: '84217',
        creditMinor: '0',
        closingMinor: '84317',
      });
      expect(output).toContain('842.17');
      expect(output).toContain('843.17');
      expect(readStatements).toHaveBeenCalledWith({
        branchId: 'q14-branch',
        from: fromDay === '2026-02-02' ? '2026-02-01T19:00:00.000Z' : '2026-02-02T19:00:00.000Z',
        to: '2026-02-03T19:00:00.000Z',
        page: 1,
      });
    }
  );
});
