import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it } from 'vitest';
import { Prisma } from '@/generated/prisma/client';
import { dashboardPeriods, readDailyTrade } from '@/lib/pharmacy/owner-trading';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

// The runner (scripts/run-pharmacy-db-tests.sh) exports TEST_DATABASE_URL as the NOSUPERUSER
// NOBYPASSRLS runtime login and PHARMACY_TEST_OWNER_DATABASE_URL as the table-owner login. Only a
// table owner's ANALYZE refreshes the planner statistics (without them the planner assumes one row
// per table and the report runs for tens of minutes), and the uncommitted synthetic rows are only
// visible to the connection that wrote them. So one rolled-back transaction is opened as the owner
// (MIGRATION_DATABASE_URL when the runner variable is absent), ANALYZE runs there, and every
// measured query then runs after SET LOCAL ROLE to the runtime role named by TEST_DATABASE_URL, so
// row-level security applies to it. That needs once, as superuser:
//   GRANT devfathom_test TO devfathom_test_owner WITH SET TRUE, INHERIT FALSE;
const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? process.env.MIGRATION_DATABASE_URL;
const runtimeRole =
  process.env.P4_RUNTIME_ROLE ?? (url ? decodeURIComponent(new URL(url).username) : '');
const primary = 'p4_' + randomUUID();
const second = 'p4_' + randomUUID();
// Historical synthetic sales have completed their normal fiscal retention period.
const opened = new Date('2006-01-01T00:00:00Z');
const at = new Date('2006-01-31T12:00:00Z');
// Seeding 200,000 lines under forced row security takes minutes on a slow container, so the
// transaction and hook limits are generous; the correctness assertions below do not depend on them.
const options = { timeout: 4_200_000, maxWait: 60_000, skipDrain: true };
// About three times the measured medians (17 ms for one day, 280 ms for thirty days).
const budgetMs: Record<number, number> = { 1: 50, 30: 850 };
const stage = (label: string, since: number) =>
  process.stdout.write(`P4 ${label}: ${Math.round(performance.now() - since)} ms\n`);
let scoped: typeof import('@/lib/tenancy/scoped-db');

async function seed(db: ScopedDb, org: string, medicines: number, sales: number) {
  await db.organization.create({
    data: {
      id: org,
      slug: org,
      legalName: org,
      displayName: org,
      vertical: 'PHARMACY',
      status: 'ACTIVE',
      createdAt: opened,
    },
  });
  await db.pharmacyBranch.create({
    data: {
      id: org,
      organizationId: org,
      code: 'MAIN',
      name: 'Synthetic branch',
      addressLine: 'Test',
      city: 'Test',
      provinceCode: 'PB',
    },
  });
  expect(
    await db.$executeRaw`INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily","updatedAt")
      SELECT ${org} || i, ${org}, 'Synthetic ' || i, 'PHARMACEUTICAL', now() FROM generate_series(1,${medicines}::int) i`
  ).toBe(medicines);
  // Five different packs on each receipt, priced at 10, 20, 30, 40 and 50 minor units.
  await db.$executeRaw`INSERT INTO pharmacy_presentations (id,"organizationId","medicineId",presentation,"updatedAt")
      SELECT ${org} || i, ${org}, ${org} || i, 'Unit', now() FROM generate_series(1,5) i`;
  await db.$executeRaw`INSERT INTO pharmacy_pack_levels (id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
      SELECT ${org} || i, ${org}, ${org} || i, ${org} || i, 1, 'UNIT', 1, '2005-01-01' FROM generate_series(1,5) i`;
  await db.$executeRaw`INSERT INTO pharmacy_sales (id,"organizationId","branchId",status,"createdByUserId","businessDate","completedAt","createdAt","updatedAt")
      SELECT ${org} || i,${org},${org},'COMPLETED','synthetic',day,day + time '12:00',day,day
      FROM generate_series(1,${sales}::int) i CROSS JOIN LATERAL (SELECT date '2006-01-01' + CASE WHEN ${sales}::int=1 THEN 30 ELSE (i-1)%31 END AS day) d`;
  expect(
    await db.$executeRaw`INSERT INTO pharmacy_sale_lines (id,"organizationId","branchId","saleId","medicineId","presentationId","packLevelId","saleUnit",quantity,"canonicalUnitsPerSaleUnit","canonicalUnits","unitPriceMinor","grossMinor","proRataCeilingMinor","unitCostMinor","idempotencyKey")
      SELECT ${org} || i || '-' || j,${org},${org},${org} || i,${org} || j,${org} || j,${org} || j,'PACK',1,1,1,10*j,10*j,10*j,1,i || '-' || j
      FROM generate_series(1,${sales}::int) i CROSS JOIN generate_series(1,5) j`
  ).toBe(sales * 5);
  // Owner-only: refresh statistics for the planner while the rows are still uncommitted.
  await db.$executeRawUnsafe(
    'ANALYZE pharmacy_sales, pharmacy_sale_lines, pharmacy_medicines, pharmacy_presentations, pharmacy_pack_levels'
  );
}

const asRuntime = (db: ScopedDb) =>
  db.$executeRawUnsafe(`SET LOCAL ROLE "${runtimeRole.replace(/"/g, '')}"`);

function report(db: ScopedDb, org: string, days: number) {
  return readDailyTrade(
    db,
    org,
    dashboardPeriods([{ id: org, name: 'Synthetic branch' }], 'UTC', at),
    days,
    opened
  );
}

function expected(date: string, receipts: number) {
  return {
    date,
    salesMinor: receipts * 150,
    refundsMinor: 0,
    marginMinor: null,
    closedBranches: 0,
    cashVarianceMinor: null,
    shortBranches: [],
    overBranches: [],
  };
}

type Measured = {
  plan: string;
  times: number[];
  primaryRows: Awaited<ReturnType<typeof report>>;
  secondRows: Awaited<ReturnType<typeof report>>;
};

class Rollback extends Error {}

describe.skipIf(!url || !ownerUrl)('P4 daily trade under tenant RLS', () => {
  const measured = new Map<number, Measured>();
  const counts = { medicines: 0, saleLines: 0 };

  beforeAll(async () => {
    process.env.DATABASE_URL = ownerUrl;
    scoped = await import('@/lib/tenancy/scoped-db');
    // One transaction holds every synthetic row and is rolled back, so nothing is committed.
    await scoped
      .withTenantDb(
        primary,
        async (db) => {
          const seeding = performance.now();
          await seed(db, primary, 26_000, 40_000);
          stage('seed primary', seeding);
          await asRuntime(db);
          const roles =
            await db.$queryRaw`SELECT current_setting('server_version_num')::int / 10000 AS version,
        current_user <> owner.rolname AS separate, NOT(owner.rolsuper OR owner.rolbypassrls OR runtime.rolsuper OR runtime.rolbypassrls) AS restricted,
        current_setting('row_security') AS rls,
        row_security_active('pharmacy_medicines') AND row_security_active('pharmacy_sales') AND row_security_active('pharmacy_sale_lines') AS active
        FROM pg_database d JOIN pg_roles owner ON owner.oid=d.datdba JOIN pg_roles runtime ON runtime.rolname=current_user WHERE d.datname=current_database()`;
          expect(roles).toEqual([
            { version: 16, separate: true, restricted: true, rls: 'on', active: true },
          ]);
          for (const days of [1, 30]) {
            // Capture the parameterized SQL built by the production reader without copying it.
            let sql: Prisma.Sql | undefined;
            const capture = {
              $queryRaw: (query: Prisma.Sql) => {
                sql = query;
                return [];
              },
            } as unknown as ScopedDb;
            await report(capture, primary, days);
            if (!sql) throw new Error('Daily trade emitted no query');
            const rows = await db.$queryRaw<{ 'QUERY PLAN': string }[]>(
              Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${sql}`
            );
            const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
            const times: number[] = [];
            for (let i = 0; i < 5; i++) {
              const start = performance.now();
              await report(db, primary, days);
              times.push(performance.now() - start);
            }
            process.stdout.write(`P4 ${days} days: ${JSON.stringify(times)} ms\n${plan}\n`);
            measured.set(days, {
              plan,
              times,
              primaryRows: await report(db, primary, days),
              secondRows: [],
            });
          }
          // Switch the transaction to the second business to prove it cannot see the first.
          await db.$queryRaw`SELECT set_config('app.current_organization_id', ${second}, true)`;
          await db.$executeRawUnsafe('RESET ROLE');
          await seed(db, second, 1_000, 1);
          await asRuntime(db);
          counts.medicines = await db.medicine.count();
          counts.saleLines = await db.pharmacySaleLine.count();
          for (const days of [1, 30])
            measured.get(days)!.secondRows = await report(db, second, days);
          throw new Rollback();
        },
        options
      )
      .catch((error) => {
        if (!(error instanceof Rollback)) throw error;
      });
  }, 4_500_000);

  for (const days of [1, 30]) {
    describe(`${days}-day window`, () => {
      it('avoids a sequential scan of the sale-line table (and of sales for one day)', () => {
        const { plan } = measured.get(days)!;
        expect(plan).not.toMatch(/Seq Scan on (?:public\.)?pharmacy_sale_lines\b/i);
        // Thirty of the thirty-one seeded days select about 97% of the sales, where a sequential
        // scan of the 40,000 sales is the correct plan; a single day must use an index.
        if (days === 1) expect(plan).not.toMatch(/Seq Scan on (?:public\.)?pharmacy_sales\b/i);
      });
      it('finishes the median of five reports within three times its measured median', () => {
        const { times } = measured.get(days)!;
        expect(times).toHaveLength(5);
        expect([...times].sort((a, b) => a - b)[2]).toBeLessThan(budgetMs[days]);
      });
      it('matches the hand-counted receipts and isolates the second business', () => {
        const { primaryRows, secondRows } = measured.get(days)!;
        expect(primaryRows).toHaveLength(days);
        expect(primaryRows.at(-1)).toEqual(expected('2006-01-31', 1290));
        if (days === 30) expect(primaryRows[0]).toEqual(expected('2006-01-02', 1291));
        expect(counts).toEqual({ medicines: 1_000, saleLines: 5 });
        expect(secondRows).toHaveLength(days);
        expect(secondRows.at(-1)).toEqual(expected('2006-01-31', 1));
        expect(secondRows.slice(0, -1).every((r) => r.salesMinor === 0)).toBe(true);
      });
    });
  }
});
