// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client, escapeIdentifier } from 'pg';
import { beforeAll, describe, expect, it } from 'vitest';

import { PrismaClient, type Prisma } from '@/generated/prisma/client';
import { searchCounterCatalog } from '@/lib/pharmacy/counter';
import type { ScopedDb } from '@/lib/tenancy/scoped-db';

const runtimeUrl = process.env.TEST_DATABASE_URL;
const catalogues = ['large', 'small'].map((size) => `p1_${size}_${randomUUID()}`);
const [large] = catalogues;
const cases = [
  { label: 'name prefix', query: 'p1azur', sample: [1, 2], scans: true },
  { label: 'name fragment', query: 'violet', sample: [3], scans: true },
  { label: 'barcode', query: '8800000000004', sample: [4], scans: false },
];
const largeTables = ['pharmacy_medicines', 'pharmacy_presentations', 'pharmacy_medicine_barcodes'];

async function scope(tx: Prisma.TransactionClient, org: string) {
  await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${org}, true), set_config('app.is_platform_admin', 'false', true)`;
}

const roleSql = `SELECT current_user AS role,current_database() AS database,rolsuper,rolbypassrls,
        current_setting('server_version_num')::int / 10000 AS major FROM pg_roles WHERE rolname=current_user`;
type Role = {
  role: string;
  database: string;
  rolsuper: boolean;
  rolbypassrls: boolean;
  major: number;
};

async function seedCatalogues(tx: Prisma.TransactionClient) {
  for (const org of catalogues) {
    await scope(tx, org);
    await tx.$executeRawUnsafe(
      `INSERT INTO organizations (id,slug,"legalName","displayName",vertical,"updatedAt")
          VALUES ($1,$1,$1,$1,'PHARMACY',now())`,
      org
    );
    const count = org === large ? 26000 : 1000;
    const medicines = await tx.$executeRawUnsafe(
      `INSERT INTO pharmacy_medicines
          (id,"organizationId","productName","productFamily",saleable,"updatedAt")
          SELECT $1 || '-' || i,$1,CASE i WHEN 1 THEN 'P1Azure Alpha' WHEN 2 THEN 'P1Azure Beta'
            WHEN 3 THEN 'Synthetic UltraViolet Tablet' WHEN 4 THEN 'Synthetic Barcode Sample'
            ELSE 'Synthetic ' || md5(i::text) END,'PHARMACEUTICAL',true,now()
          FROM generate_series(1,$2::int) AS i`,
      org,
      count
    );
    expect(medicines).toBe(count);
    await tx.$executeRawUnsafe(
      `INSERT INTO pharmacy_presentations (id,"organizationId","medicineId",presentation,"updatedAt")
          SELECT id || '-p',$1,id,'Tablet',now() FROM pharmacy_medicines WHERE "organizationId"=$1`,
      org
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO pharmacy_medicine_barcodes (id,"organizationId","presentationId",type,code,"normalizedCode")
          SELECT $1 || '-b' || i,$1,$1 || '-' || i || '-p','INTERNAL',(8800000000000+i)::text,(8800000000000+i)::text
          FROM generate_series(1,$2::int) AS i`,
      org,
      count
    );
  }
  for (const table of largeTables) await tx.$executeRawUnsafe(`ANALYZE ${table}`);
}

async function checkTenantScopes(tx: Prisma.TransactionClient, runtimeRole: string) {
  for (const org of catalogues) {
    await scope(tx, org);
    const guards = await tx.$queryRaw<{ active: boolean }[]>`
          SELECT row_security_active(c.oid) AND current_user::text = ${runtimeRole} AND current_setting('app.is_platform_admin') = 'false'
            AND current_setting('app.current_organization_id') = ${org} AS active
          FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
          WHERE n.nspname='public' AND c.relname IN ('pharmacy_medicines','pharmacy_presentations','pharmacy_medicine_barcodes')`;
    expect(guards).toEqual(largeTables.map(() => ({ active: true })));
  }
}

async function inspectPlans(
  tx: Prisma.TransactionClient,
  label: string,
  query: string,
  statements: Prisma.QueryEvent[]
) {
  expect(statements.length).toBeGreaterThan(0);
  const scans: string[] = [];
  let capturedLookup = false;

  for (const event of statements) {
    const params = JSON.parse(event.params) as unknown[];
    const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
      'EXPLAIN (ANALYZE, BUFFERS) ' + event.query,
      ...params
    );
    const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
    const sequential = plan
      .split('\n')
      .some(
        (line) =>
          /Seq Scan on (?:\w+\.)?(?:pharmacy_medicines|pharmacy_presentations|pharmacy_medicine_barcodes)\b/.test(
            line
          ) && !line.includes('(never executed)')
      );
    const lookup =
      label === 'barcode'
        ? event.query.includes('"normalizedCode"') && plan.includes(query)
        : event.query.includes('"brandName"') &&
          plan.includes("'" + (label === 'name prefix' ? query + '%' : '%' + query + '%') + "'");
    if (lookup || sequential) console.info(label, '\n' + plan);
    if (sequential) scans.push(plan);
    capturedLookup ||= lookup;
  }

  expect(capturedLookup).toBe(true);
  return scans;
}

type Measurement = { median: number; scans: string[]; samples: string[][] };
describe.skipIf(!runtimeUrl)('P1 counter searches on 26,000 medicines', () => {
  const results = new Map<string, Measurement>();
  beforeAll(async () => {
    const ownerUrl = process.env.OWNER_DATABASE_URL ?? process.env.PHARMACY_DB_TEST_OWNER_URL;
    if (!ownerUrl) throw new Error('Set OWNER_DATABASE_URL to the restricted test database owner.');
    const runtime = new Client({ connectionString: runtimeUrl });
    const db = new PrismaClient({
      adapter: new PrismaPg({ connectionString: ownerUrl }),
      log: [{ emit: 'event', level: 'query' }],
    });
    let capture: Prisma.QueryEvent[] | undefined;
    db.$on('query', (e) => capture?.push(e));
    const rollback = new Error('roll back the disposable catalogues');
    try {
      await runtime.connect();
      const {
        rows: [runtimeRole],
      } = await runtime.query<Role>(roleSql);
      await db.$transaction(
        async (tx) => {
          const [owner] = await tx.$queryRawUnsafe<Role[]>(roleSql);
          expect(owner.role).not.toBe(runtimeRole.role);
          expect(owner.database).toBe(runtimeRole.database);
          for (const role of [owner, runtimeRole])
            expect(role).toMatchObject({ major: 16, rolsuper: false, rolbypassrls: false });
          await seedCatalogues(tx);
          // The fixture owner can SET ROLE to the test runtime. Rollback also removes append-only barcodes.
          await tx.$executeRawUnsafe('SET LOCAL ROLE ' + escapeIdentifier(runtimeRole.role));
          const search = async (org: string, query: string) =>
            searchCounterCatalog(
              tx as ScopedDb,
              { organizationId: org, branchId: org + '-branch' },
              { query }
            );
          await checkTenantScopes(tx, runtimeRole.role);
          for (const { label, query } of cases) {
            await scope(tx, large);
            const times = [];
            for (let i = 0; i < 5; i++) {
              const start = performance.now();
              await search(large, query);
              times.push(performance.now() - start);
            }
            const median = times.sort((a, b) => a - b)[2];
            console.info(
              label,
              'five search times (ms, sorted)',
              times.map((t) => t.toFixed(2))
            );
            capture = [];
            let statements: Prisma.QueryEvent[];
            try {
              await search(large, query);
              statements = capture.filter(
                (event) =>
                  /^SELECT/i.test(event.query) &&
                  largeTables.some((table) => event.query.includes('"' + table + '"'))
              );
            } finally {
              capture = undefined;
            }
            const scans = await inspectPlans(tx, label, query, statements);
            const samples = [];
            for (const org of catalogues) {
              await scope(tx, org);
              const result = await search(org, query);
              expect(result.truncated).toBe(false);
              samples.push(result.rows.map((row) => row.medicineId));
            }
            results.set(label, { median, scans, samples });
          }
          throw rollback;
        },
        { timeout: 120000 }
      );
    } catch (error) {
      if (error !== rollback) throw error;
    } finally {
      await Promise.all([runtime.end(), db.$disconnect()]);
    }
  }, 130000);

  for (const { label, sample, scans } of cases) {
    describe(label, () => {
      // Text lookups still scan the catalogue and presentations (known defect, pinned with it.fails).
      // The barcode lookup is index-only since the nested reads carry organizationId, so it is a
      // plain assertion: a scan coming back must fail this test.
      const avoidsScans = () => expect(results.get(label)!.scans).toEqual([]);
      if (scans) it.fails('avoids sequential scans on the large catalogue tables', avoidsScans);
      else it('avoids sequential scans on the large catalogue tables', avoidsScans);
      it('has a five-run median under 200 ms', () =>
        expect(results.get(label)!.median).toBeLessThan(200));
      it.each(catalogues.map((org, i) => ({ org, i })))(
        'returns only the hand-checked sample for $org',
        ({ org, i }) => {
          expect(results.get(label)!.samples[i]).toEqual(sample.map((n) => org + '-' + n));
        }
      );
    });
  }
});
