// @vitest-environment node
import { randomUUID } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PrismaClient, type Prisma } from '@/generated/prisma/client';
import { assertDisposableRlsDatabase } from '../disposable-rls-database';

const url = process.env.TEST_DATABASE_URL;
const ownerUrl = process.env.PHARMACY_TEST_OWNER_DATABASE_URL ?? url;
const run = randomUUID().slice(0, 8);
const first = `p5${run}a`;
const second = `p5${run}b`;
const tables = ['pharmacy_medicines', 'pharmacy_presentations', 'pharmacy_pack_levels'] as const;
type Tx = Prisma.TransactionClient;

// The snapshot route binds the branch to the device. CATALOG itself is organization-wide.
function catalogue(tx: Tx, organizationId: string) {
  return tx.medicine.findMany({
    where: {
      organizationId,
      saleable: true,
      rx: false,
      controlled: false,
      restricted: false,
      highAlert: false,
      lasa: false,
    },
    select: {
      id: true,
      productName: true,
      presentations: {
        select: { id: true, presentation: true, dosageForm: true, packLevels: true },
      },
    },
    take: 1000,
    orderBy: { id: 'asc' },
  });
}

async function seed(tx: Tx, org: string, count: number) {
  await tx.$queryRaw`SELECT set_config('app.current_organization_id', ${org}, true)`;
  await tx.$executeRaw`INSERT INTO organizations (id,slug,"legalName","displayName",status,"deploymentMode","updatedAt")
    VALUES (${org},${org},${org},${org},'ACTIVE','SHARED',now())`;
  await tx.$executeRaw`INSERT INTO pharmacy_branches (id,"organizationId",code,name,"addressLine",city,"provinceCode","updatedAt")
    VALUES (${org},${org},'P5','P5 branch','Fixture street','Fixture city','PB',now())`;
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_medicines (id,"organizationId","productName","productFamily",saleable,rx,"updatedAt")
    SELECT ${org} || lpad(n::text,5,'0'), ${org}, 'Fixture ' || n, 'PHARMACEUTICAL', true, n=2, now()
    FROM generate_series(1,${count}::int) n`
  ).toBe(count);
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_presentations (id,"medicineId","organizationId",presentation,"dosageForm","updatedAt")
    SELECT 'p' || id,id,${org},'P5 presentation','Tablet',now() FROM pharmacy_medicines WHERE "organizationId"=${org}`
  ).toBe(count);
  expect(
    await tx.$executeRaw`INSERT INTO pharmacy_pack_levels (id,"organizationId","presentationId","versionGroupId",version,level,"unitsPerParent","effectiveFrom")
    SELECT 'k' || id,${org},id,id,1,'BOX',10,DATE '2020-01-01' FROM pharmacy_presentations WHERE "organizationId"=${org}`
  ).toBe(count);
}

describe.skipIf(!url)('P5 offline counter CATALOG snapshot', () => {
  const db = new PrismaClient({
    adapter: new PrismaPg({ connectionString: ownerUrl }),
    log: [{ emit: 'event', level: 'query' }],
  });
  const captured: Prisma.QueryEvent[] = [];
  let capturing = false;
  db.$on('query', (event) => {
    if (capturing) captured.push(event);
  });
  const evidence = new Map<string, { plan: string; median: number }>();
  const snapshots = new Map<string, Awaited<ReturnType<typeof catalogue>>>();
  const buildTimes: number[] = [];
  const rollback = new Error('P5 fixture complete');

  beforeAll(async () => {
    assertDisposableRlsDatabase(ownerUrl!);
    await db
      .$transaction(
        async (tx) => {
          async function checkRole() {
            expect(
              await tx.$queryRaw`SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user`
            ).toEqual([{ rolsuper: false, rolbypassrls: false }]);
          }
          await checkRole();
          expect(
            await tx.$queryRaw`SELECT current_setting('server_version_num')::int / 10000 AS major`
          ).toEqual([{ major: 16 }]);
          await tx.$executeRawUnsafe('SET LOCAL row_security = on');
          await tx.$queryRaw`SELECT set_config('app.is_platform_admin','false',true)`;
          await seed(tx, first, 26000);
          await seed(tx, second, 1000);
          const role = `p5_runtime_${run}`;
          await tx.$executeRawUnsafe(`CREATE ROLE ${role} NOSUPERUSER NOBYPASSRLS`);
          await tx.$executeRawUnsafe(`GRANT ${role} TO CURRENT_USER`);
          await tx.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
          await tx.$executeRawUnsafe(`GRANT SELECT ON ${tables.join(',')} TO ${role}`);
          for (const table of tables) await tx.$executeRawUnsafe(`ANALYZE ${table}`);
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          await checkRole();
          for (const table of tables) {
            expect(
              await tx.$queryRaw`SELECT row_security_active(${table}::regclass) AS active`
            ).toEqual([{ active: true }]);
          }
          for (const org of [first, second]) {
            await tx.$queryRaw`SELECT set_config('app.current_organization_id',${org},true)`;
            for (let runIndex = 0; runIndex < (org === first ? 5 : 1); runIndex++) {
              capturing = org === first && runIndex === 0;
              const start = performance.now();
              const rows = await catalogue(tx, org);
              if (org === first) buildTimes.push(performance.now() - start);
              capturing = false;
              snapshots.set(org, rows);
            }
          }
          await tx.$queryRaw`SELECT set_config('app.current_organization_id',${first},true)`;
          expect(captured).toHaveLength(tables.length);
          for (const query of captured) {
            const table = tables.find((name) => query.query.includes(`FROM "public"."${name}"`));
            expect(table).toBeDefined();
            const samples: { ms: number; plan: string }[] = [];
            for (let i = 0; i < 5; i++) {
              const rows = await tx.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(
                `EXPLAIN (ANALYZE, BUFFERS) ${query.query}`,
                ...JSON.parse(query.params)
              );
              const plan = rows.map((row) => row['QUERY PLAN']).join('\n');
              const time = /Execution Time: ([\d.]+) ms/.exec(plan);
              expect(time).toBeTruthy();
              samples.push({ ms: Number(time![1]), plan });
            }
            samples.sort((a, b) => a.ms - b.ms);
            const median = samples[2];
            // Check every plan, and print the median plan for the PR.
            evidence.set(table!, {
              median: median.ms,
              plan: samples.map((s) => s.plan).join('\n'),
            });
            console.info(`P5 ${table} median ${median.ms} ms\n${median.plan}`);
          }
          throw rollback;
        },
        { timeout: 120000 }
      )
      .catch((error) => {
        if (error !== rollback) throw error;
      });
  }, 130000);
  afterAll(async () => {
    await db.$disconnect();
  });

  it.each(tables)('%s median of five executions stays under 5000 ms', (table) => {
    expect(evidence.get(table)!.median).toBeLessThan(5000);
  });
  function expectIndexed(table: string) {
    expect(evidence.get(table)!.plan).not.toMatch(
      new RegExp(`Seq Scan on (?:public\\.)?${table}\\b`)
    );
  }
  it('medicines avoids sequential scans', () => expectIndexed('pharmacy_medicines'));
  // The nested presentation lookup scans all 27,000 rows for 1,000 medicine IDs.
  it.fails('presentations avoids sequential scans', () => expectIndexed('pharmacy_presentations'));
  // The nested pack lookup scans all 27,000 rows for 1,000 presentation IDs.
  it.fails('pack levels avoids sequential scans', () => expectIndexed('pharmacy_pack_levels'));
  it('builds the branch catalogue payload within the five-run median budget', () => {
    expect(buildTimes).toHaveLength(5);
    const median = [...buildTimes].sort((a, b) => a - b)[2];
    console.info(`P5 CATALOG build median ${median.toFixed(3)} ms`);
    expect(median).toBeLessThan(5000);
  });
  it.each([first, second])(
    'returns only the scoped catalogue and its nested pack details for %s',
    (org) => {
      const rows = snapshots.get(org)!;
      expect(rows).toHaveLength(org === first ? 1000 : 999);
      for (const row of rows) {
        expect(row.id.startsWith(org)).toBe(true);
        expect(row.presentations).toHaveLength(1);
        const [presentation] = row.presentations;
        expect(presentation.id).toBe('p' + row.id);
        expect(presentation.packLevels.map((pack) => [pack.id, pack.organizationId])).toEqual([
          ['kp' + row.id, org],
        ]);
      }
      for (const [index, n] of [
        [0, 1],
        [1, 3],
        [rows.length - 1, org === first ? 1001 : 1000],
      ]) {
        const id = org + String(n).padStart(5, '0');
        expect(rows[index]).toMatchObject({
          id,
          productName: `Fixture ${n}`,
          presentations: [
            {
              id: 'p' + id,
              presentation: 'P5 presentation',
              dosageForm: 'Tablet',
              packLevels: [
                {
                  id: 'kp' + id,
                  presentationId: 'p' + id,
                  level: 'BOX',
                  unitsPerParent: 10,
                  version: 1,
                },
              ],
            },
          ],
        });
      }
    }
  );
});
